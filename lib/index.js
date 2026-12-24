import { installPwshShadowLifecycle } from './pwsh-tool.js'
import { registerRtkTool } from './rtk-tool.js'
import { installPreExecuteRewrite } from './hook.js'
import { installPostExecuteLayer } from './post-execute.js'
import { registerRtkStatsTool } from './stats-tool.js'
import { registerRtkRecallTool } from './recall-tool.js'
import { buildAwarenessText } from './awareness.js'
import { normalizeConfig } from './config.js'
import { createMetrics } from './metrics.js'

export const name = 'dsh-rtk'

// `subprocess` is deliberately optional (read via `ctx.get('subprocess')` or
// `getSubprocess`): Cordis `inject` entries are hard requirements, so listing
// `subprocess` there would stall plugin load on hosts without it and defeat
// the shell-seam fallback. Cordis `ctx.get` reads services without `inject`.
export const inject = ['tools', 'shell', 'systemPrompt', 'shellEnv']

export { normalizeConfig, KNOWN_SHELL_TOOLS, KNOWN_FILE_TOOLS, AWARENESS_TEXT } from './config.js'

/**
 * DSH RTK adapter, dual-mode:
 *
 * - Profiles WITH shell tools (dsh-ops `ops_bash`, preset `pwsh`, ...): the
 *   `tools/pre-execute` waterfall transparently routes their commands through
 *   `rtk rewrite`. Tool definitions stay untouched — no re-registration of
 *   `ops_*` tools; stock `pwsh` (when present and not in `excludeTools`) is
 *   wrapped in its agent scope to delegate to native execution with RTK.
 * - Profiles WITHOUT ops: the awareness section, the dedicated `rtk` tool and
 *   — only when `mode` is not `'off'`, `'pwsh'` is not excluded, and a stock
 *   `pwsh` tool actually exists in the agent scope — the RTK-aware pwsh shadow.
 *   The plugin never injects a pwsh tool into pwsh-less profiles, and `mode: 'off'`
 *   or `excludeTools: ['pwsh']` never shadows pwsh.
 *
 * Rewrite decisions are never cached across calls: `rtk rewrite` reads
 * project-local permission rules relative to the command's working directory
 * (resolved against the session's dynamic working directory) and those rules
 * can change on disk.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {object} [config]
 */
export function apply(ctx, config) {
  const cfg = normalizeConfig(config)
  const metrics = createMetrics()

  // Resolve the required services ONCE, here in the apply fiber where `inject`
  // holds. Optional services (`subprocess`, `sandboxPolicy`, `workingDirectory`)
  // are read through `ctx.get` without `inject`, lazily so late registration
  // works and hosts without them never stall apply.
  const services = {
    shell: ctx.shell,
    shellEnv: ctx.shellEnv,
    subprocess: ctx.get?.('subprocess'),
    getSubprocess: () => ctx.get?.('subprocess'),
    workingDirectory: () => ctx.get?.('workingDirectory'),
    sandboxPolicy: () => ctx.get?.('sandboxPolicy'),
    metrics
  }

  // Tools owned by this plugin. `rtk` self-prefixes its commands; the
  // transparent layer must never process any plugin-owned tool.
  const ownTools = new Set(['rtk', 'rtk_stats'])
  if (cfg.recallTool) ownTools.add('rtk_recall')

  // Injects the official RTK.md guidance when present (see lib/awareness.js),
  // so the model reads the same explanation the upstream hook installs.
  const awarenessText = buildAwarenessText({
    config: cfg,
    maxChars: cfg.awarenessMaxChars,
    pluginFacts: { recallTool: cfg.recallTool }
  })
  if (awarenessText) {
    ctx.systemPrompt.section({
      name: 'tool:rtk',
      order: 106,
      text: awarenessText
    })
  }

  registerRtkTool(ctx, services)
  registerRtkStatsTool(ctx, services, metrics)
  if (cfg.recallTool) registerRtkRecallTool(ctx, services)

  if (cfg.mode !== 'off') {
    installPreExecuteRewrite(ctx, services, cfg, ownTools)
    // Markers always run when rewriting is on; only `auto` runs second-pass
    // compression (`rewrite` is rewrite-only, `off` disables the whole layer).
    installPostExecuteLayer(ctx, services, cfg.mode === 'rewrite' ? { ...cfg, compress: false } : cfg)

    if (!cfg.excludeTools.includes('pwsh')) {
      // Shadow only a stock `pwsh` that exists in the agent's scope chain, and
      // keep tracking later stock re-registrations (jobs mount in DSH 0.3.0
      // replaces pwsh with its background-capable definition, preset recompose
      // swaps definitions, and pwsh-less profiles must never get one injected).
      // The lifecycle registers a single per-agent wrapper whose schema/UI
      // getters and execute delegate to the current stock definition.
      installPwshShadowLifecycle(ctx, services, cfg)
    }
  }
}
