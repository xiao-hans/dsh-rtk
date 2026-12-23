import { isAbsolute, resolve } from 'node:path'
import { resolveSandboxPolicy, resolveWorkspaceRoot, runShellForeground, withRtkDbEnv } from './rewrite.js'
import { canonicalResult, renderForeground } from './pwsh-tool.js'
import { FOREGROUND_OUTPUT_SCHEMA } from './foreground-schema.js'

export const STATS_ACTIONS = ['gain', 'discover', 'session']
export const STATS_FORMATS = ['text', 'json']

function resolveWorkdir(modelWorkdir, exec) {
  const headerCwd = exec.agent?.session.header.cwd
  if (modelWorkdir === undefined) return headerCwd
  if (headerCwd !== undefined && !isAbsolute(modelWorkdir)) return resolve(headerCwd, modelWorkdir)
  return modelWorkdir
}

/**
 * Translate tool arguments into an `rtk` invocation.
 *
 * Kept pure so the argv shape is unit-testable without spawning anything.
 * `session` is the only report with a text-only renderer upstream, hence the
 * explicit rejection of `--format json` instead of a silently ignored flag.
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
 * Everything it prints comes from RTK's own reports (`gain`, `discover`,
 * `session`), so the numbers match what `rtk gain` shows in a terminal. The
 * tool never writes state: no `--reset`, no `--watch`.
 */
export function registerRtkStatsTool(ctx, services) {
  const { shell, shellEnv, sandboxPolicy, statsRedirect = false } = services
  ctx.tools.register({
    name: 'rtk_stats',
    description: 'Report RTK token savings and adoption: `gain` (totals, optional history), `discover` (commands RTK could have condensed), `session` (adoption across sessions). Read-only.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: STATS_ACTIONS,
          description: 'Report to run: gain (savings), discover (missed savings), session (adoption). Defaults to gain.'
        },
        format: {
          type: 'string',
          enum: STATS_FORMATS,
          description: 'Output format. json is machine-readable and supported by gain and discover; session is text only.'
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
      const workdir = resolveWorkdir(args.workdir, exec)
      const dshEnv = shellEnv?.collect(exec) ?? {}
      const policy = resolveSandboxPolicy(sandboxPolicy, exec)
      const workspaceRoot = resolveWorkspaceRoot(policy, exec)
      const redirectOptions = {
        workspaceRoot,
        sandboxMode: policy?.mode,
        cmdCrossCheck: policy?.mode === 'workspace-write',
        strict: true
      }

      const result = await runShellForeground(shell, {
        // By default `rtk_stats` reads the real global ledger (inheriting any
        // RTK_DB_PATH from the host), so its numbers match manual `rtk gain`.
        // Opting into `statsRedirect` or `dbRedirect` uses the strict probe.
        command: statsRedirect ? withRtkDbEnv(command, redirectOptions) : command,
        ...(workdir !== undefined ? { workdir } : {}),
        ...(args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {}),
        dshEnv,
        signal: exec.signal,
        ...(policy === undefined ? {} : { sandboxPolicy: policy })
      })
      return canonicalResult(result)
    }
  })
}
