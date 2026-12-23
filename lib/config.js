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
 *   dbRedirect: boolean,
 *   awareness: 'auto' | 'builtin' | 'off',
 *   guidanceFile: string,
 *   awarenessMaxChars: number,
 *   semanticGuard: boolean,
 *   annotateRewrites: boolean,
 *   annotateMinBytes: number,
 *   statsRedirect: boolean,
 *   dedicatedRedirect: boolean,
 *   compress: boolean,
 *   compressTools: string[],
 *   compressExcludeTools: string[],
 *   compressFileTools: boolean,
 *   compressThresholdBytes: number,
 *   compressMaxBytes: number,
 *   compressTimeoutMs: number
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
    // 'auto' injects the official RTK.md written by `rtk init` when one is
    // readable, and degrades to the built-in summary otherwise. 'builtin'
    // never touches the disk; 'off' registers no awareness section at all.
    awareness: raw.awareness === 'off' ? 'off' : raw.awareness === 'builtin' ? 'builtin' : 'auto',
    guidanceFile: typeof raw.guidanceFile === 'string' && raw.guidanceFile.trim().length > 0 ? raw.guidanceFile.trim() : '',
    awarenessMaxChars: positiveNumber(raw.awarenessMaxChars, 4000),
    // On by default: reject a proposal that no longer runs the caller's
    // command (rtk drops leading words on a few mappings, and a wrong rewrite
    // would execute silently). Disable only to reproduce upstream behavior.
    semanticGuard: raw.semanticGuard !== false,
    // Post-execute markers: a large enough result that was transparently
    // rewritten carries one `[rtk] ran:` line so the model knows the output is
    // already filtered. `annotateMinBytes` keeps tiny results unadorned.
    annotateRewrites: raw.annotateRewrites !== false,
    annotateMinBytes: positiveNumber(raw.annotateMinBytes, 500),
    // Post-execute compression through `rtk hook claude`: a second chance for
    // output the rewrite layer never saw. Off means markers only.
    compress: raw.compress !== false,
    compressTools: stringList(raw.compressTools).length > 0 ? stringList(raw.compressTools) : ['*'],
    compressExcludeTools: stringList(raw.compressExcludeTools),
    compressFileTools: raw.compressFileTools === true,
    compressThresholdBytes: positiveNumber(raw.compressThresholdBytes, 2048),
    compressMaxBytes: positiveNumber(raw.compressMaxBytes, 2097152),
    compressTimeoutMs: positiveNumber(raw.compressTimeoutMs, 4000),
    // Controls ONLY the transparent pre-execute layer (default off because it
    // rewrites arbitrary agent commands). That layer picks the dialect from
    // the target tool: `pwsh` gets the PowerShell prelude, bash-like tools the
    // POSIX env prefix. The dedicated `rtk`/`rtk_stats` tools and the pwsh
    // shadow always redirect, using the CLM-safe cmdlet probe.
    dbRedirect: raw.dbRedirect === true,
    // `rtk_stats` defaults to the real global ledger so its numbers match a
    // manual `rtk gain`. Opt in to a redirected DB with `statsRedirect: true`
    // (or `dbRedirect: true` for backwards compatibility).
    statsRedirect: raw.statsRedirect === true || raw.dbRedirect === true,
    // Dedicated `rtk` and shadowed `pwsh` keep the historical redirect-on
    // behavior; `dbRedirect: false` leaves it unchanged, `dbRedirect: true`
    // opts into isolation.
    dedicatedRedirect: raw.dbRedirect !== false
  }
}
