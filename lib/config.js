/**
 * Plugin configuration and shell-tool targeting rules.
 *
 * All normalization is defensive: any malformed value falls back to the
 * documented default instead of throwing — the plugin must degrade to a
 * no-op, never break the host.
 */

/**
 * Tool names the transparent rewrite layer targets by default. dsh-ops
 * profiles expose `ops_bash`; agent presets expose `pwsh`. Extend at runtime
 * via the `shellTools` config list.
 */
export const KNOWN_SHELL_TOOLS = [
  'ops_bash',
  'pwsh',
  'bash',
  'sh',
  'zsh',
  'shell',
  'terminal',
  'run_command',
  'execute_command'
]

/** Model-facing awareness text injected as a system-prompt section. */
export const AWARENESS_TEXT = [
  'RTK (Rust Token Killer) is active: shell tools transparently route supported commands',
  '(git, find/read/grep, cargo, pytest, npm/pnpm, ...) through `rtk` and return output that',
  'is already filtered and complete — do not re-run a command to "get the full output".',
  'Escape hatches: `RTK_DISABLED=1 <cmd>` bypasses rewriting for one command; the dedicated',
  '`rtk` tool runs a command through RTK explicitly, where `rtk bypass <cmd>` also skips',
  'pipeline rules and command "gain" shows token-savings statistics.'
].join(' ')

function stringList(value) {
  if (!Array.isArray(value)) return []
  return value.filter((item) => typeof item === 'string' && item.trim().length > 0).map((item) => item.trim())
}

function positiveNumber(value, fallback) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return fallback
  return value
}

/**
 * @param {object} [config] raw plugin config from cordis.patch.yml / bundle config
 * @returns {{
 *   mode: 'auto' | 'rewrite' | 'off',
 *   shellTools: string[],
 *   excludeTools: string[],
 *   timeoutMs: number,
 *   maxCommandChars: number,
 *   askPolicy: 'allow' | 'block',
 *   dbRedirect: boolean
 * }}
 */
export function normalizeConfig(config = {}) {
  const raw = config ?? {}
  return {
    mode: raw.mode === 'rewrite' || raw.mode === 'off' ? raw.mode : 'auto',
    shellTools: stringList(raw.shellTools),
    excludeTools: stringList(raw.excludeTools),
    timeoutMs: positiveNumber(raw.timeoutMs, 4000),
    maxCommandChars: positiveNumber(raw.maxCommandChars, 16384),
    askPolicy: raw.askPolicy === 'block' ? 'block' : 'allow',
    // Off by default: the bash env-prefix syntax is invalid in PowerShell, and
    // the transparent layer serves both shells. Our own pwsh/rtk tools keep
    // their pwsh-style redirect unconditionally.
    dbRedirect: raw.dbRedirect === true
  }
}
