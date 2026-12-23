import { registerPwshTool } from './pwsh-tool.js'
import { registerRtkTool } from './rtk-tool.js'
import { installPreExecuteRewrite } from './hook.js'
import { installPostExecuteLayer } from './post-execute.js'
import { registerRtkStatsTool } from './stats-tool.js'
import { buildAwarenessText } from './awareness.js'
import { normalizeConfig } from './config.js'
import { clearRewriteCache } from './rewrite.js'

export const name = 'dsh-rtk'

export const inject = ['tools', 'shell', 'systemPrompt', 'shellEnv', 'subprocess']

/**
 * DSH RTK adapter, dual-mode:
 *
 * - Profiles WITH shell tools (dsh-ops `ops_bash`, preset `pwsh`, ...): the
 *   `tools/pre-execute` waterfall transparently routes their commands through
 *   `rtk rewrite`. Tool definitions stay untouched — no re-registration, no
 *   shadowing of `ops_*` tools.
 * - Profiles WITHOUT ops: the awareness section, the dedicated `rtk` tool and
 *   — only when a stock `pwsh` tool actually exists — the RTK-aware pwsh
 *   shadow. The plugin never injects a pwsh tool into pwsh-less profiles.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {object} [config]
 */
export function apply(ctx, config) {
  const cfg = normalizeConfig(config)

  // Resolve the runtime services ONCE, here in the apply fiber where `inject`
  // holds. The tool execute closures use these captured instances directly, so
  // per-agent re-registration never has to resolve services from the agent ctx.
  const services = {
    shell: ctx.shell,
    shellEnv: ctx.shellEnv,
    subprocess: ctx.get?.('subprocess'),
    // Lazy: the sandbox policy service may register after this fiber applies,
    // and hosts without it must still load the plugin. Never add this name to
    // `inject` — a missing optional service would stall apply forever.
    sandboxPolicy: () => ctx.get?.('sandboxPolicy'),
    statsRedirect: cfg.statsRedirect,
    dedicatedRedirect: cfg.dedicatedRedirect
  }

  // The rewrite cache is module-global; drop it with this plugin's fiber so a
  // second load (or a retract+re-apply) never serves a stale decision.
  ctx.effect?.(() => () => clearRewriteCache())

  // Tools owned by this plugin. `rtk` self-prefixes its commands; the
  // transparent layer must never process them.
  const ownTools = new Set(['rtk', 'rtk_stats'])

  // Injects the official RTK.md guidance when present (see lib/awareness.js),
  // so the model reads the same explanation the upstream hook installs.
  const awarenessText = buildAwarenessText({ config: cfg, maxChars: cfg.awarenessMaxChars })
  if (awarenessText) {
    ctx.systemPrompt.section({
      name: 'tool:rtk',
      order: 106,
      text: awarenessText
    })
  }

  registerRtkTool(ctx, services)
  registerRtkStatsTool(ctx, services)

  if (cfg.mode !== 'off') {
    installPreExecuteRewrite(ctx, services, cfg, ownTools)
    // Markers and `rtk hook claude` compression ride on the same switch.
    installPostExecuteLayer(ctx, services, cfg)
  }

  ctx.on('agent/created', ({ agent }) => {
    const agentCtx = agent?.ctx
    if (!agentCtx?.tools) return

    // Only shadow a stock `pwsh` that really exists in this agent's scope
    // chain. In pwsh-less profiles this is a no-op, so the tool surface
    // stays exactly as the preset built it.
    let hasStockPwsh = false
    try {
      hasStockPwsh = Boolean(agentCtx.tools.get?.('pwsh'))
    } catch {
      hasStockPwsh = false
    }
    if (!hasStockPwsh) return

    registerPwshTool(agentCtx, services)
  })
}
