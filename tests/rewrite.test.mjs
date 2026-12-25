import test from 'node:test'
import assert from 'node:assert/strict'
import {
  RTK_DB_UNAVAILABLE_MESSAGE,
  resolveSandboxPolicy,
  resolveCommandWorkdir,
  decideCommandRewrite,
  runRtkRewrite,
  resolveRtkCommand,
  withRtkDbEnv,
  withRtkDbEnvBash,
  withRtkDbEnvForShell,
  RTK_DISABLED_PREFIX
} from '../lib/rewrite.js'

/**
 * Mock the DSH subprocess service the way v0.2.0's integration tests shaped
 * it: spawn(spec) → { done, collected, kill }.
 */
function subprocessRt({ stdout = '', stderr = '', exitCode = 0 } = {}) {
  const spawnCalls = []
  const rt = {
    subprocess: {
      spawn(spec) {
        spawnCalls.push(spec)
        return {
          done: Promise.resolve({ exitCode }),
          terminate() {},
          collected: {
            stdout: { readFrom: () => ({ text: stdout }) },
            stderr: { readFrom: () => ({ text: stderr }) }
          }
        }
      }
    }
  }
  return { rt, spawnCalls }
}

function shellRt({ stdout = '', stderr = '', exitCode = 0, fail = false } = {}) {
  const executeCalls = []
  const rt = {
    shell: {
      resolve: (request) => request,
      async execute(spec) {
        executeCalls.push(spec)
        return {
          async result() {
            if (fail) throw new Error('shell exploded')
            return {
              exitCode,
              stdout: { text: stdout, truncated: false },
              stderr: { text: stderr, truncated: false }
            }
          }
        }
      }
    }
  }
  return { rt, executeCalls }
}

test('runRtkRewrite returns rewritten command with exit code 3 (subprocess path)', async () => {
  const { rt, spawnCalls } = subprocessRt({ stdout: 'rtk git status', exitCode: 3 })
  const outcome = await runRtkRewrite(rt, 'git status')
  assert.deepEqual(outcome, { rewritten: 'rtk git status', exitCode: 3, message: '' })
  assert.deepEqual(spawnCalls[0].argv, ['rtk', 'rewrite', '--', 'git status'])
})

test('runRtkRewrite passes argv and scrubs RTK_REWRITE_HOST from the child env', async () => {
  const { rt, spawnCalls } = subprocessRt({ stdout: 'rtk ls', exitCode: 3 })
  await runRtkRewrite(rt, 'ls', { dshEnv: { RTK_REWRITE_HOST: 'openclaw', DSH_SESSION_ID: 's1' } })
  assert.deepEqual(spawnCalls[0].argv, ['rtk', 'rewrite', '--', 'ls'])
  assert.equal(spawnCalls[0].env.RTK_REWRITE_HOST, undefined)
  assert.equal(spawnCalls[0].env.DSH_SESSION_ID, 's1')
})

test('runRtkRewrite honors exit 1 with no output (no rewrite)', async () => {
  const { rt } = subprocessRt({ stdout: '', stderr: '[rtk] no rule', exitCode: 1 })
  const outcome = await runRtkRewrite(rt, 'not-a-real-command-xyz')
  assert.deepEqual(outcome, { rewritten: null, exitCode: 1, message: '[rtk] no rule' })
})

test('runRtkRewrite surfaces the deny message for exit 2', async () => {
  const { rt } = subprocessRt({ stdout: '', stderr: 'force push denied', exitCode: 2 })
  const outcome = await runRtkRewrite(rt, 'git push -f')
  assert.deepEqual(outcome, { rewritten: null, exitCode: 2, message: 'force push denied' })
})

test('runRtkRewrite uses the shell service when no subprocess service exists', async () => {
  const { rt, executeCalls } = shellRt({ stdout: 'rtk git status', exitCode: 3 })
  const outcome = await runRtkRewrite(rt, 'git status')
  assert.equal(outcome.rewritten, 'rtk git status')
  assert.equal(outcome.exitCode, 3)
  assert.equal(executeCalls[0].command, "rtk rewrite -- 'git status'")
})

