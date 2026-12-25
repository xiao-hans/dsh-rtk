import { createHash } from 'node:crypto'
import { KNOWN_SHELL_TOOLS } from './config.js'
import {
  RTK_DISABLED_PREFIX,
  decideCommandRewrite,
  resolveCommandWorkdir,
  resolveSandboxPolicy,
  resolveSessionBaseCwd,
  withRtkDbEnv,
  withRtkDbEnvBash
} from './rewrite.js'
import { bumpMetric } from './metrics.js'
import { recordRewrite } from './post-execute.js'

const PRE_DECISIONS = new WeakMap()
const BYPASS_TRACK_MAX = 32
const BYPASS_TRACK_TTL_MS = 5 * 60 * 1000
const RTK_DISABLED_COMMAND_RE = /^RTK_DISABLED\s*=\s*\S+\s+([\s\S]+)$/

function digestRewriteKey(workdir, command) {
  return createHash('sha256').update(`${workdir ?? ''}\0${command}`).digest('hex')
}

/**
 * Decision already made by the pre-execute layer for this exact `exec` call.
 * The shadowed `pwsh` tool consults this in `execute` so a single tool call
 * never spawns two `rtk rewrite` probes (pre-execute + shadow execute).
 */
export function preDecisionOf(exec) {
  if (!exec || typeof exec !== 'object') return undefined
  return PRE_DECISIONS.get(exec)
}

const DENY_MESSAGE_PREFIX = '[dsh-rtk] blocked'

/**
 * Transparent rewrite layer on the DSH `tools/pre-execute` waterfall — the
 * DSH equivalent of RTK's Claude Code PreToolUse hook.
 *
 * Contract (mirrors hooks/README.md of rtk-ai/rtk):
 * - Only fires for target shell tools: KNOWN_SHELL_TOOLS + config.shellTools,
 *   minus config.excludeTools and the plugin's own tools (they self-rewrite).
 * - The rewrite decision itself is fully delegated to `rtk rewrite` (via
 *   `decideCommandRewrite`, which is also shared with the pwsh shadow); the
 *   plugin never re-implements registry logic locally and never caches
 *   decisions across calls (project rules and on-disk settings change).
 * - `workdir` is resolved from `args.workdir` / `args.cwd` against the session
 *   cwd (`workingDirectory.ensure`/`get`, then `exec.agent.session.header.cwd`)
 *   and passed to every probe so project-local allow/deny rules match the
 *   directory the command actually executes in.
 * - Exit 0/3: use the rewritten command when it differs. Exit 2 with stderr
 *   message: block execution with that message. Exit 1 (no rewrite), exit 2
 *   without a message (defer to host permission system), `null` exitCode
 *   (process killed by signal), timeouts, external cancellation and any
 *   unexpected error here: pass the original command through (`next()`).
 * - `next()` is called at most once, always outside the probe's try/catch, so
 *   a downstream listener's synchronous throw or rejection is never caught by
 *   the never-block handler and never triggers a second `next()` call.
 * - DSH contract: parsed args live on `exec.arguments` with the argument
 *   object deep-frozen, while `exec` itself is only frozen in `notifyResult`
 *   after dispatch. The rewrite therefore swaps the `exec.arguments`
 *   reference (`{ ...frozen, command }`) - the tool body and every later
 *   pipeline stage read that same reference. Session logs keep the original
 *   command (args are snapshotted before pre-execute).
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {{ shell?: object, shellEnv?: object, subprocess?: object, getSubprocess?: () => object, workingDirectory?: object | (() => object), sandboxPolicy?: (() => object | undefined) | object, metrics?: object }} services
 * @param {ReturnType<import('./config.js').normalizeConfig> | (() => ReturnType<import('./config.js').normalizeConfig>)} configOrGetter
 * @param {Set<string>} ownTools names of tools registered by this plugin —
 *   always excluded from external rewriting.
 */
