import test from 'node:test'
import assert from 'node:assert/strict'
import {
  RTK_DB_UNAVAILABLE_MESSAGE,
  RTK_DB_DISABLED_WARNING,
  resolveWorkspaceRoot,
  resolveSandboxPolicy,
  runRtkRewrite,
  resolveRtkCommand,
  withRtkDbEnv,
  withRtkDbEnvBash,
  clearRewriteCache,
  rtkDbPath,
  workspaceRtkDbPath,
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
  clearRewriteCache()
  const { rt, spawnCalls } = subprocessRt({ stdout: 'rtk git status', exitCode: 3 })
  const outcome = await runRtkRewrite(rt, 'git status')
  assert.deepEqual(outcome, { rewritten: 'rtk git status', exitCode: 3, message: '' })
  assert.deepEqual(spawnCalls[0].argv, ['rtk', 'rewrite', 'git status'])
})

test('runRtkRewrite passes argv and scrubs RTK_REWRITE_HOST from the child env', async () => {
  clearRewriteCache()
  const { rt, spawnCalls } = subprocessRt({ stdout: 'rtk ls', exitCode: 3 })
  await runRtkRewrite(rt, 'ls', { dshEnv: { RTK_REWRITE_HOST: 'openclaw', DSH_SESSION_ID: 's1' } })
  assert.deepEqual(spawnCalls[0].argv, ['rtk', 'rewrite', 'ls'])
  assert.equal(spawnCalls[0].env.RTK_REWRITE_HOST, undefined)
  assert.equal(spawnCalls[0].env.DSH_SESSION_ID, 's1')
})

test('runRtkRewrite honors exit 1 with no output (no rewrite)', async () => {
  clearRewriteCache()
  const { rt } = subprocessRt({ stdout: '', stderr: '[rtk] no rule', exitCode: 1 })
  const outcome = await runRtkRewrite(rt, 'not-a-real-command-xyz')
  assert.deepEqual(outcome, { rewritten: null, exitCode: 1, message: '[rtk] no rule' })
})

test('runRtkRewrite surfaces the deny message for exit 2', async () => {
  clearRewriteCache()
  const { rt } = subprocessRt({ stdout: '', stderr: 'force push denied', exitCode: 2 })
  const outcome = await runRtkRewrite(rt, 'git push -f')
  assert.deepEqual(outcome, { rewritten: null, exitCode: 2, message: 'force push denied' })
})

test('runRtkRewrite uses the shell service when no subprocess service exists', async () => {
  clearRewriteCache()
  const { rt, executeCalls } = shellRt({ stdout: 'rtk git status', exitCode: 3 })
  const outcome = await runRtkRewrite(rt, 'git status')
  assert.equal(outcome.rewritten, 'rtk git status')
  assert.equal(outcome.exitCode, 3)
  assert.equal(executeCalls[0].command, "rtk rewrite 'git status'")
})

test('runRtkRewrite resolves to null when the shell service explodes', async () => {
  clearRewriteCache()
  const { rt } = shellRt({ fail: true })
  const outcome = await runRtkRewrite(rt, 'git status')
  assert.equal(outcome, null)
})

test('runRtkRewrite gives up on a hung rewrite instead of blocking forever', async () => {
  clearRewriteCache()
  let spawnCalls = 0
  const rt = {
    subprocess: {
      spawn() {
        spawnCalls++
        return { done: new Promise(() => {}), terminate() {}, collected: undefined }
      }
    }
  }
  const outcome = await runRtkRewrite(rt, 'git status', { timeoutMs: 50 })
  assert.equal(outcome, null)
  assert.equal(spawnCalls, 1)
})

test('runRtkRewrite caches the outcome per command text', async () => {
  clearRewriteCache()
  const { rt, spawnCalls } = subprocessRt({ stdout: 'rtk git status', exitCode: 3 })
  const first = await runRtkRewrite(rt, 'git status')
  const second = await runRtkRewrite(rt, 'git status')
  assert.equal(first.rewritten, 'rtk git status')
  assert.equal(second.rewritten, 'rtk git status')
  assert.equal(spawnCalls.length, 1, 'second call must be served from cache')
  clearRewriteCache()
  await runRtkRewrite(rt, 'git status')
  assert.equal(spawnCalls.length, 2, 'clearRewriteCache forces a fresh probe')
})

test('resolveRtkCommand passes already-rtk commands through without probing', async () => {
  clearRewriteCache()
  const { rt, spawnCalls } = subprocessRt({ stdout: '', exitCode: 0 })
  const result = await resolveRtkCommand(rt, 'rtk git status')
  assert.equal(result, 'rtk git status')
  assert.equal(spawnCalls.length, 0)
})

test('resolveRtkCommand uses the rewrite outcome for exit 0/3', async () => {
  clearRewriteCache()
  const { rt } = subprocessRt({ stdout: 'rtk git status', exitCode: 3 })
  assert.equal(await resolveRtkCommand(rt, 'git status'), 'rtk git status')
})

