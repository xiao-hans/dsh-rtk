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

/**
 * File-reading tools that post-execute skips by default, and only compresses
 * when `compressFileTools: true` is set explicitly.
 */
export const KNOWN_FILE_TOOLS = [
  'read',
  'Read',
  'read_file',
  'readFile',
  'edit',
  'apply_patch',
  'str_replace_editor',
  'ops_read',
  'ops_read_file',
  'ops_read_files',
  'ops_inspect_local_file',
  'ops_read_pdf',
  'ops_read_docx',
  'ops_read_table',
  'ops_diff',
  'ops_edit_file',
  'ops_replace',
  'ops_write_file',
  'ops_stat',
  'ops_result',
  'cat',
  'view_file'
]

/** Model-facing awareness text injected as a system-prompt section. */
export const AWARENESS_TEXT = [
  'RTK (Rust Token Killer) is active: shell tools transparently route supported commands',
  '(git, find/read/grep, cargo, pytest, npm/pnpm, ...) through `rtk` and return output that',
  'is already filtered and complete — do not re-run a command to "get the full output".',
  'If compressed output carries a `rtk recall <hash>` recovery hint and you genuinely need',
  'the hidden lines, use the `rtk_recall` tool when available (or run `rtk recall <hash>`);',
  'not every `rtk pipe` filter emits a recall hash. Escape hatches: `RTK_DISABLED=1 <cmd>`',
  'bypasses rewriting for one command; the dedicated `rtk` tool runs a command through RTK',
  'explicitly, where `rtk bypass <cmd>` also skips pipeline rules and `rtk_stats` with',
  'action "plugin" shows this plugin instance\'s own rewrite/compression counters.'
].join(' ')

function stringList(value) {
  if (!Array.isArray(value)) return []
  return value.filter((item) => typeof item === 'string' && item.trim().length > 0).map((item) => item.trim())
}

function positiveNumber(value, fallback) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return fallback
  return value
}

function nonNegativeNumber(value, fallback) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return fallback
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
 *   compress: boolean,
 *   compressTools: string[],
 *   compressExcludeTools: string[],
 *   compressFileTools: boolean,
 *   compressRewritten: boolean,
 *   compressMinSavingsPercent: number,
 *   compressMinSavingsBytes: number,
 *   compressThresholdBytes: number,
 *   compressMaxBytes: number,
 *   compressTimeoutMs: number,
 *   recallTool: boolean,
 *   hookAudit: boolean,
 *   slashCommands: boolean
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
    // Post-execute compression through `rtk pipe`: a second chance for output
    // the rewrite layer never saw. Off means markers only.
    compress: raw.compress !== false,
    compressTools: stringList(raw.compressTools).length > 0 ? stringList(raw.compressTools) : ['*'],
    compressExcludeTools: stringList(raw.compressExcludeTools),
    compressFileTools: raw.compressFileTools === true,
    // Re-compressing output that already went through `rtk ...` risks double
    // compression and eliding what rtk kept; off by default.
    compressRewritten: raw.compressRewritten === true,
    // Accepted pipe output must beat BOTH minimum savings floors. Both accept
    // 0 (set both to 0 to accept any strictly shorter, non-empty output).
    compressMinSavingsPercent: nonNegativeNumber(raw.compressMinSavingsPercent, 15),
    compressMinSavingsBytes: nonNegativeNumber(raw.compressMinSavingsBytes, 256),
    compressThresholdBytes: positiveNumber(raw.compressThresholdBytes, 2048),
    compressMaxBytes: positiveNumber(raw.compressMaxBytes, 2097152),
    compressTimeoutMs: positiveNumber(raw.compressTimeoutMs, 4000),
    // Read-only rtk_recall helper (enabled by default; set recallTool: false to
    // omit). Also degrades gracefully when the installed rtk binary has no
    // `recall` subcommand.
    recallTool: raw.recallTool !== false,
    // Opt-in upstream hook rewrite audit flag (RTK_HOOK_AUDIT=1 on rewrite probes).
    hookAudit: raw.hookAudit === true,
    // Register the optional `/rtk` human slash command when `dsh-commands` exists.
    slashCommands: raw.slashCommands !== false,
    // Controls the PowerShell RTK_DB_PATH prelude on rewritten commands of
    // the transparent pre-execute layer and the pwsh shadow (default false:
    // no prelude is injected, keeping commands/labels/presentCall clean).
    // When true, `pwsh` gets the PowerShell prelude and bash-like tools the
    // POSIX env prefix. The dedicated `rtk`/`rtk_stats`/`rtk_recall` tools
    // always redirect (CLM-safe cmdlet probe). `run_in_background` commands
    // always run verbatim with no prelude.
    dbRedirect: raw.dbRedirect === true
  }
}
