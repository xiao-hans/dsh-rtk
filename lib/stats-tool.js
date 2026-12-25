import { resolveCommandWorkdir, resolveSandboxPolicy, runShellForeground, withRtkDbEnvForShell } from './rewrite.js'
import { canonicalResult, renderForeground } from './pwsh-tool.js'
import { FOREGROUND_OUTPUT_SCHEMA } from './foreground-schema.js'
import { formatMetricsText, snapshotMetrics } from './metrics.js'
import { presentGenericResult, presentStatsCall } from './presentation.js'

export const STATS_ACTIONS = ['gain', 'discover', 'session', 'plugin', 'audit', 'pipeline']
export const STATS_FORMATS = ['text', 'json']
export const GAIN_PERIODS = ['daily', 'weekly', 'monthly', 'all']

const TEXT_ONLY_ACTIONS = new Set(['session', 'audit', 'pipeline'])

/**
 * Translate tool arguments into an `rtk` invocation, or `null` when the
 * report is `plugin` (served locally from this plugin instance's counters,
 * without spawning rtk or touching its history DB).
 *
 * Kept pure so the argv shape is unit-testable without spawning anything.
 * `session`, `audit` and `pipeline` are text-only upstream, hence the explicit
 * rejection of `--format json` for them (`gain`, `discover` and `plugin`
 * support both text and JSON).
 */
export function buildRtkStatsCommand(args = {}) {
  const action = args.action ?? 'gain'
  if (!STATS_ACTIONS.includes(action)) {
    throw new Error(`invalid action: expected one of ${STATS_ACTIONS.join(', ')}`)
  }
  const format = args.format ?? 'text'
  if (!STATS_FORMATS.includes(format)) {
    throw new Error(`invalid format: expected one of ${STATS_FORMATS.join(', ')}`)
  }
  if (TEXT_ONLY_ACTIONS.has(action) && format === 'json') {
    throw new Error(`${action} reports text only; omit format or pass "text"`)
  }
  if (args.period !== undefined && !GAIN_PERIODS.includes(args.period)) {
    throw new Error(`invalid period: expected one of ${GAIN_PERIODS.join(', ')}`)
  }
  if (args.failures !== undefined && typeof args.failures !== 'boolean') {
    throw new Error('invalid failures: expected a boolean')
  }
  if (args.quota !== undefined && typeof args.quota !== 'boolean') {
    throw new Error('invalid quota: expected a boolean')
  }
  if (args.detail !== undefined && typeof args.detail !== 'boolean') {
    throw new Error('invalid detail: expected a boolean')
  }
  if (args.limit !== undefined && (!Number.isInteger(args.limit) || args.limit <= 0)) {
    throw new Error(`invalid limit: expected a positive integer, got ${JSON.stringify(args.limit)}`)
  }
  if (args.since !== undefined && (!Number.isInteger(args.since) || args.since <= 0)) {
    throw new Error(`invalid since: expected a positive number of days, got ${JSON.stringify(args.since)}`)
  }
  if (action === 'plugin') return null
  if (action === 'audit') {
    const parts = ['rtk', 'hook-audit']
    if (args.since !== undefined) parts.push('--since', String(args.since))
    return parts.join(' ')
  }
  if (action === 'pipeline') {
    return `rtk pipeline ${args.detail === true ? 'show' : 'status'}`
  }

  const parts = ['rtk', action]
  if (action !== 'session') parts.push('--format', format)
  if (action === 'gain' && args.project === true) parts.push('--project')
  if (action === 'gain' && args.history === true) parts.push('--history')
  if (action === 'gain' && args.failures === true) parts.push('--failures')
  if (action === 'gain' && args.period !== undefined) parts.push(`--${args.period}`)
  if (action === 'gain' && args.quota === true) parts.push('--quota')
  if (action === 'discover' && args.project === false) parts.push('--all')
  if (action === 'discover' && args.limit !== undefined) parts.push('--limit', String(args.limit))
  if (action === 'discover' && args.since !== undefined) parts.push('--since', String(args.since))
  return parts.join(' ')
}