export function installPreExecuteRewrite(ctx, services, configOrGetter, ownTools) {
  const readConfig = typeof configOrGetter === 'function' ? configOrGetter : () => configOrGetter
  // Privacy-safe re-run tax tracker: maps sha256(workdir + '\0' + command) -> timestamp.
  // Never stores raw command strings; bounded to BYPASS_TRACK_MAX entries and BYPASS_TRACK_TTL_MS.
  const recentRewrites = new Map()
  const pruneRecent = (now) => {
    for (const [key, ts] of recentRewrites) {
      if (now - ts > BYPASS_TRACK_TTL_MS) recentRewrites.delete(key)
    }
    while (recentRewrites.size > BYPASS_TRACK_MAX) {
      const oldest = recentRewrites.keys().next().value
      if (oldest === undefined) break
      recentRewrites.delete(oldest)
    }
  }
  const trackRewrite = (workdir, command) => {
    const now = Date.now()
    const key = digestRewriteKey(workdir, command)
    recentRewrites.delete(key)
    recentRewrites.set(key, now)
    pruneRecent(now)
  }
  const recordBypassIfMatched = (workdir, rawCommand) => {
    if (recentRewrites.size === 0) return
    const trimmed = rawCommand.trim()
    if (!RTK_DISABLED_PREFIX.test(trimmed)) return
    const match = RTK_DISABLED_COMMAND_RE.exec(trimmed)
    if (!match) return
    const key = digestRewriteKey(workdir, match[1].trim())
    const ts = recentRewrites.get(key)
    if (ts === undefined) return
    recentRewrites.delete(key)
    if (Date.now() - ts <= BYPASS_TRACK_TTL_MS && services.metrics) {
      bumpMetric(services.metrics, 'bypassAfterRewrite')
    }
  }

  // `global: true` matters: profile-level bundles apply on a context outside
  // the per-agent dispatch scope, so cordis's dispatch filter would silently
  // drop a scope-bound listener (`hook.global` bypasses that filter; the
  // listener is still disposed with this plugin's fiber on unload).
  ctx.on('tools/pre-execute', async (exec, next) => {
    if (typeof next !== 'function') return next
    const config = readConfig()
    if (config.mode === 'off') return next()
    let denyMessage
    try {
      const name = exec?.name ?? ''
      const input = exec?.arguments
      // Probe only when we can safely swap `exec.arguments` (deep-frozen input,
      // unfrozen exec) and an inline command is present (`script_path` has none).
      // Background commands must run verbatim so dev servers/watchers keep raw
      // streams and clean job labels (matching pwsh-tool.js).
      if (
        !isTargetTool(name, config, ownTools) ||
        !input ||
        typeof input !== 'object' ||
        Object.isFrozen(exec) ||
        typeof input.command !== 'string' ||
        (typeof input.script_path === 'string' && input.script_path.trim().length > 0)
      ) {
        // Nothing to probe — fall through to next() outside try/catch.
      } else if (input.run_in_background === true) {
        if (services.metrics) bumpMetric(services.metrics, 'backgroundSkipped')
      } else {
        const dshEnv = services.shellEnv?.collect?.(exec) ?? {}
        const policy = resolveSandboxPolicy(services.sandboxPolicy, exec)
        // Probe in the exact directory stock execution will use (workingDirectory
        // dynamic session cwd, falling back to header.cwd when ensure is absent).
        const baseCwd = await resolveSessionBaseCwd(exec, services.workingDirectory, exec?.signal)
        const hasArgDir =
          (typeof input.workdir === 'string' && input.workdir.trim() !== '') ||
          (typeof input.cwd === 'string' && input.cwd.trim() !== '')
        const effectiveWorkdir = hasArgDir
          ? resolveCommandWorkdir(input, exec, () => ({ get: () => baseCwd }))
          : baseCwd
        recordBypassIfMatched(effectiveWorkdir, input.command)
        const decision = await decideCommandRewrite(services, input.command, {
          workdir: effectiveWorkdir,
          timeoutMs: config.timeoutMs,
          maxCommandChars: config.maxCommandChars,
          askPolicy: config.askPolicy,
          semanticGuard: config.semanticGuard,
          hookAudit: config.hookAudit,
          dshEnv,
          metrics: services.metrics,
          ...(policy === undefined ? {} : { sandboxPolicy: policy }),
          ...(exec?.signal ? { signal: exec.signal } : {})
        })

        if (decision.action === 'deny') {
          denyMessage = decision.message
        } else {
          PRE_DECISIONS.set(exec, { inputCommand: input.command, decision })
          if (decision.action === 'fallback' && decision.info) {
            recordRewrite(exec, { ...decision.info, workdir: effectiveWorkdir })
          } else if (decision.action === 'rewrite') {
            // The transparent layer serves both shells: a POSIX env prefix is a
            // syntax error in pwsh, so pick the dialect from the target tool.
            const finalCommand = !config.dbRedirect
              ? decision.command
              : name === 'pwsh'
                ? withRtkDbEnv(decision.command)
                : withRtkDbEnvBash(decision.command)
            exec.arguments = { ...input, command: finalCommand }
            trackRewrite(effectiveWorkdir, decision.info.from)
            recordRewrite(exec, {
              from: decision.info.from,
              to: decision.command,
              executedCommand: finalCommand,
              workdir: effectiveWorkdir,
              rewritten: true
            })
          }
        }
      }
    } catch {
      // Accidental probe/rewrite failure passes the original command through.
      // `next()` is intentionally NOT called here (it is outside try below).
    }

    if (denyMessage !== undefined) {
      // Intentional exit-2 deny: throw outside try/catch so downstream `next`
      // is never invoked and the error reaches the pipeline unchanged.
      throw new Error(`${DENY_MESSAGE_PREFIX} by rtk pipeline rule: ${denyMessage}`)
    }
    return next()
  }, { global: true })
}

/**
 * @param {string} name
 * @param {ReturnType<import('./config.js').normalizeConfig>} config
 * @param {Set<string>} ownTools
 */
export function isTargetTool(name, config, ownTools) {
  if (typeof name !== 'string' || name.length === 0) return false
  if (ownTools && ownTools.has(name)) return false
  if (config.excludeTools.includes(name)) return false
  return KNOWN_SHELL_TOOLS.includes(name) || config.shellTools.includes(name)
}
