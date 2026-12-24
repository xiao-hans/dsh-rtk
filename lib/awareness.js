import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { AWARENESS_TEXT } from './config.js'

/**
 * Official RTK guidance loader.
 *
 * `rtk init` writes RTK.md (slim mode) for Claude Code and friends. That file
 * is the upstream, versioned description of what the condensed output means
 * and which escape hatches exist, so the awareness section injects it instead
 * of a hand-written paraphrase whenever it can be found. Claude-specific
 * wording is adapted to DSH below; everything else is passed through verbatim.
 */
const MAX_OFFICIAL_CHARS = 4000

function dshAddendum({ recallTool = true } = {}) {
  const parts = [
    'In DSH the rewrite happens inside `tools/pre-execute`: shell tools (`ops_bash`, `pwsh`, ...)',
    'are rewritten before they run, so treat their output as complete and do not re-run a command',
    'to "get the full output". The dedicated `rtk` tool runs a command through RTK explicitly;',
    '`rtk_stats` reports savings (`gain`, `discover`, `session`, and `plugin` for this plugin instance\'s own probe/rewrite/compression counters);',
    '`RTK_DISABLED=1 <cmd>` bypasses rewriting for one command.'
  ]
  if (recallTool) {
    parts.push(
      'When condensed output ends with a `[+N hidden: rtk recall <hash>]` recovery hint, call the `rtk_recall` tool',
      '(or `rtk recall <hash>`) to read the hidden lines without re-running the command — note that only lossy',
      'condensation paths emit recall hashes, so not every compressed output has a recall handle.'
    )
  }
  return parts.join(' ')
}

/** Wording that is true for Claude Code but not for this host. */
const ADAPTATIONS = [
  [/`rtk proxy <cmd>`/g, 'the `rtk` tool'],
  [/\brtk proxy\b/g, 'the `rtk` tool'],
  [/A hook rewrites each shell command/gi, 'The DSH pre-execute layer rewrites each shell command'],
  [/\bthe hook\b/gi, 'the DSH rewrite layer'],
  [/\bClaude Code\b/g, 'DSH']
]

/**
 * Candidate guidance files, most specific first: an explicit override, the
 * project file, then the global locations `rtk init` uses.
 */
export function guidanceFiles({ cwd = process.cwd(), home = homedir(), env = process.env, override } = {}) {
  const files = []
  if (typeof override === 'string' && override.trim().length > 0) files.push(override.trim())
  const fromEnv = typeof env?.RTK_GUIDANCE === 'string' ? env.RTK_GUIDANCE.trim() : ''
  if (fromEnv.length > 0) files.push(fromEnv)
  files.push(join(cwd, 'RTK.md'))
  files.push(join(home, '.claude', 'RTK.md'))
  files.push(join(home, '.config', 'rtk', 'RTK.md'))
  if (env?.XDG_CONFIG_HOME) files.push(join(env.XDG_CONFIG_HOME, 'rtk', 'RTK.md'))
  if (env?.APPDATA) files.push(join(env.APPDATA, 'rtk', 'RTK.md'))
  return [...new Set(files)]
}

/** First readable, non-empty candidate; `null` when none exists. */
export function readGuidance(files, { readFile = readFileSync, maxChars = MAX_OFFICIAL_CHARS } = {}) {
  for (const file of files) {
    try {
      const raw = readFile(file, 'utf8')
      if (typeof raw !== 'string') continue
      const text = raw.trim()
      if (text.length === 0) continue
      const capped = text.length > maxChars ? `${text.slice(0, maxChars).trimEnd()}\n[guidance truncated]` : text
      return { text: capped, source: file }
    } catch {
      // Missing or unreadable: keep looking, never fail the plugin.
    }
  }
  return null
}

/** Rewrite Claude-specific wording so the injected text stays true in DSH. */
export function adaptGuidance(text) {
  let out = text
  for (const [pattern, replacement] of ADAPTATIONS) out = out.replace(pattern, replacement)
  return out
}

/**
 * Build the system-prompt section text.
 *
 * `awareness: 'auto'` (default) injects the official RTK.md when one exists and
 * falls back to the built-in summary otherwise; `'builtin'` never touches the
 * disk; `'off'` registers no section at all. Disk errors are swallowed — the
 * plugin degrades to the built-in text, never to a broken prompt.
 */
export function buildAwarenessText({ config = {}, cwd, home, env, readFile, maxChars, pluginFacts } = {}) {
  const mode = config.awareness ?? 'auto'
  if (mode === 'off') return null
  const addendum = dshAddendum(pluginFacts ?? { recallTool: config.recallTool !== false })
  if (mode === 'builtin') return AWARENESS_TEXT

  const limit = typeof maxChars === 'number' ? maxChars : MAX_OFFICIAL_CHARS
  const files = guidanceFiles({ cwd, home, env, override: config.guidanceFile })
  const found = readGuidance(files, { ...(readFile ? { readFile } : {}), maxChars: limit })
  if (!found) return AWARENESS_TEXT

  const official = adaptGuidance(found.text)
  return `${official}\n\n${addendum}`
}
