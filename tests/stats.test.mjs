import test from 'node:test'
import assert from 'node:assert/strict'
import { buildRtkStatsCommand, registerRtkStatsTool } from '../lib/stats-tool.js'

test('gain is the default report and renders text', () => {
  assert.equal(buildRtkStatsCommand({}), 'rtk gain --format text')
})

test('gain accepts json, project scope, history, failures, period and quota', () => {
  assert.equal(
    buildRtkStatsCommand({
      action: 'gain',
      format: 'json',
      project: true,
      history: true,
      failures: true,
      period: 'weekly',
      quota: true
    }),
    'rtk gain --format json --project --history --failures --weekly --quota'
  )
})

test('audit and pipeline map to rtk hook-audit and rtk pipeline subcommands (text-only)', () => {
  assert.equal(buildRtkStatsCommand({ action: 'audit' }), 'rtk hook-audit')
  assert.equal(buildRtkStatsCommand({ action: 'audit', since: 14 }), 'rtk hook-audit --since 14')
  assert.equal(buildRtkStatsCommand({ action: 'pipeline' }), 'rtk pipeline status')
  assert.equal(buildRtkStatsCommand({ action: 'pipeline', detail: true }), 'rtk pipeline show')
  assert.throws(() => buildRtkStatsCommand({ action: 'audit', format: 'json' }), /text only/)
  assert.throws(() => buildRtkStatsCommand({ action: 'pipeline', format: 'json' }), /text only/)
})

