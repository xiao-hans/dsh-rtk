import { resolveCommandWorkdir, resolveSandboxPolicy, runShellForeground, withRtkDbEnv } from './rewrite.js'
import { canonicalResult, renderForeground } from './pwsh-tool.js'
import { FOREGROUND_OUTPUT_SCHEMA } from './foreground-schema.js'
import { formatMetricsText, snapshotMetrics } from './metrics.js'

export const STATS_ACTIONS = ['gain', 'discover', 'session', 'plugin']
export const STATS_FORMATS = ['text', 'json']

/**
 * Translate tool arguments into an `rtk` invocation, or `null` when the
 * report is `plugin` (served locally from this plugin instance's counters,
 * without spawning rtk or touching its history DB).
 *
 * Kept pure so the argv shape is unit-testable without spawning anything.
 * `session` is the only upstream report with a text-only renderer, hence the
 * explicit rejection of `--format json` for it (unlike `plugin`, which renders
 * both text and JSON).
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
  if (action === 'session' && format === 'json') {
    throw new Error('session reports text only; omit format or pass "text"')
  }
  if (args.limit !== undefined && (!Number.isInteger(args.limit) || args.limit <= 0)) {
    throw new Error(`invalid limit: expected a positive integer, got ${JSON.stringify(args.limit)}`)
  }
  if (args.since !== undefined && (!Number.isInteger(args.since) || args.since <= 0)) {
    throw new Error(`invalid since: expected a positive number of days, got ${JSON.stringify(args.since)}`)
  }
  if (action === 'plugin') return null

  const parts = ['rtk', action]
  if (action !== 'session') parts.push('--format', format)
  if (action === 'gain' && args.project === true) parts.push('--project')
  if (action === 'gain' && args.history === true) parts.push('--history')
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
    description: 'Report RTK token savings and adoption: `gain` (totals, optional history), `discover` (commands RTK could have condensed), `session` (adoption across sessions), `plugin` (this plugin instance\'s rewrite/compression counters and timings). Read-only.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: STATS_ACTIONS,
          description: 'Report to run: gain (savings), discover (missed savings), session (adoption), plugin (this plugin instance counters). Defaults to gain.'
        },
        format: {
          type: 'string',
          enum: STATS_FORMATS,
          description: 'Output format. json is machine-readable and supported by gain, discover and plugin; session is text only.'
        },
        project: {
          type: 'boolean',
          description: 'gain: limit to the current project. discover: false scans all projects (--all) instead of the current one.'
        },
        history: {
          type: 'boolean',
          description: 'gain only: include the recent per-command history table.'
        },
        limit: {
          type: 'integer',
          description: 'discover only: maximum commands per section (upstream default 15).'
        },
        since: {
          type: 'integer',
          description: 'discover only: limit to sessions from the last N days (upstream default 30).'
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

      const result = await runShellForeground(shell, {
        // Strict: without a writable DB the report is unavailable, so print a
        // readable message instead of rtk's raw SQLite error.
        command: withRtkDbEnv(command, { strict: true }),
        ...(workdir !== undefined ? { workdir } : {}),
        ...(args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {}),
        dshEnv,
        signal: exec?.signal,
        ...(policy === undefined ? {} : { sandboxPolicy: policy })
      })
      return canonicalResult(result)
    }
  })
}
