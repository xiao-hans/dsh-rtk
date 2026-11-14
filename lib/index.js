import { registerPwshTool } from './pwsh-tool.js'
import { registerRtkTool } from './rtk-tool.js'
import { installPreExecuteRewrite } from './hook.js'
import { normalizeConfig, AWARENESS_TEXT } from './config.js'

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
    subprocess: ctx.get?.('subprocess')
  }

  // Tools owned by this plugin. `rtk` self-prefixes its commands; the
  // transparent layer must never process them.
  const ownTools = new Set(['rtk'])

  ctx.systemPrompt.section({
    name: 'tool:rtk',
    order: 106,
    text: AWARENESS_TEXT
  })

  registerRtkTool(ctx, services)

  if (cfg.mode !== 'off') {
    installPreExecuteRewrite(ctx, services, cfg, ownTools)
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
