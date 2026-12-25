#!/usr/bin/env node
/**
 * Live end-to-end verification for dsh-rtk. Requires `rtk` on PATH.
 *
 * Unlike `npm test` (which mocks the runtime), this script:
 *   1. imports the shipped lib/hook.js;
 *   2. builds a DSH 0.2.1-rc.2-shaped exec (deep-frozen `arguments`, mutable
 *      `exec`) and runs the real tools/pre-execute waterfall;
 *   3. drives a REAL shell seam (pwsh / powershell / bash / cmd) so that
 *      `rtk rewrite` really executes;
 *   4. executes the rewritten command and diffs it against the unrewritten
 *      baseline, proving the output is actually RTK-compressed.
 *
 * Exit 1 on any failed check.
 */
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { apply } from '../lib/index.js'
import { installPreExecuteRewrite } from '../lib/hook.js'
import { installPostExecuteLayer, recordRewrite } from '../lib/post-execute.js'
import { normalizeConfig } from '../lib/config.js'
import { RTK_DB_UNAVAILABLE_MESSAGE, resolveCommandWorkdir, rtkDbPath, runRtkRewrite, withRtkDbEnv } from '../lib/rewrite.js'
import { registerRtkRecallTool } from '../lib/recall-tool.js'
import { registerRtkStatsTool } from '../lib/stats-tool.js'
import { findGitBashWithRtk } from './git-bash.mjs'
import { createMetrics, snapshotMetrics } from '../lib/metrics.js'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))

