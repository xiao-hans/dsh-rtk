import { KNOWN_SHELL_TOOLS } from './config.js'
import {
  runRtkRewrite,
  resolveSandboxPolicy,
  resolveWorkspaceRoot,
  withRtkDbEnv,
  withRtkDbEnvBash,
  RTK_DISABLED_PREFIX
} from './rewrite.js'
import { verifyRewrite } from './verify.js'
import { recordRewrite } from './post-execute.js'

/**
 * Transparent rewrite layer on the DSH `tools/pre-execute` waterfall — the
 * DSH equivalent of RTK's Claude Code PreToolUse hook.
 *
 * Contract (mirrors hooks/README.md of rtk-ai/rtk):
 * - Only fires for target shell tools: KNOWN_SHELL_TOOLS + config.shellTools,
 *   minus config.excludeTools and the plugin's own tools (they self-rewrite).
 * - The rewrite decision itself is fully delegated to `rtk rewrite`; the
 *   plugin never re-implements registry logic locally.
 * - Exit 0/3 (and 1 without output): use the rewritten command when it
 *   differs, else pass through. Exit 2 with a message: block the execution
 *   with that message. Everything else — including any error thrown here —
 *   passes the original command through. This layer never blocks by accident.
 * - DSH 0.2.1-rc.2 contract: parsed args live on `exec.arguments` with the
 *   argument object deep-frozen, while `exec` itself is only frozen in
 *   `notifyResult` after dispatch. The rewrite therefore swaps the
 *   `exec.arguments` reference (`{ ...frozen, command }`) - the tool body
 *   and every later pipeline stage read that same reference - and `next()`
 *   is always awaited so the waterfall continues. Session logs keep the
 *   original command (args are snapshotted before pre-execute).
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {{ shell?: object, shellEnv?: object, subprocess?: object, sandboxPolicy?: (() => object | undefined) | object }} services
 * @param {ReturnType<import('./config.js').normalizeConfig>} config
 * @param {Set<string>} ownTools names of tools registered by this plugin —
 *   always excluded from external rewriting.
 */
export function installPreExecuteRewrite(ctx, services, config, ownTools) {
  // `global: true` matters: profile-level bundles apply on a context outside
  // the per-agent dispatch scope, so cordis's dispatch filter would silently
  // drop a scope-bound listener (`hook.global` bypasses that filter; the
  // listener is still disposed with this plugin's fiber on unload).
  ctx.on('tools/pre-execute', async (exec, next) => {
    if (typeof next !== 'function') return next
    try {
      const name = exec?.name ?? ''
      if (!isTargetTool(name, config, ownTools)) return next()

      const input = exec?.arguments
      // A frozen exec (future contract drift) would turn the reference swap
      // into a silent TypeError under the never-block catch; skip instead.
      if (!input || typeof input !== 'object' || Object.isFrozen(exec)) return next()
      if (typeof input.command !== 'string') return next()
      // Script mode (ops_bash `script_path`) carries no inline command.
      if (typeof input.script_path === 'string' && input.script_path.trim().length > 0) return next()

      const trimmed = input.command.trim()
      if (trimmed.length === 0 || trimmed.length > config.maxCommandChars) return next()
      // Single-command escape hatch, handled before any rtk call.
      if (RTK_DISABLED_PREFIX.test(trimmed)) return next()
      // Already in RTK form: registry passes these through verbatim, so skip
      // the probe entirely.
      if (/^rtk\s/i.test(trimmed)) return next()

      const dshEnv = services.shellEnv?.collect?.(exec) ?? {}
      const policy = resolveSandboxPolicy(services.sandboxPolicy, exec)
      const outcome = await runRtkRewrite(services, trimmed, {
        timeoutMs: config.timeoutMs,
        dshEnv,
        ...(policy === undefined ? {} : { sandboxPolicy: policy }),
        ...(exec?.signal ? { signal: exec.signal } : {})
      })
      if (!outcome) return next()

      if (outcome.exitCode === 2) {
        if (outcome.message && outcome.message.trim().length > 0) {
          throw new Error(`[dsh-rtk] blocked by rtk pipeline rule: ${outcome.message.trim()}`)
        }
        // Deny without message: no rtk-native deny integration on the DSH
        // host, so let execution proceed under the host's own permissions.
        return next()
      }
      if (outcome.exitCode === 3 && config.askPolicy === 'block') return next()

      // Apply the rewrite only for outcomes the contract marks as rewritten:
      // 0 (allow) and 3 (ask), plus a null exit code from a runner that does
      // not report it. Exit 1 means "no rewrite" even if output leaked.
      const applicable =
        outcome.exitCode === 0 || outcome.exitCode === 3 || outcome.exitCode == null
      if (!applicable) return next()

      const rewritten = outcome.rewritten
      if (!rewritten || rewritten === trimmed) return next()

      // rtk is the source of truth for *whether* to rewrite; the guard only
      // checks that the proposal still runs the same command. A mapping that
      // drops an argument falls back to the caller's original text instead of
      // silently executing something else.
      if (config.semanticGuard !== false) {
        const verdict = verifyRewrite(trimmed, rewritten)
        if (!verdict.ok) {
          // Visible in the result as `[rtk] fell back:` once the output is
          // large enough; the command itself stays the caller's text.
          recordRewrite(exec, { from: trimmed, to: trimmed, fallback: true, reason: verdict.reason })
          return next()
        }
      }

      // The transparent layer serves both shells: a POSIX env prefix is a
      // syntax error in pwsh, so pick the dialect from the target tool.
      const finalCommand = !config.dbRedirect
        ? rewritten
        : name === 'pwsh'
          ? withRtkDbEnv(rewritten, {
              disabledWarning: true,
              workspaceRoot: resolveWorkspaceRoot(policy, exec),
              sandboxMode: policy?.mode,
              cmdCrossCheck: policy?.mode === 'workspace-write'
            })
          : withRtkDbEnvBash(rewritten)
      exec.arguments = { ...input, command: finalCommand }
      recordRewrite(exec, { from: trimmed, to: finalCommand })
      return next()
    } catch (err) {
      // Intentional deny (exit 2 with message) propagates as a tool error;
      // every accidental failure passes the original command through.
      if (err instanceof Error && err.message.startsWith('[dsh-rtk] blocked')) throw err
      return next()
    }
  }, { global: true })

}

/**
 * @param {string} name
 * @param {ReturnType<import('./config.js').normalizeConfig>} config
 * @param {Set<string>} ownTools
 */
export function isTargetTool(name, config, ownTools) {
  if (typeof name !== 'string' || name.length === 0) return false
  if (ownTools.has(name)) return false
  if (config.excludeTools.includes(name)) return false
  return KNOWN_SHELL_TOOLS.includes(name) || config.shellTools.includes(name)
}