test('invalid arguments are rejected, not forwarded to rtk', () => {
  assert.throws(() => buildRtkStatsCommand({ action: 'reset' }), /invalid action/)
  assert.throws(() => buildRtkStatsCommand({ action: 'gain', format: 'yaml' }), /invalid format/)
  assert.throws(() => buildRtkStatsCommand({ action: 'gain', period: 'yearly' }), /invalid period/)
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

test('rtk_stats is registered read-only and executes through the shell service', async (t) => {
  const path = await import('node:path')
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
  assert.equal(calls[0].workdir, path.resolve('D:/workspace'))
})

test('M4: rtk_recall truncation hints give correct paging offsets and respect list / 1000-cap / grep rules', async () => {
  const { registerRtkRecallTool } = await import('../lib/recall-tool.js')
  let stdoutText = ''
  const registered = []
  const ctx = { tools: { register(def) { registered.push(def); return () => {} } } }
  const services = {
    shell: {
      resolve: (r) => r,
      async execute() {
        return {
          async result() {
            return {
              exitCode: 0,
              signal: null,
              timedOut: false,
              aborted: false,
              timeoutMs: 0,
              stdout: { text: stdoutText, truncated: false },
              stderr: { text: '', truncated: false }
            }
          }
        }
      }
    },
    shellEnv: { collect: () => ({}) }
  }
  registerRtkRecallTool(ctx, services)
  const tool = registered[0]
  const exec = { signal: new AbortController().signal }
  const longText = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join('\n') + '\n'

  // 1. Normal paging with lines: 3 -> next offset is from: 4, and NEVER suggests increasing lines.
  stdoutText = longText
  const r1 = await tool.execute({ hash: 'abcd1234', lines: 3 }, exec)
  assert.ok(r1.stdout.text.startsWith('line 1\nline 2\nline 3\n'), 'returns first 3 lines')
  assert.match(r1.stdout.text, /from: 4/)
  assert.match(r1.stdout.text, /omit lines/)
  assert.doesNotMatch(r1.stdout.text, /increase lines|lines: 4/)

  // 2. Explicit from: 10 (lines omitted -> default maxLines 200) -> next offset is from: 210.
  stdoutText = Array.from({ length: 250 }, (_, i) => `line ${i + 10}`).join('\n') + '\n'
  const r2 = await tool.execute({ hash: 'abcd1234', from: 10 }, exec)
  assert.match(r2.stdout.text, /from: 210/)
  assert.doesNotMatch(r2.stdout.text, /increase/)

  // 3. At the 1000-line cap: never suggest increasing lines (and never say from + lines together).
  stdoutText = Array.from({ length: 1200 }, (_, i) => `l${i + 1}`).join('\n') + '\n'
  const r3 = await tool.execute({ hash: 'abcd1234', lines: 1000 }, exec)
  assert.equal(r3.stdout.truncated, true)
  assert.match(r3.stdout.text, /from: 1001/)
  assert.doesNotMatch(r3.stdout.text, /increase/i)
  assert.match(r3.stdout.text, /omit lines/)

  // 4. list: true truncation: must NOT suggest mutually-exclusive from/lines, must mention list mode.
  const r4 = await tool.execute({ list: true }, exec)
  // default maxLines is 200, and longText has only 20 lines -> not capped; build 250 lines:
  stdoutText = Array.from({ length: 250 }, (_, i) => `entry ${i + 1}`).join('\n') + '\n'
  const r5 = await tool.execute({ list: true }, exec)
  assert.equal(r5.stdout.truncated, true)
  assert.match(r5.stdout.text, /list mode does not accept from\/lines/)
  assert.doesNotMatch(r5.stdout.text, /continue with from/)
  assert.doesNotMatch(r5.stdout.text, /increase/)

  // 5. grep paging must NOT suggest `from` (from+grep is rejected by the tool; from slices source before grep).
  stdoutText = longText
  const r6 = await tool.execute({ hash: 'abcd1234', grep: 'line', lines: 5 }, exec)
  assert.match(r6.stdout.text, /larger lines/)
  assert.match(r6.stdout.text, /10/)
  assert.match(r6.stdout.text, /keeping the same grep/)
  assert.doesNotMatch(r6.stdout.text, /continue with from|from:\s*\d+/)

  // 6. Conflicting combinations are rejected locally without invoking shell.
  await assert.rejects(tool.execute({ hash: 'abcd1234', full: true, from: 5 }, exec), /full and from/)
  await assert.rejects(tool.execute({ hash: 'abcd1234', full: true, lines: 5 }, exec), /full and lines/)
  await assert.rejects(tool.execute({ hash: 'abcd1234', from: 5, grep: 'line' }, exec), /from and grep/)
})

test('L1: rtk_recall workdir resolves against workingDirectory.get dynamic cwd', async () => {
  const path = await import('node:path')
  const { registerRtkRecallTool } = await import('../lib/recall-tool.js')
  let seenRequest
  const registered = []
  const ctx = { tools: { register(def) { registered.push(def); return () => {} } } }
  const services = {
    shell: {
      resolve: (r) => { seenRequest = r; return r },
      async execute() {
        return { async result() { return { exitCode: 0, signal: null, timedOut: false, aborted: false, timeoutMs: 0, stdout: { text: 'ok' }, stderr: { text: '' } } } }
      }
    },
    shellEnv: { collect: () => ({}) },
    workingDirectory: { get: () => process.cwd() }
  }
  registerRtkRecallTool(ctx, services)
  await registered[0].execute({ hash: 'abcd', workdir: 'sub' }, { signal: undefined, agent: { session: { header: { cwd: 'D:/old-header' } } } })
  assert.equal(seenRequest.workdir, path.join(process.cwd(), 'sub'))
})

test('discover and session keep original assertions', () => {
  assert.equal(
    buildRtkStatsCommand({ action: 'discover', format: 'json', project: false, limit: 5, since: 7 }),
    'rtk discover --format json --all --limit 5 --since 7'
  )
  assert.equal(buildRtkStatsCommand({ action: 'session' }), 'rtk session')
  assert.throws(() => buildRtkStatsCommand({ action: 'session', format: 'json' }), /text only/)
})

test('rtk_stats uses non-strict DB prelude for pipeline and audit, strict for gain', async () => {
  const { ctx, services, registered, calls } = harness()
  registerRtkStatsTool(ctx, services)
  const tool = registered[0]
  await tool.execute({ action: 'gain' }, {})
  await tool.execute({ action: 'pipeline' }, {})
  await tool.execute({ action: 'audit', since: 3 }, {})
  assert.match(calls[0].command, /exit 1/)
  assert.doesNotMatch(calls[1].command, /exit 1/)
  assert.doesNotMatch(calls[2].command, /exit 1/)
  assert.match(calls[1].command, /rtk pipeline status$/)
  assert.match(calls[2].command, /rtk hook-audit --since 3$/)
})

test('recall metrics track calls, hits and unavailable counts in plugin stats', async () => {
  const { createMetrics, formatMetricsText, snapshotMetrics } = await import('../lib/metrics.js')
  const { registerRtkRecallTool } = await import('../lib/recall-tool.js')
  const metrics = createMetrics()
  let reply = { exitCode: 0, signal: null, timedOut: false, aborted: false, timeoutMs: 0, stdout: { text: 'ok\n', truncated: false }, stderr: { text: '', truncated: false } }
  const registered = []
  const ctx = { tools: { register(def) { registered.push(def); return () => {} } } }
  const services = {
    shell: { resolve: (r) => r, async execute() { return { async result() { return reply } } } },
    shellEnv: { collect: () => ({}) },
    metrics
  }
  registerRtkRecallTool(ctx, services)
  await registered[0].execute({ hash: 'abcd1234' }, {})
  reply = { exitCode: 127, signal: null, timedOut: false, aborted: false, timeoutMs: 0, stdout: { text: '', truncated: false }, stderr: { text: 'rtk: command not found', truncated: false } }
  await registered[0].execute({ hash: 'abcd1234' }, {})
  const snap = snapshotMetrics(metrics)
  assert.equal(snap.counters.recallCalls, 2)
  assert.equal(snap.counters.recallHits, 1)
  assert.equal(snap.counters.recallUnavailable, 1)
  assert.match(formatMetricsText(snap), /recall: 2 \(hits: 1, unavailable: 1\)/)
})