/**
 * Register the read-only `rtk_stats` tool.
 *
 * `gain`/`discover`/`session` print RTK's own reports (numbers match `rtk
 * gain` in a terminal); `plugin` reports only this plugin instance's in-memory
 * counters (probe/rewrite/fallback/timeout/unavailable/error counts and pipe
 * compression byte savings). No command text or output is stored, and the
 * tool never writes state: no `--reset`, no `--watch`.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {{ shell: object, shellEnv: object, subprocess?: object, sandboxPolicy?: (() => object | undefined) | object }} services
 * @param {object} [metrics] instance metrics ledger from lib/metrics.js
 */
export function registerRtkStatsTool(ctx, services, metrics) {
  const { shell, shellEnv, sandboxPolicy } = services
  ctx.tools.register({
    name: 'rtk_stats',
    description: 'Report RTK token savings, adoption and diagnostics: `gain` (totals, optional history/failures/period/quota), `discover` (commands RTK could have condensed), `session` (adoption across sessions), `plugin` (this plugin instance\'s rewrite/compression counters and timings), `audit` (`rtk hook-audit`), `pipeline` (`rtk pipeline status`/`show`). Read-only.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: STATS_ACTIONS,
          description: 'Report to run: gain, discover, session, plugin, audit, or pipeline. Defaults to gain.'
        },
        format: {
          type: 'string',
          enum: STATS_FORMATS,
          description: 'Output format. json is supported by gain, discover and plugin; session, audit and pipeline are text only.'
        },
        project: {
          type: 'boolean',
          description: 'gain: limit to the current project. discover: false scans all projects (--all) instead of the current one.'
        },
        history: {
          type: 'boolean',
          description: 'gain only: include the recent per-command history table.'
        },
        failures: {
          type: 'boolean',
          description: 'gain only: show parse failures that fell back to raw execution (--failures; upstream renders text).'
        },
        period: {
          type: 'string',
          enum: GAIN_PERIODS,
          description: 'gain only: time breakdown period (daily, weekly, monthly, or all).'
        },
        quota: {
          type: 'boolean',
          description: 'gain only: include monthly quota savings estimate (--quota).'
        },
        detail: {
          type: 'boolean',
          description: 'pipeline only: print resolved pipeline definition (`show`) instead of `status`.'
        },
        limit: {
          type: 'integer',
          description: 'discover only: maximum commands per section (upstream default 15).'
        },
        since: {
          type: 'integer',
          description: 'discover/audit: limit to entries from the last N days.'
        },
        timeoutMs: {
          type: 'number',
          description: 'Timeout in milliseconds. The executor applies its configured default and cap, and kills the command on expiry.'
        },
        workdir: {
          type: 'string',
          description: 'Working directory for the report. Defaults to the session workspace; a relative path is resolved against it.'
        }
      },
      required: ['action']
    },
    output: {
      schema: FOREGROUND_OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: renderForeground(value) }]
    },
    async execute(args, exec) {
      const action = args.action ?? 'gain'
      const command = buildRtkStatsCommand(args)
      if (command === null) {
        // Local in-memory report: never throws, needs no DB and no shell.
        const snapshot = snapshotMetrics(metrics)
        const format = args.format ?? 'text'
        const text = format === 'json' ? JSON.stringify(snapshot, null, 2) : formatMetricsText(snapshot)
        return canonicalResult({
          exitCode: 0,
          signal: null,
          timedOut: false,
          aborted: false,
          timeoutMs: 0,
          stdout: { text, truncated: false },
          stderr: { text: '', truncated: false }
        })
      }

      const workdir = resolveCommandWorkdir(args, exec, services.workingDirectory)
      const dshEnv = shellEnv?.collect(exec) ?? {}
      const policy = resolveSandboxPolicy(sandboxPolicy, exec)
      const strictDb = action === 'gain' || action === 'discover' || action === 'session'

      const result = await runShellForeground(shell, {
        // Strict for DB-backed reports so an unwritable DB prints a readable
        // message instead of rtk's raw SQLite error; non-strict for audit/pipeline.
        command: withRtkDbEnvForShell(shell, command, { strict: strictDb }),
        ...(workdir !== undefined ? { workdir } : {}),
        ...(args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {}),
        dshEnv,
        signal: exec?.signal,
        ...(policy === undefined ? {} : { sandboxPolicy: policy })
      })
      return canonicalResult(result)
    },
    presentCall: presentStatsCall,
    presentResult: presentGenericResult
  })
}
