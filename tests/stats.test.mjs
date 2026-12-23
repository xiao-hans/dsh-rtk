import test from 'node:test'
import assert from 'node:assert/strict'
import { buildRtkStatsCommand, registerRtkStatsTool } from '../lib/stats-tool.js'

test('gain is the default report and renders text', () => {
  assert.equal(buildRtkStatsCommand({}), 'rtk gain --format text')
})

test('gain accepts json, project scope and history', () => {
  assert.equal(
    buildRtkStatsCommand({ action: 'gain', format: 'json', project: true, history: true }),
    'rtk gain --format json --project --history'
  )
})

test('discover maps project:false to --all and forwards limit/since', () => {
  assert.equal(
    buildRtkStatsCommand({ action: 'discover', format: 'json', project: false, limit: 5, since: 7 }),
    'rtk discover --format json --all --limit 5 --since 7'
  )
})

test('session stays text-only instead of silently dropping --format', () => {
  assert.equal(buildRtkStatsCommand({ action: 'session' }), 'rtk session')
  assert.throws(() => buildRtkStatsCommand({ action: 'session', format: 'json' }), /text only/)
})

test('invalid arguments are rejected, not forwarded to rtk', () => {
  assert.throws(() => buildRtkStatsCommand({ action: 'reset' }), /invalid action/)
  assert.throws(() => buildRtkStatsCommand({ action: 'gain', format: 'yaml' }), /invalid format/)
  assert.throws(() => buildRtkStatsCommand({ action: 'discover', limit: 0 }), /invalid limit/)
  assert.throws(() => buildRtkStatsCommand({ action: 'discover', since: -1 }), /invalid since/)
})

function harness() {
  const registered = []
  const calls = []
  const ctx = { tools: { register(definition) { registered.push(definition); return () => {} } } }
  const services = {
    shell: {
      resolve: (request) => request,
      async execute(spec) {
        calls.push(spec)
        return {
          async result() {
            return {
              exitCode: 0,
              signal: null,
              timedOut: false,
              aborted: false,
              timeoutMs: 0,
              stdout: { text: '{"summary":{"total_commands":1}}', truncated: false },
              stderr: { text: '', truncated: false }
            }
          }
        }
      }
    },
    shellEnv: { collect: () => ({}) }
  }
  return { ctx, services, registered, calls }
}

test('rtk_stats is registered read-only and executes through the shell service', async () => {
  const { ctx, services, registered, calls } = harness()
  registerRtkStatsTool(ctx, services)

  assert.equal(registered.length, 1)
  const tool = registered[0]
  assert.equal(tool.name, 'rtk_stats')
  assert.deepEqual(tool.parameters.required, ['action'])

  const value = await tool.execute(
    { action: 'gain', format: 'json' },
    { signal: undefined, agent: { session: { header: { cwd: 'D:/workspace' } } } }
  )
  assert.equal(value.exitCode, 0)
  assert.equal(value.stdout.text, '{"summary":{"total_commands":1}}')
  assert.equal(calls.length, 1)
  assert.match(calls[0].command, /rtk gain --format json$/)
  assert.equal(calls[0].workdir, 'D:/workspace')
})

test('rtk_stats leaves the default ledger untouched unless statsRedirect is enabled', async () => {
  const { ctx, services, registered, calls } = harness()
  services.statsRedirect = false
  services.sandboxPolicy = { resolve: () => ({ mode: 'danger-full-access' }) }
  registerRtkStatsTool(ctx, services)

  await registered[0].execute({ action: 'gain' }, { signal: undefined })
  assert.equal(calls[0].command, 'rtk gain --format text')
  assert.deepEqual(calls[0].sandboxPolicy, { mode: 'danger-full-access' })
})

test('rtk_stats uses the strict prelude with workspace fallback when statsRedirect is enabled', async () => {
  const { ctx, services, registered, calls } = harness()
  services.statsRedirect = true
  services.sandboxPolicy = {
    resolve: () => ({ mode: 'workspace-write', workspaceRoot: 'D:/workspace' })
  }
  registerRtkStatsTool(ctx, services)

  await registered[0].execute({ action: 'gain' }, { signal: undefined })
  assert.match(calls[0].command, /^\$__dshrtk_prev_eap = \$ErrorActionPreference/)
  assert.ok(calls[0].command.includes('D:/workspace/.dsh-rtk/rtk-history.db'))
  assert.match(calls[0].command, /; exit 1 \}; rtk gain --format text$/)
  assert.deepEqual(calls[0].sandboxPolicy, { mode: 'workspace-write', workspaceRoot: 'D:/workspace' })
})