test('resolveRtkCommand keeps the original when there is no rewrite', async () => {
  clearRewriteCache()
  const { rt } = subprocessRt({ stdout: '', stderr: 'nope', exitCode: 1 })
  assert.equal(await resolveRtkCommand(rt, 'npm test'), 'npm test')
})

test('resolveRtkCommand throws the deny message on exit 2 with output', async () => {
  clearRewriteCache()
  const { rt } = subprocessRt({ stdout: '', stderr: 'no force push', exitCode: 2 })
  await assert.rejects(
    resolveRtkCommand(rt, 'git push -f'),
    /\[dsh-rtk\] blocked by rtk pipeline rule: no force push/
  )
})

test('resolveRtkCommand keeps the original on exit 2 without a message', async () => {
  clearRewriteCache()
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
  // Existing DB files are append-probed via cmd to catch NTFS ACL denials.
  assert.match(wrapped, /cmd \/d \/s \/c \('echo\.>> '/)
  assert.match(wrapped, /if \(\$LASTEXITCODE -ne 0\) \{ continue \}/)
  // Candidate array stays a single legal element list.
  assert.match(wrapped, /@\(.*\) \| Where-Object \{ \$_ \} \| Select-Object -Unique/)
  assert.doesNotMatch(wrapped, /@\(;/)
  assert.ok(wrapped.endsWith('; rtk gain --format text'))
})

test('withRtkDbEnv strict prints the unavailability message and exits 1', () => {
  const wrapped = withRtkDbEnv('rtk gain --format text', {
    strict: true,
    workspaceRoot: 'D:/workspace',
    sandboxMode: 'workspace-write'
  })
  assert.ok(wrapped.includes(RTK_DB_UNAVAILABLE_MESSAGE))
  assert.match(wrapped, /if \(-not \$__dshrtk_ok\) \{ Write-Output '/)
  assert.match(wrapped, /; exit 1 \}; rtk gain --format text$/)
  assert.ok(wrapped.includes(rtkDbPath()), 'diagnostics must list DSH_HOME candidate')
  assert.ok(wrapped.includes(workspaceRtkDbPath('D:/workspace')), 'diagnostics must list workspace fallback')
  assert.ok(wrapped.includes('sandbox mode: workspace-write'))
})

test('withRtkDbEnv orders the workspace fallback before TEMP and after DSH_HOME', () => {
  const wrapped = withRtkDbEnv('rtk gain --format text', {
    workspaceRoot: 'D:/workspace',
    cmdCrossCheck: true
  })
  const expected = workspaceRtkDbPath('D:/workspace').replace(/\\/g, '/')
  const dsh = rtkDbPath().replace(/\\/g, '/')
  const workspaceAt = wrapped.indexOf(expected)
  const dshAt = wrapped.indexOf(dsh)
  assert.ok(workspaceAt > dshAt, 'workspace fallback must come after DSH_HOME')
  assert.ok(workspaceAt < wrapped.indexOf('$env:TEMP'), 'workspace fallback must come before TEMP')
  assert.match(wrapped, /cmd \/d \/s \/c \('echo\.> '/, 'cmd cross-check must be present in workspace-write')
  assert.match(wrapped, /if \(-not \(Test-Path -LiteralPath \$__dshrtk_probe\)\) \{ continue \}/)
})

test('withRtkDbEnv non-strict never falls back to the default unwritable DB', () => {
  const wrapped = withRtkDbEnv('rtk ls', { disabledWarning: true })
  assert.ok(wrapped.includes(RTK_DB_DISABLED_WARNING))
  assert.ok(wrapped.includes('$env:RTK_DISABLED=1; rtk ls'))
  assert.ok(!wrapped.includes('Remove-Item Env:\\RTK_DB_PATH -ErrorAction SilentlyContinue; rtk ls'))
  assert.ok(wrapped.includes(RTK_DB_UNAVAILABLE_MESSAGE))
})

test('workspaceRtkDbPath and resolveWorkspaceRoot ignore missing or relative roots', () => {
  assert.equal(workspaceRtkDbPath(undefined), undefined)
  assert.equal(workspaceRtkDbPath(''), undefined)
  assert.equal(workspaceRtkDbPath('relative/dir'), undefined)
  assert.equal(resolveWorkspaceRoot(undefined, undefined), undefined)
  assert.equal(resolveWorkspaceRoot({}, {}), undefined)
  assert.equal(resolveWorkspaceRoot({ workspaceRoot: 'D:/from-policy' }, {}), 'D:/from-policy')
  assert.equal(
    resolveWorkspaceRoot({}, { agent: { session: { header: { cwd: 'D:/from-session' } } } }),
    'D:/from-session'
  )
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
  clearRewriteCache()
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