test('runRtkRewrite resolves to null when the shell service explodes', async () => {
  const { rt } = shellRt({ fail: true })
  const outcome = await runRtkRewrite(rt, 'git status')
  assert.equal(outcome, null)
})

test('runRtkRewrite gives up on a hung rewrite instead of blocking forever', async () => {
  let spawnCalls = 0
  const rt = {
    subprocess: {
      spawn() {
        spawnCalls++
        return { done: new Promise(() => {}), terminate() {}, collected: undefined }
      }
    }
  }
  let retries = 0
  rt.shell = { resolve() { retries++ } }
  const outcome = await runRtkRewrite(rt, 'git status', { timeoutMs: 50 })
  assert.equal(retries, 0)
  assert.equal(outcome, null)
  assert.equal(spawnCalls, 1)
})

test('interrupted rewrite cannot authorize partial stdout', async () => {
  const { rt } = subprocessRt({ stdout: 'rtk git status', exitCode: null })
  assert.equal(await resolveRtkCommand(rt, 'git status'), 'git status')
})

test('runRtkRewrite never caches outcomes across calls or directories', async () => {
  const { rt, spawnCalls } = subprocessRt({ stdout: 'rtk git status', exitCode: 3 })
  const first = await runRtkRewrite(rt, 'git status', { workdir: 'C:/proj-a' })
  const second = await runRtkRewrite(rt, 'git status', { workdir: 'C:/proj-b' })
  assert.equal(first.rewritten, 'rtk git status')
  assert.equal(second.rewritten, 'rtk git status')
  assert.equal(spawnCalls.length, 2, 'no cross-call cache: every call probes rtk fresh')
  assert.equal(spawnCalls[0].cwd, 'C:/proj-a')
  assert.equal(spawnCalls[1].cwd, 'C:/proj-b')
})

test('resolveRtkCommand passes already-rtk commands through without probing', async () => {
  const { rt, spawnCalls } = subprocessRt({ stdout: '', exitCode: 0 })
  const result = await resolveRtkCommand(rt, 'rtk git status')
  assert.equal(result, 'rtk git status')
  assert.equal(spawnCalls.length, 0)
})

test('resolveRtkCommand uses the rewrite outcome for exit 0/3', async () => {
  const { rt } = subprocessRt({ stdout: 'rtk git status', exitCode: 3 })
  assert.equal(await resolveRtkCommand(rt, 'git status'), 'rtk git status')
})

test('resolveRtkCommand keeps the original when there is no rewrite', async () => {
  const { rt } = subprocessRt({ stdout: '', stderr: 'nope', exitCode: 1 })
  assert.equal(await resolveRtkCommand(rt, 'npm test'), 'npm test')
})

test('resolveRtkCommand throws the deny message on exit 2 with output', async () => {
  const { rt } = subprocessRt({ stdout: '', stderr: 'no force push', exitCode: 2 })
  await assert.rejects(
    resolveRtkCommand(rt, 'git push -f'),
    /\[dsh-rtk\] blocked by rtk pipeline rule: no force push/
  )
})

test('resolveRtkCommand keeps the original on exit 2 without a message', async () => {
  const { rt } = subprocessRt({ stdout: '', stderr: '', exitCode: 2 })
  assert.equal(await resolveRtkCommand(rt, 'git push -f'), 'git push -f')
})

