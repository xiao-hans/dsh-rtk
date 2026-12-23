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
import { readdirSync, statSync, unlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { installPreExecuteRewrite } from '../lib/hook.js'
import { installPostExecuteLayer, recordRewrite } from '../lib/post-execute.js'
import { normalizeConfig } from '../lib/config.js'
import { RTK_DB_UNAVAILABLE_MESSAGE, RTK_DB_DISABLED_WARNING, rtkDbPath, withRtkDbEnv, workspaceRtkDbPath } from '../lib/rewrite.js'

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
await check('subprocess seam preserves exit 3; pwsh shell seam collapses it to 1', async () => {
  const handle = subprocessSeam.spawn({ argv: ['rtk', 'rewrite', 'git status'], cwd: repoRoot, env: {}, graceMs: 2000 })
  const outcome = await handle.done
  const text = handle.collected.stdout.readFrom(0).text.trim()
  assert.equal(outcome.exitCode, 3, `subprocess exit was ${outcome.exitCode}, expected 3`)
  assert.equal(text, 'rtk git status', `subprocess stdout was ${JSON.stringify(text)}`)

  const viaShell = await shellSeam.execute({ command: "rtk rewrite 'git status'", workdir: repoRoot }).result()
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

await check('post-execute marks a rewritten result and compresses it with rtk pipe', async () => {
  const body = Array.from({ length: 300 }, (_, i) => `M src/file${String(i).padStart(3, '0')}.txt`).join(String.fromCharCode(10))
  const exec = {
    name: 'ops_bash',
    arguments: Object.freeze({ command: 'git status' }),
    signal: new AbortController().signal
  }
  recordRewrite(exec, { from: 'git status', to: 'rtk git status' })
  const base = { kind: 'accept', content: [{ type: 'text', text: body }] }
  const decision = await postExecute(exec, { content: base.content, isError: false }, async () => base)
  const text = decision.content[0].text
  assert.ok(text.startsWith('[rtk] ran: rtk git status'), `marker missing: ${text.slice(0, 40)}`)
  assert.ok(text.length < body.length / 2, `rtk pipe did not compress: ${text.length} vs ${body.length}`)
})

await check('post-execute keeps a short result untouched', async () => {
  const exec = { name: 'ops_bash', arguments: Object.freeze({ command: 'git status' }), signal: new AbortController().signal }
  recordRewrite(exec, { from: 'git status', to: 'rtk git status' })
  const base = { kind: 'accept', content: [{ type: 'text', text: 'tiny' }] }
  const decision = await postExecute(exec, { content: base.content, isError: false }, async () => base)
  assert.equal(decision, base)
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
      const command = withRtkDbEnv('rtk gain --format text', {
        strict: true,
        sandboxMode: 'workspace-write',
        cmdCrossCheck: true
      })
      const result = await shellSeam.execute({
        command,
        workdir: repoRoot,
        env: { DSH_HOME: restrictedDir, TEMP: restrictedDir, TMP: restrictedDir, RTK_DB_PATH: '' },
        dshEnv: {
          DSH_HOME: 'Q:\\dsh-rtk-nope',
          TEMP: 'Q:\\dsh-rtk-nope',
          TMP: 'Q:\\dsh-rtk-nope',
          RTK_DB_PATH: ''
        }
      }).result()
      const combined = `${result.stdout.text}${result.stderr.text}`
      assert.equal(result.exitCode, 1, `exit ${result.exitCode}: ${combined.slice(0, 400)}`)
      assert.equal(result.stderr.text.trim(), '', `stderr must stay clean: ${result.stderr.text.slice(0, 300)}`)
      assert.ok(result.stdout.text.includes(RTK_DB_UNAVAILABLE_MESSAGE))
      assert.ok(result.stdout.text.includes('checked:'), 'diagnostics must list checked candidates')
      assert.ok(result.stdout.text.includes('sandbox mode:'), 'diagnostics must show sandbox mode')
      assert.ok(!/Error code 14|InvalidOperation/.test(combined), `raw shell error leaked: ${combined.slice(0, 400)}`)
      assert.ok(!result.stdout.text.includes(RTK_DB_DISABLED_WARNING))
    })
  })

  await check('sandbox: non-strict prelude still runs the command and leaves no probe files', async () => {
    const realStorages = dirname(rtkDbPath())
    const workspaceDir = dirname(workspaceRtkDbPath(repoRoot))
    const startedAt = Date.now()
    await withRestrictedEnv(async () => {
      const command = withRtkDbEnv('rtk git status', {
        disabledWarning: true,
        sandboxMode: 'workspace-write',
        cmdCrossCheck: true
      })
      const result = await shellSeam.execute({
        command,
        workdir: repoRoot,
        env: { DSH_HOME: restrictedDir, TEMP: restrictedDir, TMP: restrictedDir, RTK_DB_PATH: '' },
        dshEnv: {
          DSH_HOME: 'Q:\\dsh-rtk-nope',
          TEMP: 'Q:\\dsh-rtk-nope',
          TMP: 'Q:\\dsh-rtk-nope',
          RTK_DB_PATH: ''
        }
      }).result()
      assert.equal(result.exitCode, 0, `command must still run: ${result.stderr.text.slice(0, 300)}`)
      assert.ok(result.stdout.text.length > 0, 'expected rtk git status output')
      assert.ok(!/Error code 14/.test(`${result.stdout.text}${result.stderr.text}`))
      assert.ok(result.stdout.text.includes(RTK_DB_DISABLED_WARNING), 'all candidates failed so tracking must be disabled')
      const leaked = []
      for (const dir of [repoRoot, realStorages, workspaceDir]) {
        try {
          for (const name of readdirSync(dir)) {
            const isProbe = name.startsWith('.dsh-rtk-probe-') || name === '$__dshrtk_db' || name === '$__dshrtk_probe'
            if (isProbe && statSync(join(dir, name)).mtimeMs >= startedAt - 1000) {
              leaked.push(join(dir, name))
            }
          }
        } catch {}
      }
      assert.deepEqual(leaked, [], 'probe files must be removed')
    })
  })
} else {
  console.log(`skip  RTK_DB_PATH sandbox checks (shell=${SHELL.label}, PowerShell required)`)
}

for (const dir of [repoRoot, dirname(rtkDbPath()), dirname(workspaceRtkDbPath(repoRoot))]) {
  try {
    for (const name of readdirSync(dir)) {
      if (name.startsWith('.dsh-rtk-probe-')) {
        try { unlinkSync(join(dir, name)) } catch {}
      }
    }
  } catch {}
}
for (const name of ['$__dshrtk_db', '$__dshrtk_probe']) {
  try { unlinkSync(join(repoRoot, name)) } catch {}
}

const failed = results.filter((r) => !r.ok)
for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.label}`)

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
console.log(`\n${results.length}/${results.length} live checks passed`)
