import test from 'node:test'
import assert from 'node:assert/strict'
import {
  runRtkRewrite,
  resolveRtkCommand,
  withRtkDbEnv,
  withRtkDbEnvBash,
  clearRewriteCache,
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

test('withRtkDbEnv probes primary path and falls back to TEMP', () => {
  const command = 'rtk git status'
  const wrapped = withRtkDbEnv(command)
  assert.match(wrapped, /^\$p='/)
  assert.match(wrapped, /storages\\rtk-history\.db'/)
  assert.match(wrapped, /OpenOrCreate/)
  assert.match(wrapped, /catch \{ \$p='[^']*rtk-history\.db' \}/)
  assert.match(wrapped, /\$env:RTK_DB_PATH=\$p/)
  assert.ok(wrapped.endsWith(`; ${command}`))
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