function pickShell() {
  const ok = (cmd, args) => {
    try {
      return spawnSync(cmd, args, { stdio: 'ignore' }).status === 0
    } catch {
      return false
    }
  }
  if (ok('pwsh', ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.Major'])) {
    return { label: 'pwsh', cmd: 'pwsh', argv: (c) => ['-NoProfile', '-NonInteractive', '-Command', c] }
  }
  if (ok('powershell', ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.Major'])) {
    return { label: 'powershell', cmd: 'powershell', argv: (c) => ['-NoProfile', '-NonInteractive', '-Command', c] }
  }
  if (ok('bash', ['-lc', 'true'])) {
    return { label: 'bash', cmd: 'bash', argv: (c) => ['-lc', c] }
  }
  const comspec = process.env.COMSPEC || 'cmd.exe'
  return { label: 'cmd', cmd: comspec, argv: (c) => ['/d', '/s', '/c', c] }
}

const SHELL = pickShell()
const state = { shellCalls: 0, subprocessCalls: 0 }

// Real shell seam, shaped like DSH's ctx.shell: resolve(request) + execute(spec)
// -> execution.result(). dshEnv merges last, matching the host contract.
const shellSeam = {
  program: { dialect: SHELL.label === 'bash' ? 'bash' : 'pwsh', executable: SHELL.cmd },
  resolve(request) {
    return request
  },
  execute(spec) {
    state.shellCalls += 1
    const child = spawn(SHELL.cmd, SHELL.argv(spec.command), {
      cwd: spec.workdir || repoRoot,
      env: { ...process.env, ...(spec.env || {}), ...(spec.dshEnv || {}) },
      windowsHide: true
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk
    })
    const done = new Promise((resolve) => {
      child.on('error', (err) => {
        resolve({ exitCode: 127, signal: null, stdout: { text: '' }, stderr: { text: String(err) } })
      })
      child.on('close', (code) => {
        resolve({
          exitCode: typeof code === 'number' ? code : 1,
          signal: null,
          timedOut: false,
          aborted: false,
          stdout: { text: stdout, truncated: false },
          stderr: { text: stderr, truncated: false }
        })
      })
    })
    let timer = null
    if (spec.timeoutMs) {
      timer = setTimeout(() => {
        try {
          child.kill()
        } catch {}
      }, spec.timeoutMs)
    }
    return {
      result: async () => {
        const value = await done
        if (timer) clearTimeout(timer)
        return value
      },
      terminate: () => {
        try {
          child.kill()
        } catch {}
      }
    }
  }
}

// Real subprocess seam, shaped like @deepseek-ai/dsh-subprocess: spawn(spec)
// returns a handle with collected readers, done and terminate. argv is never
// shell-interpreted, so exit 3 (ask) survives - which the pwsh shell seam
// collapses to 1.
const subprocessSeam = {
  spawn(spec) {
    state.subprocessCalls += 1
    const env = { ...process.env }
    for (const [key, value] of Object.entries(spec.env || {})) {
      if (value === undefined) delete env[key]
      else env[key] = value
    }
    const child = spawn(spec.argv[0], spec.argv.slice(1), {
      cwd: spec.cwd || repoRoot,
      env,
      windowsHide: true
    })
    const stdinSpec = spec.stdio?.stdin
    if (stdinSpec && typeof stdinSpec === 'object' && typeof stdinSpec.data === 'string') {
      child.stdin?.end(stdinSpec.data)
    } else if (stdinSpec === 'ignore') {
      child.stdin?.end()
    }
    let stdout = ''
    let stderr = ''
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (chunk) => {
      stdout += chunk
    })
    child.stderr?.on('data', (chunk) => {
      stderr += chunk
    })
    const done = new Promise((resolve) => {
      child.on('error', (err) => {
        stderr += String(err)
        resolve({ exitCode: null, signal: null })
      })
      child.on('close', (code) => {
        resolve({ exitCode: typeof code === 'number' ? code : null, signal: null })
      })
    })
    return {
      collected: {
        stdout: { readFrom: () => ({ text: stdout, nextOffset: stdout.length, lossy: false }) },
        stderr: { readFrom: () => ({ text: stderr, nextOffset: stderr.length, lossy: false }) }
      },
      done,
      terminate() {
        try {
          child.kill()
        } catch {}
      }
    }
  }
}

const handlers = []
const ctx = {
  on(event, fn) {
    if (event === 'tools/pre-execute') handlers.push(fn)
  },
  off() {}
}

installPreExecuteRewrite(
  ctx,
  {
    shell: shellSeam,
    subprocess: subprocessSeam,
    shellEnv: { collect: () => ({ DSH_HOME: process.env.DSH_HOME || '' }) }
  },
  normalizeConfig({}),
  new Set(['rtk'])
)
assert.equal(handlers.length, 1, 'expected exactly one tools/pre-execute listener')
const preExecute = handlers[0]

async function runHook(exec) {
  const before = state.shellCalls + state.subprocessCalls
  let nextCalls = 0
  const decision = await preExecute(exec, () => {
    nextCalls += 1
    return Promise.resolve({ kind: 'allow' })
  })
  return { decision, nextCalls, probes: state.shellCalls + state.subprocessCalls - before }
}

const results = []
async function check(label, fn) {
  try {
    await fn()
    results.push({ label, ok: true })
  } catch (err) {
    results.push({ label, ok: false, err })
  }
}

const rtkVersion = (() => {
  const p = spawnSync('rtk', ['--version'], { encoding: 'utf8' })
  return (p.stdout || p.stderr || '').trim() || `exit ${p.status}`
})()


let shellAskExit = null
await check('subprocess seam preserves exit 3 (with `--`); pwsh shell seam collapses it to 1', async () => {
  const handle = subprocessSeam.spawn({ argv: ['rtk', 'rewrite', '--', 'git status'], cwd: repoRoot, env: {}, graceMs: 2000 })
  const outcome = await handle.done
  const text = handle.collected.stdout.readFrom(0).text.trim()
  assert.equal(outcome.exitCode, 3, `subprocess exit was ${outcome.exitCode}, expected 3`)
  assert.equal(text, 'rtk git status', `subprocess stdout was ${JSON.stringify(text)}`)

  const viaShell = await shellSeam.execute({ command: "rtk rewrite -- 'git status'", workdir: repoRoot }).result()
  shellAskExit = viaShell.exitCode
  if (SHELL.label === 'pwsh' || SHELL.label === 'powershell') {
    assert.equal(viaShell.exitCode, 1, `pwsh should collapse exit 3 to 1, got ${viaShell.exitCode}`)
  } else {
    assert.equal(viaShell.exitCode, 3, `${SHELL.label} should preserve exit 3, got ${viaShell.exitCode}`)
  }
})

let rewrittenExec = null

await check('git status -> rtk git status (reference swap, frozen args untouched)', async () => {
  const original = Object.freeze({ command: 'git status' })
  rewrittenExec = { name: 'ops_bash', arguments: original }
  const { nextCalls, probes } = await runHook(rewrittenExec)
  assert.equal(nextCalls, 1, 'next() must be awaited exactly once')
  assert.equal(probes, 1, `expected one rtk rewrite probe, got ${probes}`)
  assert.notEqual(rewrittenExec.arguments, original, 'must swap the arguments reference')
  assert.equal(original.command, 'git status', 'frozen original arguments must stay untouched')
  assert.equal(rewrittenExec.arguments.command, 'rtk git status')
  assert.deepEqual(Object.keys(rewrittenExec).sort(), ['arguments', 'name'], 'no extra fields on exec')
})

let baselineText = ''
let rewrittenText = ''
await check('executing the rewritten command really returns compressed output', async () => {
  const baseline = await shellSeam.execute({ command: 'git status', workdir: repoRoot }).result()
  const rewritten = await shellSeam.execute({ command: rewrittenExec.arguments.command, workdir: repoRoot }).result()
  baselineText = baseline.stdout.text
  rewrittenText = rewritten.stdout.text
  assert.equal(rewritten.exitCode, 0, `rtk git status exited ${rewritten.exitCode}: ${rewritten.stderr.text}`)
  assert.notEqual(rewrittenText, baselineText, 'rewritten output must differ from plain git status')
  assert.ok(
    rewrittenText.length <= baselineText.length,
    `expected no longer than baseline (${rewrittenText.length} vs ${baselineText.length})`
  )
  if (baselineText.includes('On branch')) {
    assert.ok(!rewrittenText.includes('On branch'), 'compressed form should not print "On branch"')
  }
})

await check('ls -la src rewrite keeps flags and path', async () => {
  const exec = { name: 'ops_bash', arguments: Object.freeze({ command: 'ls -la src' }) }
  const { probes } = await runHook(exec)
  assert.equal(probes, 1)
  const cmd = exec.arguments.command
  assert.match(cmd, /^rtk ls /, `unexpected rewrite: ${cmd}`)
  assert.ok(cmd.includes('-la'), `flag dropped: ${cmd}`)
  assert.ok(cmd.includes('src'), `path dropped: ${cmd}`)
})

await check('RTK_DISABLED=1 passes through without probing', async () => {
  const exec = { name: 'ops_bash', arguments: Object.freeze({ command: 'RTK_DISABLED=1 git status' }) }
  const { nextCalls, probes } = await runHook(exec)
  assert.equal(nextCalls, 1)
  assert.equal(probes, 0)
  assert.equal(exec.arguments.command, 'RTK_DISABLED=1 git status')
})

await check('non-target tool (ops_grep) is inert', async () => {
  const exec = { name: 'ops_grep', arguments: Object.freeze({ command: 'git status' }) }
  const { probes } = await runHook(exec)
  assert.equal(probes, 0)
  assert.equal(exec.arguments.command, 'git status')
})

await check('already-rtk command is passed through without probing', async () => {
  const exec = { name: 'ops_bash', arguments: Object.freeze({ command: 'rtk git status' }) }
  const { probes } = await runHook(exec)
  assert.equal(probes, 0)
  assert.equal(exec.arguments.command, 'rtk git status')
})

await check('fully frozen exec is skipped instead of throwing', async () => {
  const exec = Object.freeze({ name: 'ops_bash', arguments: Object.freeze({ command: 'git status' }) })
  const { nextCalls, probes } = await runHook(exec)
  assert.equal(nextCalls, 1)
  assert.equal(probes, 0)
})

await check('script_path mode is left alone', async () => {
  const exec = { name: 'ops_bash', arguments: Object.freeze({ command: 'git status', script_path: 'probe.sh' }) }
  const { probes } = await runHook(exec)
  assert.equal(probes, 0)
})

await check('own rtk tool is never rewritten', async () => {
  const exec = { name: 'rtk', arguments: Object.freeze({ command: 'git status' }) }
  const { probes } = await runHook(exec)
  assert.equal(probes, 0)
})

// --- post-execute: markers and `rtk pipe` compression on real output --------
const postHandlers = []
const postCtx = {
  on(event, fn) {
    if (event === 'tools/post-execute') postHandlers.push(fn)
  },
  off() {}
}
installPostExecuteLayer(
  postCtx,
  { subprocess: subprocessSeam, shellEnv: { collect: () => ({ DSH_HOME: process.env.DSH_HOME || '' }) } },
  normalizeConfig({})
)
assert.equal(postHandlers.length, 1, 'expected exactly one tools/post-execute listener')
const postExecute = postHandlers[0]

const noisyLog = Array.from({ length: 300 }, (_, i) => `M src/file${String(i).padStart(3, '0')}.txt`).join('\n') + '\n'

await check('post-execute marks a rewritten result WITHOUT re-compressing by default (compressRewritten=false)', async () => {
  const exec = {
    name: 'ops_bash',
    arguments: Object.freeze({ command: 'git status' }),
    signal: new AbortController().signal
  }
  recordRewrite(exec, { from: 'git status', to: 'rtk git status' })
  const base = { kind: 'accept', content: [{ type: 'text', text: noisyLog }] }
  const decision = await postExecute(exec, { content: base.content, isError: false }, async () => base)
  const text = decision.content[0].text
  assert.ok(text.startsWith('[rtk] ran: rtk git status'), `marker missing: ${text.slice(0, 40)}`)
  assert.equal(text, '[rtk] ran: rtk git status\n' + noisyLog, 'already-rewritten output must not be piped a second time by default')
})

await check('post-execute compresses ALREADY-rewritten output with real rtk pipe when compressRewritten=true', async () => {
  const handlersOptIn = []
  installPostExecuteLayer(
    { on: (_e, fn) => handlersOptIn.push(fn), off() {} },
    { subprocess: subprocessSeam, shellEnv: { collect: () => ({}) } },
    normalizeConfig({ compressRewritten: true })
  )
  const exec = {
    name: 'ops_bash',
    arguments: Object.freeze({ command: 'git status' }),
    signal: new AbortController().signal
  }
  recordRewrite(exec, { from: 'git status', to: 'rtk git status' })
  const base = { kind: 'accept', additionalContexts: ['ctx-note'], content: [{ type: 'text', text: noisyLog }] }
  const decision = await handlersOptIn[0](exec, { content: base.content, isError: false }, async () => base)
  const text = decision.content[0].text
  assert.ok(text.startsWith('[rtk] ran: rtk git status'), `marker missing: ${text.slice(0, 40)}`)
  assert.ok(text.length < noisyLog.length / 2, `rtk pipe did not compress: ${text.length} vs ${noisyLog.length}`)
  assert.deepEqual(decision.additionalContexts, ['ctx-note'], 'decision fields beyond content must survive')
})

await check('post-execute pipes an un-rewritten plain log through real rtk pipe and records byte metrics', async () => {
  const metrics = createMetrics()
  const handlersPlain = []
  installPostExecuteLayer(
    { on: (_e, fn) => handlersPlain.push(fn), off() {} },
    { subprocess: subprocessSeam, shellEnv: { collect: () => ({}) }, metrics },
    normalizeConfig({ compressThresholdBytes: 512 })
  )
  const exec = {
    name: 'ops_bash',
    arguments: Object.freeze({ command: 'git status --short' }),
    signal: new AbortController().signal
  }
  const base = { kind: 'accept', content: [{ type: 'text', text: noisyLog }] }
  const decision = await handlersPlain[0](exec, { content: base.content, isError: false }, async () => base)
  const text = decision.content[0].text
  assert.ok(text.length < noisyLog.length / 2, `rtk pipe did not compress plain log: ${text.length} vs ${noisyLog.length}`)
  const snap = snapshotMetrics(metrics)
  assert.equal(snap.pipe.compressed, 1, `expected 1 accepted pipe, got ${JSON.stringify(snap.pipe)}`)
  assert.equal(snap.pipe.inputBytes, Buffer.byteLength(noisyLog, 'utf8'))
  assert.ok(snap.pipe.outputBytes < snap.pipe.inputBytes && snap.pipe.savedBytes > 0)
})

await check('relative workdir is resolved against session cwd on pre-execute', async () => {
  const relWorkdir = mkdtempSync(join(tmpdir(), 'dsh-rtk-relwd-'))
  const sub = join(relWorkdir, 'sub')
  mkdirSync(sub)
  try {
    const exec = {
      name: 'ops_bash',
      agent: { session: { header: { cwd: relWorkdir } } },
      arguments: Object.freeze({ command: 'git status', workdir: 'sub' })
    }
    assert.equal(resolveCommandWorkdir(exec.arguments, exec), sub)
    await runHook(exec)
  } finally {
    rmSync(relWorkdir, { recursive: true, force: true })
  }
})

await check('no cross-call decision cache: project allow/deny rules and hot edits apply immediately', async () => {
  const { runRtkRewrite } = await import('../lib/rewrite.js')
  const baseDir = mkdtempSync(join(tmpdir(), 'dsh-rtk-rules-'))
  const dirAllow = join(baseDir, 'allow')
  const dirDeny = join(baseDir, 'deny')
  for (const [dir, rule] of [[dirAllow, 'allow'], [dirDeny, 'deny']]) {
    mkdirSync(join(dir, '.claude'), { recursive: true })
    writeFileSync(join(dir, '.claude', 'settings.json'), JSON.stringify({ permissions: { [rule]: ['Bash(git status)'] } }))
  }
  try {
    const rt = { shell: shellSeam, subprocess: subprocessSeam }
    const a = await runRtkRewrite(rt, 'git status', { workdir: dirAllow })
    assert.equal(a?.exitCode, 0, `allow project expected exit 0, got ${JSON.stringify(a)}`)
    assert.equal(a?.rewritten, 'rtk git status')

    const b = await runRtkRewrite(rt, 'git status', { workdir: dirDeny })
    assert.equal(b?.exitCode, 2, `deny project expected exit 2, got ${JSON.stringify(b)}`)

    // Hot rule change in project A: allow -> deny, identical command text.
    writeFileSync(join(dirAllow, '.claude', 'settings.json'), JSON.stringify({ permissions: { deny: ['Bash(git status)'] } }))
    const a2 = await runRtkRewrite(rt, 'git status', { workdir: dirAllow })
    assert.equal(a2?.exitCode, 2, 'hot deny edit must be seen immediately (no stale cache)')
  } finally {
    rmSync(baseDir, { recursive: true, force: true })
  }
})

await check('leading `--help` is not swallowed by `rtk rewrite` help and passes through unrewritten', async () => {
  const handle = subprocessSeam.spawn({ argv: ['rtk', 'rewrite', '--', '--help'], cwd: repoRoot, env: {}, graceMs: 2000 })
  const outcome = await handle.done
  assert.equal(outcome.exitCode, 1, `expected exit 1 for --help, got ${outcome.exitCode}`)
  const exec = { name: 'ops_bash', arguments: Object.freeze({ command: '--help' }) }
  await runHook(exec)
  assert.equal(exec.arguments.command, '--help')
})

await check('real rtk pipe recovery hash is readable via rtk_recall through the real shell', async () => {
  // Build compiler warnings that rtk 1.3+ condenses into a `[+N hidden: rtk recall <hash>]` form.
  const warnings = Array.from({ length: 200 }, (_, i) =>
    `warning: unused variable: \`x${i}\`\n --> src/main.rs:${i}:9\n  |\n${i} |     let x${i} = ${i};\n  |         ^\n  |\n  = note: #[warn(unused_variables)] on by default\n`
  ).join('\n')
  const pipeHandle = subprocessSeam.spawn({
    argv: ['rtk', 'pipe'],
    cwd: repoRoot,
    env: {},
    stdio: { stdin: { data: warnings }, stdout: { maxBytes: 4 * 1024 * 1024 }, stderr: { maxBytes: 65536 } },
    graceMs: 2000
  })
  await pipeHandle.done
  const piped = pipeHandle.collected.stdout.readFrom(0).text
  const match = piped.match(/rtk recall ([0-9a-f]{4,64})/i)
  assert.ok(match, `expected an rtk recall recovery hash from real rtk pipe, got: ${piped.slice(-300)}`)
  const hash = match[1]

  const registered = []
  registerRtkRecallTool(
    { tools: { register: (tool) => registered.push(tool) } },
    { shell: shellSeam, shellEnv: { collect: () => ({}) } }
  )
  assert.equal(registered.length, 1)
  const recallTool = registered[0]
  const exec = { name: 'rtk_recall', arguments: { hash, lines: 40 }, agent: { session: { header: { cwd: repoRoot } } } }
  const result = await recallTool.execute({ hash, lines: 40 }, exec)
  const combined = `${result.stdout.text}\n${result.stderr.text}`
  assert.equal(result.exitCode, 0, `rtk recall failed: ${combined.slice(0, 400)}`)
  assert.ok(result.stdout.text.includes('src/main.rs'), `expected hidden warning lines, got: ${result.stdout.text.slice(0, 300)}`)
  assert.ok(result.stdout.text.trim().split('\n').length >= 20, `expected multiple hidden lines, got: ${result.stdout.text}`)

  // Invalid hashes and mutually exclusive flags are rejected locally, without shelling out.
  await assert.rejects(() => recallTool.execute({ hash: 'abc' }), /invalid hash/)
  await assert.rejects(() => recallTool.execute({ hash, from: 2, lines: 3 }), /cannot be combined/)
})

await check('rtk_stats action `plugin` reports instance counters without calling the shell', async () => {
  const metrics = createMetrics()
  metrics.counters.probes = 7
  metrics.counters.rewritten = 4
  metrics.counters.pipeInputBytes = 1000
  metrics.counters.pipeSavedBytes = 600
  const registered = []
  registerRtkStatsTool(
    { tools: { register: (tool) => registered.push(tool) } },
    { shell: shellSeam, shellEnv: { collect: () => ({}) } },
    metrics
  )
  const before = state.shellCalls
  const textRes = await registered[0].execute({ action: 'plugin', format: 'text' }, { name: 'rtk_stats' })
  const jsonRes = await registered[0].execute({ action: 'plugin', format: 'json' }, { name: 'rtk_stats' })
  assert.equal(state.shellCalls, before, 'local plugin stats must not invoke a shell')
  assert.equal(textRes.exitCode, 0)
  assert.ok(textRes.stdout.text.includes('probes: 7'), textRes.stdout.text)
  const parsed = JSON.parse(jsonRes.stdout.text)
  assert.equal(parsed.counters.rewritten, 4)
  assert.equal(parsed.pipe.savedPercent, 60)
})

await check('post-execute keeps a short result untouched', async () => {
  const exec = { name: 'ops_bash', arguments: Object.freeze({ command: 'git status' }), signal: new AbortController().signal }
  recordRewrite(exec, { from: 'git status', to: 'rtk git status' })
  const base = { kind: 'accept', content: [{ type: 'text', text: 'tiny' }] }
  const decision = await postExecute(exec, { content: base.content, isError: false }, async () => base)
  assert.equal(decision, base)
})

// --- Regression checks from the first full review (M1, M2, M3, L6) ---
await check('M1 live: 5- and 100-error javac diagnostics never enter real rtk pipe and keep every symbol', async () => {
  for (const count of [5, 100]) {
    const javac = Array.from({ length: count }, (_, i) =>
      `Test.java:${i + 1}: error: cannot find symbol\n        v${i}.compute()\n        ^\n  symbol:   variable v${i}\n  location: class Test`
    ).join('\n') + `\n${count} errors`
    let pipeSpawns = 0
    const spySub = {
      spawn(spec) {
        if (spec.argv[1] === 'pipe') pipeSpawns += 1
        return subprocessSeam.spawn(spec)
      }
    }
    const layerHandlers = []
    installPostExecuteLayer(
      { on: (_e, fn) => layerHandlers.push(fn), off() {} },
      { subprocess: spySub, shellEnv: { collect: () => ({}) } },
      normalizeConfig({ compressThresholdBytes: 1, compressMinSavingsBytes: 0, compressMinSavingsPercent: 1 })
    )
    const exec = { name: 'ops_bash', arguments: { command: 'javac Test.java' } }
    const base = { kind: 'accept', content: [{ type: 'text', text: javac }] }
    // Wrapper exits 0 to strip [exit code: N] — text diagnostics must still be protected.
    const decision = await layerHandlers[0](exec, { content: base.content, isError: false }, async () => base)
    assert.equal(pipeSpawns, 0, `javac ${count}-error output must not be piped`)
    assert.equal(decision.content[0].text, javac)
    assert.ok((decision.content[0].text.match(/symbol:\s+variable/g) || []).length === count)
  }
})

await check('M3 live: missing rtk (real ENOENT) and missing cwd skip shell cold start on real subprocess', async () => {
  const metrics = createMetrics()
  const shellBefore = state.shellCalls
  const emptyBinDir = mkdtempSync(join(tmpdir(), 'dsh-rtk-empty-bin-'))
  try {
    const t0 = Date.now()
    const out = await runRtkRewrite(
      { subprocess: subprocessSeam, shell: shellSeam },
      'git status',
      { workdir: repoRoot, timeoutMs: 5000, dshEnv: { PATH: emptyBinDir }, metrics }
    )
    const elapsed = Date.now() - t0
    assert.equal(out, null)
    assert.ok(elapsed < 1000, `missing-rtk probe took ${elapsed}ms (expected fast fail without pwsh fallback)`)
    assert.equal(state.shellCalls, shellBefore, 'missing rtk must not trigger shell fallback')
    assert.equal(metrics.counters.unavailable, 1, JSON.stringify(metrics.counters))
    assert.equal(metrics.counters.probes, 1)

    const badCwd = join(tmpdir(), 'dsh-rtk-missing-cwd-' + process.pid + '-' + Date.now())
    const out2 = await runRtkRewrite(
      { subprocess: subprocessSeam, shell: shellSeam },
      'git status',
      { workdir: badCwd, timeoutMs: 5000, metrics }
    )
    assert.equal(out2, null)
    assert.equal(state.shellCalls, shellBefore, 'missing cwd must not fall back to shell in wrong cwd')
    assert.equal(metrics.counters.errors, 1, JSON.stringify(metrics.counters))
  } finally {
    rmSync(emptyBinDir, { recursive: true, force: true })
  }
})

await check('M2 live: external abort terminates a real running probe promptly, counts cancelled not timeouts, skips shell', async () => {
  const metrics = createMetrics()
  let terminated = 0
  const spySub = {
    spawn(spec) {
      const handle = subprocessSeam.spawn({ ...spec, argv: ['node', '-e', 'setTimeout(() => {}, 60000)'] })
      return {
        ...handle,
        done: handle.done,
        terminate() { terminated += 1; handle.terminate() }
      }
    }
  }
  // subprocessSeam argv[0] is node -> rtk rewrite would pass argv[1..] to node, which fails immediately.
  // So spawn a real sleeping node directly via node:child_process and wrap it in the subprocess shape.
  const realHandle = {
    spawn() {
      const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore', windowsHide: true })
      const done = new Promise((resolve) => child.on('close', (code, signal) => resolve({ exitCode: code, signal })))
      return { done, terminate() { terminated += 1; child.kill() }, collected: { stdout: { readFrom: () => ({ text: '' }) }, stderr: { readFrom: () => ({ text: '' }) } } }
    }
  }
  void spySub
  const controller = new AbortController()
  const shellBefore = state.shellCalls
  const started = Date.now()
  const pending = runRtkRewrite(
    { subprocess: realHandle, shell: shellSeam },
    'git status',
    { workdir: repoRoot, timeoutMs: 10000, signal: controller.signal, metrics }
  )
  setTimeout(() => controller.abort(), 30)
  const out = await pending
  const elapsed = Date.now() - started
  assert.equal(out, null)
  assert.ok(elapsed < 1500, `cancel took ${elapsed}ms`)
  assert.ok(terminated >= 1, 'terminate must be called on external abort')
  assert.equal(state.shellCalls, shellBefore, 'cancel must never retry shell')
  assert.equal(metrics.counters.cancelled, 1)
  assert.equal(metrics.counters.timeouts, 0)
})

// L6 must run in a real MSYS Git Bash with `rtk` reachable, NOT System32 WSL bash.
const gitBash = findGitBashWithRtk()
if (!gitBash) {
  results.push({
    label: 'L6 live: bash shell seam preserves single quotes in command via rtk rewrite (Git Bash)',
    ok: true,
    skipped: true,
    reason: 'no Git Bash with a working rtk binary found on this machine'
  })
} else {
await check(`L6 live: bash shell seam preserves single quotes in command via rtk rewrite (${gitBash.bashPath})`, async () => {
  const bashExe = gitBash.bashPath
  const bashShell = {
    program: { dialect: 'bash', executable: bashExe },
    resolve: (r) => r,
    execute(spec) {
      state.shellCalls += 1
      const child = spawn(bashExe, ['-c', spec.command], {
        cwd: spec.workdir || repoRoot,
        env: { ...process.env, ...(spec.env || {}), ...(spec.dshEnv || {}) },
        windowsHide: true
      })
      let stdout = '', stderr = ''
      child.stdout.on('data', (d) => { stdout += d })
      child.stderr.on('data', (d) => { stderr += d })
      return {
        result: () => new Promise((resolve) => child.on('close', (code) => resolve({
          exitCode: code, signal: null, timedOut: false, aborted: false,
          stdout: { text: stdout, truncated: false }, stderr: { text: stderr, truncated: false }
        })))
      }
    }
  }
  const out = await runRtkRewrite({ shell: bashShell }, "git log --format='%h' -3", { workdir: repoRoot })
  assert.ok(out, 'bash shell seam rewrite must succeed')
  assert.equal(out.rewritten, "rtk git log --format='%h' -3", 'single quotes in format string must reach rtk verbatim, stderr: ' + out.message)
  assert.equal(out.exitCode, 3)
})

await check(`bash dialect: withRtkDbEnvForShell strict & non-strict run cleanly (${gitBash.bashPath})`, async () => {
  const { withRtkDbEnvForShell } = await import('../lib/rewrite.js')
  const bashExe = gitBash.bashPath
  const bashShell = { program: { dialect: 'bash', executable: bashExe } }
  const runBash = (cmd) => new Promise((resolve) => {
    const child = spawn(bashExe, ['-c', cmd], { cwd: repoRoot, windowsHide: true })
    let stdout = '', stderr = ''
    child.stdout.on('data', (d) => { stdout += d })
    child.stderr.on('data', (d) => { stderr += d })
    child.on('close', (code) => resolve({ exitCode: code, stdout, stderr }))
  })
  const plain = withRtkDbEnvForShell(bashShell, 'rtk --version')
  const r1 = await runBash(plain)
  assert.equal(r1.exitCode, 0, `plain bash failed: ${r1.stderr}`)
  assert.match(r1.stdout, /rtk \d+\.\d+\.\d+/)

  const strict = withRtkDbEnvForShell(bashShell, 'rtk pipeline status', { strict: true })
  const r2 = await runBash(strict)
  assert.equal(r2.exitCode, 0, `strict bash failed: ${r2.stderr}`)
  assert.match(r2.stdout, /pipeline:/i)

  // Persistent bash runs `eval -- '<command>'` in one resident shell process;
  // a top-level `exit 1` would kill it. Simulate that host contract twice in
  // one bash process with every DB candidate blocked by a regular file.
  const { mkdtempSync, rmSync } = await import('node:fs')
  const blockerDir = mkdtempSync(join(tmpdir(), 'dsh-rtk-bash-'))
  const blocker = join(blockerDir, 'blocker')
  writeFileSync(blocker, 'x')
  const restrictedRoot = join(blocker, 'nope')
  const prevDshHome = process.env.DSH_HOME
  const prevRtkDb = process.env.RTK_DB_PATH
  try {
    process.env.DSH_HOME = restrictedRoot
    delete process.env.RTK_DB_PATH
    const strictWrapped = withRtkDbEnvForShell(bashShell, 'echo MAIN_RAN', { strict: true })
    const nonStrictWrapped = withRtkDbEnvForShell(bashShell, 'cd . && echo NS_OK')
    const origDb = `${restrictedRoot}/orig.db`
    const quoteBash = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`
    const script = [
      `export TMPDIR=${quoteBash(restrictedRoot)}`,
      `export TEMP=${quoteBash(restrictedRoot)}`,
      `export TMP=${quoteBash(restrictedRoot)}`,
      'unset RTK_DB_PATH',
      `eval -- ${quoteBash(strictWrapped)}`,
      `printf 'STRICT_STATUS=%s\\n' "$?"`,
      `printf 'AFTER_EVAL\\n'`,
      '[ -z "${RTK_DB_PATH+x}" ] && printf "CLEAN_DB\\n"',
      '[ -z "${__dshrtk_ok+x}" ] && printf "CLEAN_OK\\n"',
      `export RTK_DB_PATH=${quoteBash(origDb)}`,
      `eval -- ${quoteBash(strictWrapped)}`,
      `printf 'RESTORED_STATUS=%s\\n' "$?"`,
      `[ "$RTK_DB_PATH" = ${quoteBash(origDb)} ] && printf 'RESTORED_DB\\n'`,
      '[ -z "${__dshrtk_ok+x}" ] && printf "RESTORED_OK\\n"',
      'unset RTK_DB_PATH',
      `eval -- ${quoteBash(nonStrictWrapped)}`,
      `printf 'NS_STATUS=%s\\n' "$?"`,
      `printf 'NS_AFTER\\n'`,
      '[ -z "${RTK_DB_PATH+x}" ] && printf "NS_CLEAN_DB\\n"',
      '[ -z "${__dshrtk_ok+x}" ] && printf "NS_CLEAN_OK\\n"'
    ].join('\n')
    const r3 = await runBash(script)
    assert.ok(!r3.stdout.includes('MAIN_RAN'), `strict wrapper must not execute main command: ${r3.stdout}`)
    assert.match(r3.stdout, /STRICT_STATUS=[1-9]\d*/)
    assert.match(r3.stdout, /RESTORED_STATUS=[1-9]\d*/)
    assert.ok(r3.stdout.includes('AFTER_EVAL'), `resident bash must survive strict eval: ${r3.stdout}`)
    assert.ok(r3.stdout.includes('CLEAN_DB') && r3.stdout.includes('CLEAN_OK'), `strict eval must not leak env: ${r3.stdout}`)
    assert.ok(r3.stdout.includes('RESTORED_DB') && r3.stdout.includes('RESTORED_OK'), `pre-set RTK_DB_PATH must be restored: ${r3.stdout}`)
    assert.ok(r3.stdout.includes('NS_OK') && r3.stdout.includes('NS_AFTER'), `non-strict eval must run in current shell: ${r3.stdout}`)
    assert.match(r3.stdout, /NS_STATUS=0/)
    assert.ok(r3.stdout.includes('NS_CLEAN_DB') && r3.stdout.includes('NS_CLEAN_OK'), `non-strict eval must not leak env: ${r3.stdout}`)
    assert.match(r3.stderr, /^$/, `persistent bash wrapper must not emit stderr: ${r3.stderr}`)

    // With TMPDIR/TEMP/TMP and DSH_HOME all blocked, every DB candidate fails:
    // strict must print the readable message and return rc 1 without killing bash.
    const blockedScript = [
      `export TMPDIR=${quoteBash(restrictedRoot)}`,
      `export TEMP=${quoteBash(restrictedRoot)}`,
      `export TMP=${quoteBash(restrictedRoot)}`,
      // Bash on Windows converts /tmp to a native temp dir; force a POSIX-only
      // candidate so the restricted root is genuinely the last fallback.
      'unset RTK_DB_PATH',
      `eval -- ${quoteBash(strictWrapped)}`,
      `printf 'BLOCKED_STATUS=%s\\n' "$?"`,
      `printf 'BLOCKED_AFTER\\n'`,
      '[ -z "${RTK_DB_PATH+x}" ] && printf "BLOCKED_CLEAN_DB\\n"',
      '[ -z "${__dshrtk_ok+x}" ] && printf "BLOCKED_CLEAN_OK\\n"'
    ].join('\n')
    const r4 = await runBash(blockedScript)
    assert.ok(r4.stdout.includes(RTK_DB_UNAVAILABLE_MESSAGE), `expected strict DB message: ${r4.stdout}`)
    assert.ok(!r4.stdout.includes('MAIN_RAN'), `strict wrapper must not execute main command: ${r4.stdout}`)
    assert.match(r4.stdout, /BLOCKED_STATUS=1/)
    assert.ok(r4.stdout.includes('BLOCKED_AFTER'), `resident bash must survive strict eval: ${r4.stdout}`)
    assert.ok(r4.stdout.includes('BLOCKED_CLEAN_DB') && r4.stdout.includes('BLOCKED_CLEAN_OK'), `strict eval must not leak env: ${r4.stdout}`)
    assert.match(r4.stderr, /^$/, `persistent bash wrapper must not emit stderr: ${r4.stderr}`)
  } finally {
    if (prevDshHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevDshHome
    if (prevRtkDb === undefined) delete process.env.RTK_DB_PATH
    else process.env.RTK_DB_PATH = prevRtkDb
    try { rmSync(blockerDir, { recursive: true, force: true }) } catch {}
  }
})
}

await check('verify.js accepts real rtk rewrites for npx/cat/head/tail', async () => {
  const { verifyRewrite } = await import('../lib/verify.js')
  for (const cmd of [
    'npx tsc --noEmit',
    'cat package.json',
    'head -n 20 README.md',
    'head --lines 3 package.json',
    'head --lines=3 package.json',
    'tail --lines 3 package.json',
    'tail --lines=3 package.json'
  ]) {
    const out = await runRtkRewrite({ subprocess: subprocessSeam }, cmd, { workdir: repoRoot })
    assert.ok(out && (out.exitCode === 0 || out.exitCode === 3) && out.rewritten, `expected rewrite for ${cmd}, got ${JSON.stringify(out)}`)
    const verdict = verifyRewrite(cmd, out.rewritten)
    assert.equal(verdict.ok, true, `verifyRewrite rejected ${cmd} -> ${out.rewritten}: ${verdict.reason}`)
  }
})

await check('rtk pipe -f log compresses synthetic ISO log lines better than plain rtk pipe', async () => {
  const logBody = Array.from(
    { length: 80 },
    (_, i) => `2026-12-25T10:00:${String(i % 60).padStart(2, '0')}Z INFO  worker[${i % 4}] processed batch item=${i} status=ok duration=12ms`
  ).join('\n') + '\n'
  const runPipeArgv = async (argv) => {
    const h = subprocessSeam.spawn({
      argv,
      cwd: repoRoot,
      stdio: { stdin: { data: logBody }, stdout: { maxBytes: 65536 }, stderr: { maxBytes: 65536 } }
    })
    const done = await h.done
    assert.equal(done.exitCode, 0)
    return h.collected.stdout.readFrom(0).text
  }
  const plainOut = await runPipeArgv(['rtk', 'pipe'])
  const logOut = await runPipeArgv(['rtk', 'pipe', '-f', 'log'])
  assert.ok(Buffer.byteLength(logOut, 'utf8') < Buffer.byteLength(plainOut, 'utf8'),
    `expected -f log (${Buffer.byteLength(logOut)}B) < plain (${Buffer.byteLength(plainOut)}B)`)
})

await check('pre-execute skips run_in_background:true against live rtk and counts backgroundSkipped', async () => {
  const listeners = {}
  const registeredTools = []
  const metrics = createMetrics()
  const ctx = {
    shell: shellSeam,
    shellEnv: { collect: () => ({}) },
    systemPrompt: { section() {} },
    tools: { register: (def) => { registeredTools.push(def); return () => {} } },
    get: (name) => (name === 'subprocess' ? subprocessSeam : undefined),
    on(ev, fn) { (listeners[ev] ??= []).push(fn) }
  }
  apply(ctx, { metrics })
  const statsTool = registeredTools.find((t) => t.name === 'rtk_stats')
  assert.ok(statsTool, 'rtk_stats must be registered')
  const beforeRes = await statsTool.execute({ action: 'plugin', format: 'json' }, {})
  const before = JSON.parse(beforeRes.stdout.text)
  const bgExec = { name: 'pwsh', arguments: Object.freeze({ command: 'git status', run_in_background: true }) }
  await listeners['tools/pre-execute'][0](bgExec, async () => ({ kind: 'allow' }))
  assert.equal(bgExec.arguments.command, 'git status')
  const afterRes = await statsTool.execute({ action: 'plugin', format: 'json' }, {})
  const after = JSON.parse(afterRes.stdout.text)
  assert.equal(after.counters.backgroundSkipped, before.counters.backgroundSkipped + 1)
  assert.equal(after.counters.backgroundSkipped, 1)
})

await check('rtk_stats pipeline and gain --failures work on live rtk', async () => {
  const { buildRtkStatsCommand } = await import('../lib/stats-tool.js')
  for (const args of [{ action: 'pipeline' }, { action: 'gain', failures: true, format: 'text' }]) {
    const cmd = buildRtkStatsCommand(args)
    const argv = cmd.split(/\s+/)
    const h = subprocessSeam.spawn({
      argv,
      cwd: repoRoot,
      stdio: { stdin: 'ignore', stdout: { maxBytes: 65536 }, stderr: { maxBytes: 65536 } }
    })
    const done = await h.done
    assert.equal(done.exitCode, 0, `${cmd} exited ${done.exitCode}: ${h.collected.stderr.readFrom(0).text}`)
  }
})

// --- RTK_DB_PATH redirect: full permission and restricted-sandbox behavior ---
const isPowerShell = SHELL.label === 'pwsh' || SHELL.label === 'powershell'
const restrictedDir = 'Q:\\dsh-rtk-nope'

function withRestrictedEnv(fn) {
  const keys = ['DSH_HOME', 'TEMP', 'TMP']
  const saved = {}
  for (const key of keys) saved[key] = process.env[key]
  try {
    for (const key of keys) process.env[key] = restrictedDir
    return fn()
  } finally {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
  }
}

if (isPowerShell) {
  await check('full permission: strict RTK_DB_PATH prelude exits 0 without SQLite error 14', async () => {
    const previous = process.env.DSH_HOME
    let wrapped
    try {
      delete process.env.DSH_HOME
      wrapped = withRtkDbEnv('rtk gain --format text', { strict: true })
    } finally {
      if (previous === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previous
    }
    const result = await shellSeam.execute({ command: wrapped, workdir: repoRoot }).result()
    const combined = `${result.stdout.text}${result.stderr.text}`
    assert.equal(result.exitCode, 0, `exit ${result.exitCode}: ${combined.slice(0, 400)}`)
    assert.ok(!/Error code 14/.test(combined), `raw sqlite error leaked: ${combined.slice(0, 400)}`)
    assert.ok(result.stdout.text.length > 0, 'expected rtk gain output')
  })

  await check('sandbox: strict prelude exits 1 with a clear message and clean stderr', async () => {
    await withRestrictedEnv(async () => {
      const command = withRtkDbEnv('rtk gain --format text', { strict: true })
      const result = await shellSeam.execute({
        command,
        workdir: repoRoot,
        env: { DSH_HOME: restrictedDir, TEMP: restrictedDir, TMP: restrictedDir, RTK_DB_PATH: '' }
      }).result()
      const combined = `${result.stdout.text}${result.stderr.text}`
      assert.equal(result.exitCode, 1, `exit ${result.exitCode}: ${combined.slice(0, 400)}`)
      assert.equal(result.stderr.text.trim(), '', `stderr must stay clean: ${result.stderr.text.slice(0, 300)}`)
      assert.equal(result.stdout.text.trim(), RTK_DB_UNAVAILABLE_MESSAGE)
      assert.ok(!/Error code 14|InvalidOperation/.test(combined), `raw shell error leaked: ${combined.slice(0, 400)}`)
    })
  })

  await check('sandbox: non-strict prelude still runs the command and leaves no probe files', async () => {
    const realStorages = dirname(rtkDbPath())
    await withRestrictedEnv(async () => {
      const command = withRtkDbEnv('rtk git status')
      const result = await shellSeam.execute({
        command,
        workdir: repoRoot,
        env: { DSH_HOME: restrictedDir, TEMP: restrictedDir, TMP: restrictedDir, RTK_DB_PATH: '' }
      }).result()
      assert.equal(result.exitCode, 0, `command must still run: ${result.stderr.text.slice(0, 300)}`)
      assert.ok(result.stdout.text.length > 0, 'expected rtk git status output')
      const leaked = []
      for (const dir of [repoRoot, realStorages]) {
        try {
          for (const name of readdirSync(dir)) {
            if (name.startsWith('.dsh-rtk-probe-')) leaked.push(join(dir, name))
          }
        } catch {}
      }
      assert.deepEqual(leaked, [], 'probe files must be removed')
    })
  })
} else {
  for (const label of [
    'full permission: strict RTK_DB_PATH prelude exits 0 without SQLite error 14',
    'sandbox: strict prelude exits 1 with a clear message and clean stderr',
    'sandbox: non-strict prelude still runs the command and leaves no probe files'
  ]) {
    results.push({ label, ok: true, skipped: true, reason: `shell=${SHELL.label}, PowerShell required` })
  }
}

const skipped = results.filter((r) => r.skipped)
const executed = results.filter((r) => !r.skipped)
const failed = executed.filter((r) => !r.ok)
for (const r of results) {
  const tag = r.skipped ? 'SKIP' : r.ok ? 'PASS' : 'FAIL'
  const reason = r.skipped && r.reason ? ` (${r.reason})` : ''
  console.log(`${tag}  ${r.label}${reason}`)
}

console.log(`\nshell=${SHELL.label}  rtk=${rtkVersion}  shellExit(ask)=${shellAskExit}`)
if (baselineText) {
  console.log('\n--- baseline: git status (first 4 lines) ---')
  console.log(baselineText.split('\n').slice(0, 4).join('\n'))
  console.log('\n--- rewritten: rtk git status (first 4 lines) ---')
  console.log(rewrittenText.split('\n').slice(0, 4).join('\n'))
}

if (failed.length > 0) {
  for (const f of failed) console.error(`\n${f.label}\n${(f.err && f.err.stack) || f.err}`)
  process.exit(1)
}
console.log(`\n${executed.length - failed.length}/${executed.length} executed live checks passed${skipped.length > 0 ? ` (${skipped.length} SKIP)` : ''}`)