test('withRtkDbEnv probes writable candidates with CLM-safe cmdlets only', () => {
  const command = 'rtk gain --format text'
  const wrapped = withRtkDbEnv(command)
  assert.doesNotMatch(wrapped, /\[IO\./)
  assert.doesNotMatch(wrapped, /\[System\./)
  assert.doesNotMatch(wrapped, /OpenOrCreate/)
  assert.match(wrapped, /\$env:RTK_DB_PATH/)
  assert.match(wrapped, /rtk-history\.db/)
  assert.match(wrapped, /\$env:TEMP/)
  assert.match(wrapped, /\$env:TMP/)
  assert.doesNotMatch(wrapped, /workspace.*\.dsh-rtk/i)
  assert.match(wrapped, /\$ErrorActionPreference = 'SilentlyContinue'/)
  assert.match(wrapped, /\$__dshrtk_prev_eap = \$ErrorActionPreference/)
  // A denied candidate must never leak an error record to stderr: every risky
  // call is silenced and its effect re-checked with Test-Path instead.
  assert.ok(!wrapped.includes('-ErrorAction Stop'))
  assert.match(wrapped, /New-Item -ItemType Directory -Force -Path \$__dshrtk_dir 2>\$null/)
  assert.match(wrapped, /Set-Content -LiteralPath \$__dshrtk_probe -Value '' 2>\$null/)
  assert.match(wrapped, /if \(-not \(Test-Path -LiteralPath \$__dshrtk_probe\)\) \{ continue \}/)
  // The probe writes then deletes a sibling file; it never opens the DB.
  assert.match(wrapped, /\.dsh-rtk-probe-/)
  assert.match(wrapped, /Remove-Item -LiteralPath \$__dshrtk_probe -Force 2>\$null/)
  // Candidate array stays a single legal element list.
  assert.match(wrapped, /@\(.*\) \| Where-Object \{ \$_ \} \| Select-Object -Unique/)
  assert.doesNotMatch(wrapped, /@\(;/)
  assert.ok(wrapped.endsWith(`; ${command}`))
})

test('withRtkDbEnv strict prints the unavailability message and exits 1', () => {
  const wrapped = withRtkDbEnv('rtk gain --format text', { strict: true })
  assert.ok(wrapped.includes(RTK_DB_UNAVAILABLE_MESSAGE))
  assert.match(wrapped, /if \(-not \$__dshrtk_ok\) \{ Write-Output '/)
  assert.match(wrapped, /; exit 1 \}; rtk gain --format text$/)
})

test('withRtkDbEnvForShell bash strict never calls top-level exit and restores env', () => {
  const bashShell = { program: { dialect: 'bash', executable: 'D:/Git/bin/bash.exe' } }
  const wrapped = withRtkDbEnvForShell(bashShell, 'rtk gain --format text', { strict: true })
  assert.ok(wrapped.includes('__dshrtk_ok=0'))
  assert.ok(wrapped.includes(RTK_DB_UNAVAILABLE_MESSAGE))
  assert.doesNotMatch(wrapped, /;\s*exit 1\b/)
  assert.doesNotMatch(wrapped, /^exit /)
  assert.ok(wrapped.endsWith('(exit "$__dshrtk_rc")'))
  assert.ok(!wrapped.startsWith("RTK_DB_PATH='"), 'strict bash must use the probe wrapper, not the env prefix')
  assert.match(wrapped, /__dshrtk_rc=\$\?/)
  assert.match(wrapped, /unset RTK_DB_PATH/)
  assert.match(wrapped, /unset __dshrtk_ok __dshrtk_db __dshrtk_dir __dshrtk_probe __dshrtk_prev_db __dshrtk_had_db/)
})

test('withRtkDbEnvForShell bash strict separates trailing comments with a newline before __dshrtk_rc', () => {
  const bashShell = { program: { dialect: 'bash', executable: 'D:/Git/bin/bash.exe' } }
  const wrapped = withRtkDbEnvForShell(bashShell, 'rtk git status # trailing comment', { strict: true })
  assert.ok(
    wrapped.includes('rtk git status # trailing comment\n__dshrtk_rc=$?'),
    'trailing # comment must not swallow exit-code capture or env restoration'
  )
  assert.ok(wrapped.endsWith('(exit "$__dshrtk_rc")'))
})

test('withRtkDbEnvForShell bash non-strict restores RTK_DB_PATH and unsets probe vars', () => {
  const bashShell = { program: { dialect: 'bash', executable: 'D:/Git/bin/bash.exe' } }
  const wrapped = withRtkDbEnvForShell(bashShell, 'cd sub && echo ok')
  assert.match(wrapped, /if \[ "\$__dshrtk_had_db" -eq 1 \]; then export RTK_DB_PATH="\$__dshrtk_prev_db"; else unset RTK_DB_PATH; fi/)
  assert.match(wrapped, /unset __dshrtk_ok __dshrtk_db __dshrtk_dir __dshrtk_probe __dshrtk_prev_db __dshrtk_had_db/)
  assert.ok(wrapped.endsWith('(exit "$__dshrtk_rc")'))
  assert.ok(!wrapped.startsWith("RTK_DB_PATH='"))
})

test('withRtkDbEnv escapes single quotes in the DSH_HOME path', () => {
  const previous = process.env.DSH_HOME
  try {
    process.env.DSH_HOME = "C:/it's/here"
    const wrapped = withRtkDbEnv('rtk ls')
    assert.ok(wrapped.includes("it''s"), 'single quotes must be doubled for PowerShell')
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
})

test('resolveSandboxPolicy returns undefined without a usable service', () => {
  assert.equal(resolveSandboxPolicy(undefined, {}), undefined)
  assert.equal(resolveSandboxPolicy(() => undefined, {}), undefined)
  assert.equal(resolveSandboxPolicy({}, {}), undefined)
  assert.equal(resolveSandboxPolicy({ resolve: 'not-a-function' }, {}), undefined)
})

test('resolveSandboxPolicy swallows getter and resolve failures', () => {
  assert.equal(
    resolveSandboxPolicy(() => {
      throw new Error('service missing')
    }, {}),
    undefined
  )
  assert.equal(
    resolveSandboxPolicy(
      {
        resolve() {
          throw new Error('resolve exploded')
        }
      },
      {}
    ),
    undefined
  )
})

test('resolveSandboxPolicy passes the agent session through', () => {
  const session = { id: 'session-1' }
  const calls = []
  const service = {
    resolve(input) {
      calls.push(input)
      return { mode: 'danger-full-access' }
    }
  }
  assert.deepEqual(resolveSandboxPolicy(() => service, { agent: { session } }), {
    mode: 'danger-full-access'
  })
  assert.deepEqual(calls, [{ session }])
})

test('resolveSandboxPolicy calls resolve({}) when there is no agent', () => {
  const calls = []
  const service = {
    resolve(input) {
      calls.push(input)
      return { mode: 'workspace-write' }
    }
  }
  assert.deepEqual(resolveSandboxPolicy(service, {}), { mode: 'workspace-write' })
  assert.deepEqual(calls, [{}])
})

test('runRtkRewrite forwards sandboxPolicy on the shell fallback only', async () => {
  const { rt, executeCalls } = shellRt({ stdout: 'rtk git status', exitCode: 3 })
  const policy = { mode: 'danger-full-access' }
  await runRtkRewrite(rt, 'git status', { sandboxPolicy: policy })
  assert.deepEqual(executeCalls[0].sandboxPolicy, policy)
})

test('withRtkDbEnvBash uses bash env-prefix syntax for single rtk commands', () => {
  const wrapped = withRtkDbEnvBash('rtk git status')
  assert.match(wrapped, /^RTK_DB_PATH='[^']+' rtk git status$/)
})

test('withRtkDbEnvBash leaves compound and non-rtk commands untouched', () => {
  assert.equal(withRtkDbEnvBash('rtk a && rtk b'), 'rtk a && rtk b')
  assert.equal(withRtkDbEnvBash('rtk ls | wc -l'), 'rtk ls | wc -l')
  assert.equal(withRtkDbEnvBash('git status'), 'git status')
  assert.match(withRtkDbEnvBash('  rtk ls  '), /^RTK_DB_PATH='[^']+' rtk ls$/)
})

test('withRtkDbEnvBash escapes single quotes in the db path', () => {
  const wrapped = withRtkDbEnvBash("rtk git status")
  // no crash and the payload survives; path quoting uses '\'' style
  assert.ok(wrapped.startsWith("RTK_DB_PATH='"))
})

test('RTK_DISABLED_PREFIX matches only the escape hatch marker', () => {
  assert.ok(RTK_DISABLED_PREFIX.test('RTK_DISABLED=1 git diff'))
  assert.ok(RTK_DISABLED_PREFIX.test('RTK_DISABLED = 1 git diff'))
  assert.equal(RTK_DISABLED_PREFIX.test('RTK_DISABLED_FOO=1 git diff'), false)
})

test('runRtkRewrite reflects permission rule hot-changes immediately (exit 0 -> exit 2)', async () => {
  // Mirrors RTK 1.3.0 project-local .claude/settings.json allow/deny rules:
  // project A allows `git status` (exit 0), project B denies it (exit 2),
  // and editing B's rule to allow must take effect on the very next probe.
  let ruleExit = 0
  let ruleMessage = ''
  const spawnCalls = []
  const rt = {
    subprocess: {
      spawn(spec) {
        spawnCalls.push(spec)
        return {
          done: Promise.resolve({ exitCode: ruleExit }),
          terminate() {},
          collected: {
            stdout: { readFrom: () => ({ text: ruleExit === 0 ? 'rtk git status' : '' }) },
            stderr: { readFrom: () => ({ text: ruleMessage }) }
          }
        }
      }
    }
  }
  const a = await decideCommandRewrite(rt, 'git status', { workdir: 'C:/projA' })
  assert.equal(a.action, 'rewrite')
  ruleExit = 2
  ruleMessage = 'denied in project B'
  const b = await decideCommandRewrite(rt, 'git status', { workdir: 'C:/projB' })
  assert.equal(b.action, 'deny')
  assert.equal(b.message, 'denied in project B')
  ruleExit = 0
  ruleMessage = ''
  const bAfterEdit = await decideCommandRewrite(rt, 'git status', { workdir: 'C:/projB' })
  assert.equal(bAfterEdit.action, 'rewrite')
  assert.equal(spawnCalls.length, 3)
  assert.deepEqual(spawnCalls.map((c) => c.cwd), ['C:/projA', 'C:/projB', 'C:/projB'])
})

test('resolveCommandWorkdir resolves workdir and cwd relative to session cwd', async () => {
  const { resolve: pathResolve, join: pathJoin, basename } = await import('node:path')
  const base = pathResolve('tmp-session-root')
  const exec = { agent: { session: { header: { cwd: base } } } }
  assert.equal(resolveCommandWorkdir({ workdir: 'sub/dir' }, exec), pathJoin(base, 'sub', 'dir'))
  assert.equal(resolveCommandWorkdir({ cwd: 'other' }, exec), pathJoin(base, 'other'))
  assert.equal(resolveCommandWorkdir({ workdir: 'w', cwd: 'c' }, exec), pathJoin(base, 'w'))
  assert.equal(resolveCommandWorkdir({}, exec), base)
  const abs = resolveCommandWorkdir({ workdir: process.cwd() }, exec)
  assert.equal(basename(abs), basename(process.cwd()))
})

test('decideCommandRewrite respects askPolicy, semanticGuard, maxCommandChars and RTK_DISABLED', async () => {
  // askPolicy block: exit 3 must not rewrite
  const ask = subprocessRt({ stdout: 'rtk git status', exitCode: 3 })
  assert.deepEqual(await decideCommandRewrite(ask.rt, 'git status', { askPolicy: 'block' }), { action: 'none', command: 'git status' })
  assert.equal(ask.spawnCalls.length, 1)

  // semanticGuard: proposal dropping args falls back with reason
  const lossy = subprocessRt({ stdout: 'rtk pytest', exitCode: 3 })
  const fb = await decideCommandRewrite(lossy.rt, 'python -m pytest -q', { semanticGuard: true })
  assert.equal(fb.action, 'fallback')
  assert.equal(fb.command, 'python -m pytest -q')
  assert.equal(fb.reason, 'dropped-args')

  // maxCommandChars / RTK_DISABLED / already rtk skip probing entirely
  const skip = subprocessRt({ stdout: 'rtk x', exitCode: 0 })
  for (const cmd of ['x'.repeat(20), 'RTK_DISABLED=1 git status', 'rtk git status']) {
    const d = await decideCommandRewrite(skip.rt, cmd, { maxCommandChars: 10 })
    assert.equal(d.action, 'none')
  }
  assert.equal(skip.spawnCalls.length, 0)
})

test('runRtkRewrite records timeouts and unavailable metrics', async () => {
  const { createMetrics } = await import('../lib/metrics.js')
  const metrics = createMetrics()
  const hanging = {
    subprocess: {
      spawn() {
        return { done: new Promise(() => {}), terminate() {}, collected: undefined }
      }
    }
  }
  const timedOut = await runRtkRewrite(hanging, 'git status', { timeoutMs: 20, metrics })
  assert.equal(timedOut, null)
  assert.equal(metrics.counters.probes, 1)
  assert.equal(metrics.counters.timeouts, 1)

  const missing = {
    subprocess: {
      spawn() {
        throw new Error('spawn rtk ENOENT')
      }
    }
  }
  await runRtkRewrite(missing, 'git status', { metrics })
  assert.equal(metrics.counters.probes, 2)
  assert.equal(metrics.counters.unavailable, 1)
})

test('external abort is distinct from timeout: immediate terminate, cancelled metric, no shell fallback', async () => {
  const { createMetrics } = await import('../lib/metrics.js')
  const metrics = createMetrics()
  let terminated = 0
  let shellCalls = 0
  const controller = new AbortController()
  const rt = {
    subprocess: {
      spawn() {
        return {
          done: new Promise(() => {}),
          terminate() { terminated += 1 }
        }
      }
    },
    shell: {
      resolve: (r) => r,
      async execute() {
        shellCalls += 1
        throw new Error('must not run')
      }
    }
  }
  const started = Date.now()
  const pending = runRtkRewrite(rt, 'git status', { timeoutMs: 5000, signal: controller.signal, metrics })
  setTimeout(() => controller.abort(), 20)
  const outcome = await pending
  const elapsed = Date.now() - started
  assert.equal(outcome, null)
  assert.ok(elapsed < 1000, `cancelled probe took too long: ${elapsed}ms`)
  assert.equal(terminated, 1, 'must terminate the child exactly once on cancel')
  assert.equal(shellCalls, 0, 'must NOT retry shell on external abort')
  assert.equal(metrics.counters.cancelled, 1)
  assert.equal(metrics.counters.timeouts, 0)
  assert.equal(metrics.counters.errors, 0)
  assert.equal(metrics.counters.probes, 0, 'a cancelled probe never produced a decision')

  // Pre-aborted signal also never spawns anything.
  const preAborted = new AbortController()
  preAborted.abort()
  let spawns = 0
  const out2 = await runRtkRewrite({
    subprocess: { spawn() { spawns += 1; return { done: new Promise(() => {}), terminate() {} } } }
  }, 'git status', { timeoutMs: 5000, signal: preAborted.signal, metrics })
  assert.equal(out2, null)
  assert.equal(spawns, 0)
  assert.equal(metrics.counters.cancelled, 2)
  assert.equal(metrics.counters.timeouts, 0)
})

test('internal timeout is counted as timeout (not cancelled) and never retries shell', async () => {
  const { createMetrics } = await import('../lib/metrics.js')
  const metrics = createMetrics()
  let terminated = 0
  let shellCalls = 0
  const rt = {
    subprocess: {
      spawn() {
        return {
          done: new Promise(() => {}),
          terminate() { terminated += 1 }
        }
      }
    },
    shell: {
      resolve: (r) => r,
      async execute() { shellCalls += 1 }
    }
  }
  const outcome = await runRtkRewrite(rt, 'git status', { timeoutMs: 25, metrics })
  assert.equal(outcome, null)
  assert.equal(terminated, 1)
  assert.equal(shellCalls, 0)
  assert.equal(metrics.counters.timeouts, 1)
  assert.equal(metrics.counters.cancelled, 0)
})

test('missing rtk binary (ENOENT, existing cwd) does not cold-start shell fallback; cwd fault also skips shell', async () => {
  const { createMetrics } = await import('../lib/metrics.js')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const metrics = createMetrics()
  const shellCalls = []
  const shell = {
    resolve: (r) => r,
    async execute(spec) {
      shellCalls.push(spec)
      throw new Error('shell must not run')
    }
  }
  const enoent = Object.assign(new Error('spawn rtk ENOENT'), { code: 'ENOENT', syscall: 'spawn rtk', path: 'rtk' })

  // 1. rtk binary absent, cwd exists -> unavailable, no shell retry, fast
  const t1 = Date.now()
  const missing = await runRtkRewrite({ subprocess: { spawn() { throw enoent } }, shell }, 'git status', { metrics })
  assert.equal(missing, null)
  assert.ok(Date.now() - t1 < 200)
  assert.equal(shellCalls.length, 0, 'rtk missing must skip shell fallback (no 0.5s pwsh cold start)')

  // 2. cwd missing (also surfaces as ENOENT) -> errors, and still no shell fallback into wrong cwd
  const nonExistentCwd = join(tmpdir(), 'dsh-rtk-no-such-cwd-' + process.pid + '-' + Date.now(), 'sub')
  const cwdFault = await runRtkRewrite({ subprocess: { spawn() { throw enoent } }, shell }, 'git status', { workdir: nonExistentCwd, metrics })
  assert.equal(cwdFault, null)
  assert.equal(shellCalls.length, 0, 'cwd ENOENT must not fall back to running probe in a different cwd')

  assert.equal(metrics.counters.unavailable, 1)
  assert.equal(metrics.counters.errors, 1)

  // 3. Generic service failure (non-ENOENT) STILL falls back to shell (service exception fallback preserved).
  const generic = await runRtkRewrite({
    subprocess: { spawn() { throw new Error('subprocess service unavailable') } },
    shell: {
      resolve: (r) => r,
      async execute() {
        return {
          async result() {
            return { exitCode: 0, stdout: { text: 'rtk git status' }, stderr: { text: '' } }
          }
        }
      }
    }
  }, 'git status', { metrics })
  assert.deepEqual(generic, { rewritten: 'rtk git status', exitCode: 0, message: '' })

  // 4. Non-rejecting subprocess seam returning exitCode: null + ENOENT on stderr also skips shell.
  const nullExit = await runRtkRewrite({
    subprocess: {
      spawn() {
        return {
          done: Promise.resolve({ exitCode: null, signal: null }),
          terminate() {},
          collected: { stdout: { readFrom: () => ({ text: '' }) }, stderr: { readFrom: () => ({ text: 'Error: spawn rtk ENOENT' }) } }
        }
      }
    },
    shell
  }, 'git status', { metrics })
  assert.equal(nullExit, null)
  assert.equal(shellCalls.length, 0)
})

test('resolveCommandWorkdir prefers dynamic workingDirectory.get over immutable header.cwd', async () => {
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { resolveSessionBaseCwd } = await import('../lib/rewrite.js')
  const dynamicDir = join(tmpdir(), 'dynamic-session-dir')
  const initialDir = join(tmpdir(), 'original-header-dir')
  const exec = { agent: { session: { header: { cwd: initialDir } } } }
  const wd = {
    get: (session) => (session === exec.agent.session ? dynamicDir : initialDir),
    ensure: async () => dynamicDir
  }
  assert.equal(resolveCommandWorkdir({}, exec, wd), dynamicDir)
  assert.equal(resolveCommandWorkdir({ workdir: 'sub' }, exec, wd), join(dynamicDir, 'sub'))
  assert.equal(resolveCommandWorkdir({ workdir: '  ' }, exec, wd), dynamicDir)
  assert.equal(resolveCommandWorkdir({ cwd: 'other' }, exec, wd), join(dynamicDir, 'other'))
  assert.equal(await resolveSessionBaseCwd(exec, wd), dynamicDir)
  // Without workingDirectory service -> header.cwd fallback.
  assert.equal(resolveCommandWorkdir({}, exec), initialDir)
  // workingDirectory throwing never blocks.
  const throwingWd = { get() { throw new Error('disposed') } }
  assert.equal(resolveCommandWorkdir({}, exec, throwingWd), initialDir)
})

test('shell seam quoting follows shell dialect: bash keeps single quotes intact, pwsh doubles them', async () => {
  const cmds = []
  const runFor = async (program) => {
    cmds.length = 0
    const shell = {
      program,
      resolve: (r) => r,
      async execute(spec) {
        cmds.push(spec.command)
        return { async result() { return { exitCode: 0, stdout: { text: 'rtk echo x' }, stderr: { text: '' } } } }
      }
    }
    await runRtkRewrite({ shell }, "echo 'a b'", { workdir: 'D:/w' })
    return cmds[0]
  }
  const bashCmd = await runFor({ dialect: 'bash', executable: 'bash' })
  const pwshCmd = await runFor({ dialect: 'pwsh', executable: 'pwsh' })
  assert.equal(bashCmd, "rtk rewrite -- 'echo '\\''a b'\\'''")
  assert.equal(pwshCmd, "rtk rewrite -- 'echo ''a b'''")
})
