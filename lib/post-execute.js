import { KNOWN_FILE_TOOLS } from './config.js'
import { resolveCommandWorkdir, resolveSubprocess } from './rewrite.js'
import { bumpMetric, recordDuration } from './metrics.js'

/**
 * Post-execute layer: rewrite visibility markers and `rtk pipe` output compression.
 *
 * Invariants (each one prevents a measured failure mode):
 * - `next()` is awaited first; returning early would skip every listener after
 *   this one in the waterfall.
 * - All size thresholds, caps, savings percentages and byte counters use UTF-8
 *   byte length (`Buffer.byteLength(text, 'utf8')`), never JS UTF-16 length.
 * - Only the content carried by the downstream decision is transformed; the
 *   decision object keeps every other own field intact (`{ ...base, content }`).
 * - A downstream `value` replacement wins; content must never overwrite it.
 * - Non-text blocks are preserved verbatim — an image result must not be
 *   replaced by a lone annotation line.
 * - Nothing here throws: an exception would turn a successful call into an
 *   error result.
 */

const REWRITES = new WeakMap()

/**
 * Record what the pre-execute layer (or pwsh shadow) decided for this call.
 * A WeakMap keeps the note off the (eventually frozen) exec and releases it
 * with the call.
 *
 * @param {object} exec
 * @param {{ from: string, to: string, fallback?: boolean, reason?: string, workdir?: string, rewritten?: boolean }} info
 */
export function recordRewrite(exec, info) {
  if (!exec || typeof exec !== 'object') return
  if (!info || typeof info !== 'object') return
  REWRITES.set(exec, info)
}

/** @param {object} exec */
export function rewriteOf(exec) {
  if (!exec || typeof exec !== 'object') return undefined
  return REWRITES.get(exec)
}

const ALREADY_MARKED = /^\[rtk\] (?:ran|fell back):/m

/** Command families whose output is dense enough to justify a lower bar. */
const FAST_FAMILIES = new Set([
  'git', 'cargo', 'docker', 'pytest', 'npm', 'pnpm', 'yarn', 'make', 'go', 'mvn', 'gradle'
])

const SOURCE_EXTENSIONS = new Set([
  '.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.py', '.rs', '.go', '.java', '.c', '.h',
  '.cpp', '.hpp', '.cs', '.rb', '.php', '.swift', '.kt', '.kts', '.vue', '.svelte', '.css',
  '.scss', '.less', '.html', '.htm', '.toml', '.yaml', '.yml', '.sh', '.bash', '.zsh',
  '.ps1', '.psm1', '.sql', '.lua', '.ex', '.exs', '.dart'
])

const LOCKFILE_NAMES = new Set([
  'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'cargo.lock', 'composer.lock',
  'poetry.lock', 'uv.lock', 'gemfile.lock', 'go.sum'
])

function isTextBlock(block) {
  return Boolean(block) && block.type === 'text' && typeof block.text === 'string'
}

function utf8Bytes(text) {
  return Buffer.byteLength(text, 'utf8')
}

/**
 * @param {string} command
 * @param {ReturnType<import('./config.js').normalizeConfig>} config
 */
function thresholdFor(command, config) {
  const first = String(command ?? '').trim().split(/\s+/, 1)[0] ?? ''
  const base = first.split(String.fromCharCode(92)).pop().split('/').pop() ?? ''
  if (FAST_FAMILIES.has(base)) return Math.min(512, config.compressThresholdBytes)
  return config.compressThresholdBytes
}

function isFileToolName(name) {
  return KNOWN_FILE_TOOLS.includes(name)
}

/** Command is already an rtk invocation (single or chain segment). */
function isExplicitRtkCommand(command) {
  return String(command ?? '')
    .split(/\|\||&&|[;|\n]/)
    .map((seg) => seg.trim())
    .some((seg) => /^rtk(?:\s|$)/i.test(seg))
}

/** True when the output already came from an rtk-filtered command. */
function isAlreadyRtkResult(exec, command) {
  const info = rewriteOf(exec)
  if (info && !info.fallback && typeof info.to === 'string' && info.to !== info.from && info.to !== '') {
    return true
  }
  return isExplicitRtkCommand(command)
}

/** Looks like JSON text (object or array literal) or an XML document/element. */
export function looksLikeStructuredData(text) {
  const trimmed = text.trim()
  if (trimmed.length === 0) return false
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed)
      if (parsed !== null && typeof parsed === 'object') return true
    } catch {
      // Not strict JSON; fall through to XML check.
    }
  }
  if (/^<\?xml\b/i.test(trimmed)) return true
  const open = /^<([A-Za-z_][\w.:-]*)(?:\s[^>]*)?>/.exec(trimmed)
  if (open && !/^<(script|style)\b/i.test(trimmed)) {
    if (trimmed.includes(`</${open[1]}>`) || /\/>$/.test(trimmed)) return true
  }
  return false
}

/** Exact source-file read (file tool with line-numbered source or cat of source). */
function isExactSourceRead(name, command, text) {
  const lines = text.split('\n')
  // `cat -n` / editor `Read` line numbers (>=5 CONSECUTIVE numbers, not an
  // arbitrary numeric table such as `1\t10.5`, `2\t99.1`, `10\t3.2`...).
  const nums = []
  for (let i = 0; i < Math.min(lines.length, 60); i += 1) {
    const m = /^\s*(\d+)(?:\t|→)(\S.*)$/.exec(lines[i])
    if (!m) continue
    const payload = m[2]
    // Pure numeric payloads on line-numbered prefixes are data tables, not code.
    if (/^[\d.,\s%+-]+$/.test(payload)) continue
    nums.push(Number(m[1]))
  }
  if (nums.length >= 5) {
    for (let start = 0; start + 5 <= nums.length; start += 1) {
      let consecutive = true
      for (let j = 1; j < 5; j += 1) {
        if (nums[start + j] !== nums[start] + j) {
          consecutive = false
          break
        }
      }
      if (consecutive) return true
    }
  }

  const segments = String(command ?? '').split(/\|\||&&|[;|\n]/).map((s) => s.trim()).filter(Boolean)
  for (const segment of segments) {
    const m = /^(?:cat|type|Get-Content|gc|less|more|head|tail|nl)\s+(.+)$/i.exec(segment)
    if (!m) continue
    const tokens = m[1].split(/\s+/).filter((t) => t && !t.startsWith('-'))
    for (let token of tokens) {
      token = token.replace(/^['"]|['"]$/g, '')
      const base = token.split(/[\\/]/).pop().toLowerCase()
      if (LOCKFILE_NAMES.has(base)) return true
      const dot = base.lastIndexOf('.')
      if (dot !== -1 && SOURCE_EXTENSIONS.has(base.slice(dot))) return true
    }
  }
  // File-reading tool output without line numbers but from a lockfile argument.
  if (isFileToolName(name) && LOCKFILE_NAMES.has(String(command ?? '').toLowerCase())) return true
  return false
}

/**
 * Failure diagnostics, stack traces, sandbox denials, non-zero exit markers,
 * compiler diagnostics (javac/rustc/gcc/clang/MSVC) and Java runtime exceptions.
 *
 * Why so specific: `rtk pipe` (measured on rtk 1.3.0) treats many diagnostic
 * blocks as grep matches and re-groups them into `N matches in 1F:`, dropping
 * `symbol: variable ...`, rustc expected/found types and code/caret context —
 * and for small javac batches (e.g. 5 errors) emits NO recall hash at all.
 * Ordinary application logs (`INFO ...` with an occasional `WARN ...`) must
 * still compress, so warnings only match compiler-style shapes (file:line
 * `warning:` or rustc-style `warning:` with `-->`/caret context), never `WARN`.
 */
export function looksLikeFailureOutput(text) {
  return (
    /\[exit code:\s*-?[1-9]/i.test(text) ||
    /\[timed out after|\[killed by signal|\[sandbox: file access denied/i.test(text) ||
    /Traceback \(most recent call last\)|\bAssertionError\b|\bpanicked at\b/.test(text) ||
    /\bFAIL\b|(?<!pass|without )FAILED\b|\b\d+\s+failed\b|error TS\d+:/m.test(text) ||
    // javac: `Test.java:2: error: cannot find symbol`; gcc/clang: `a.c:3:5: error:`; also MSVC `a.cpp(12): error C2065:`
    /^[^\s:][^:\n]*:\d+(?::\d+)?:\s*(?:fatal\s+)?(?:error|warning)\b/im.test(text) ||
    /^[^\s:(]+\(\d+,\d+\)\s*:\s*(?:fatal\s+)?(?:error|warning)\s+[A-Z]+\d+/im.test(text) ||
    // javac `symbol:` detail lines and `N errors` summary, or symbol lookup wording
    /^\s*symbol:\s+\S/m.test(text) ||
    /^\d+\s+errors?\s*$/m.test(text) ||
    /error:\s*cannot find symbol\b/i.test(text) ||
    // rustc `error[E0308]: ...` and line-anchored unprefixed `error:` / `fatal error:` (clang/rustc/linker)
    /\berror\[E\d+\]:/.test(text) ||
    /^(?:fatal\s+)?error(?:\[[^\]]+\])?:\s+\S/im.test(text) ||
    // rustc/clang diagnostic warning headers with source snippet context (`-->` / gutter `|`)
    /^warning(?:\[[^\]]+\])?:\s+\S/m.test(text) && /^\s*(?:-->|(?:\||⏐)\s*\S)/m.test(text) ||
    // Java / JVM exceptions (`java.lang.NullPointerException`, `Exception in thread "main" ...`, `.java` stack frames)
    /^Exception in thread /m.test(text) ||
    /(?:^|\s)(?:[a-z_$][\w$]*\.)+(?:[A-Z][\w$]*Exception|[A-Z][\w$]*Error)(?::|\s|$)/m.test(text) ||
    /^\s+at\s+[\w.$]+\([^)]*\.java:\d+\)/m.test(text)
  )
}

/**
 * Non-zero / failed canonical tool result (`result.value` for structured shell
 * tools like `ops_bash` or `pwsh`), even when text content lacks a `[exit code: N]` marker.
 */
function hasFailedStructuredResult(result) {
  const value = result && typeof result === 'object' ? result.value : undefined
  const candidates = [value, result]
  for (const v of candidates) {
    if (!v || typeof v !== 'object') continue
    if (v.status === 'failed' || v.timedOut === true) return true
    if (typeof v.exitCode === 'number' && v.exitCode !== 0) return true
    if (v.sandbox && (v.sandbox.denied === true || v.sandbox.runnerFailed === true)) return true
  }
  return false
}

/** Recovery hints that must survive intact (`rtk recall`, spill pointers). */
export function hasRecoveryHint(text) {
  return /rtk recall\s+[0-9a-f]|rtk_recall|\[\+\d+\s+hidden|\[output truncated; full output:/i.test(text)
}

/**
 * One compression round trip through the subprocess seam (`rtk pipe`).
 *
 * Rejects (returns `{ outcome: undefined }`) on missing binary, timeout,
 * non-zero exit, spawn exception, empty output, truncation (buffer-capped or
 * flagged by the host), output not shorter, or savings below the configured
 * `compressMinSavingsPercent` / `compressMinSavingsBytes` floors.
 */
async function runPipe(subprocess, text, options) {
  const metrics = options.metrics
  const inBytes = utf8Bytes(text)
  const startedAt = Date.now()
  if (metrics) bumpMetric(metrics, 'pipeAttempts')
  const handle = subprocess.spawn({
    argv: ['rtk', 'pipe'],
    cwd: options.cwd,
    stdio: {
      stdin: { data: text },
      // Cap stdout at the input's byte size: anything larger than input is
      // useless to us anyway, and a cap hit is explicitly rejected below.
      stdout: { maxBytes: Math.max(1, Math.min(options.maxBytes, inBytes)) },
      stderr: { maxBytes: 65536 }
    },
    graceMs: 2000,
    env: { ...options.env, RTK_REWRITE_HOST: undefined },
    ...(options.signal ? { signal: options.signal } : {})
  })
  let timer
  let onExternalAbort
  const signal = options.signal
  const aborted = new Promise((resolve) => {
    if (signal) {
      onExternalAbort = () => resolve('aborted')
      if (signal.aborted) onExternalAbort()
      else signal.addEventListener('abort', onExternalAbort, { once: true })
    }
  })
  const expired = new Promise((resolve) => {
    timer = setTimeout(() => resolve('timeout'), options.timeoutMs)
    timer.unref?.()
  })
  try {
    const outcome = await Promise.race([handle.done, expired, aborted])
    if (outcome === 'aborted') {
      // Caller cancelled the tool call — not a pipe timeout.
      try {
        handle.terminate?.()
      } catch {}
      return undefined
    }
    if (outcome === 'timeout') {
      if (metrics) bumpMetric(metrics, 'pipeTimeouts')
      try {
        handle.terminate?.()
      } catch {}
      return undefined
    }
    if (metrics) recordDuration(metrics, 'pipeMs', Date.now() - startedAt)
    if (!outcome || outcome.exitCode !== 0) {
      if (metrics) bumpMetric(metrics, 'pipeErrors')
      return undefined
    }
    const stdoutStream = handle.collected?.stdout
    const read = stdoutStream?.readFrom?.(0)
    if (stdoutStream?.truncated || read?.truncated || read?.lossy) {
      if (metrics) bumpMetric(metrics, 'pipeRejected')
      return undefined
    }
    const out = read?.text ?? ''
    if (out.trim() === '' || out.includes('[output truncated; full output:')) {
      if (metrics) bumpMetric(metrics, 'pipeRejected')
      return undefined
    }
    const outBytes = utf8Bytes(out)
    const savedBytes = inBytes - outBytes
    const savedPercent = inBytes > 0 ? (savedBytes / inBytes) * 100 : 0
    const accepted =
      outBytes < inBytes &&
      savedBytes >= options.minSavingsBytes &&
      savedPercent >= options.minSavingsPercent
    if (!accepted) {
      if (metrics) bumpMetric(metrics, 'pipeRejected')
      return undefined
    }
    if (metrics) {
      bumpMetric(metrics, 'pipeCompressed')
      bumpMetric(metrics, 'pipeInputBytes', inBytes)
      bumpMetric(metrics, 'pipeOutputBytes', outBytes)
      bumpMetric(metrics, 'pipeSavedBytes', savedBytes)
    }
    return out
  } catch {
    if (metrics) {
      if (!options.signal?.aborted) bumpMetric(metrics, 'pipeErrors')
    }
    return undefined
  } finally {
    clearTimeout(timer)
    if (onExternalAbort) signal?.removeEventListener?.('abort', onExternalAbort)
  }
}

/** Working directory of the original call, resolved against session cwd. */
function resolveCwd(exec, services) {
  return resolveCommandWorkdir(exec?.arguments, exec, services?.workingDirectory)
}

/**
 * The command whose output we are looking at: the rewritten one when the
 * pre-execute layer changed it, the caller's text otherwise.
 */
function effectiveCommand(exec) {
  const info = rewriteOf(exec)
  if (info && typeof info.to === 'string' && info.to.length > 0) return info.to
  const args = exec && exec.arguments
  if (args && typeof args.command === 'string') return args.command.trim()
  if (args && typeof args.file_path === 'string') return args.file_path
  return ''
}

/** The marker line for this call, or '' when no marker applies. */
function markerFor(exec, originalText, config) {
  if (!config.annotateRewrites) return ''
  const info = rewriteOf(exec)
  if (!info) return ''
  // Byte threshold on the ORIGINAL length: compression may shrink a large
  // result below annotateMinBytes, and that is when the marker matters most.
  if (utf8Bytes(originalText) < config.annotateMinBytes) return ''
  if (ALREADY_MARKED.test(originalText)) return ''
  if (info.fallback) return '[rtk] fell back: ' + info.from
  if (typeof info.to !== 'string' || info.to === '' || info.to === info.from) return ''
  return '[rtk] ran: ' + info.to
}

async function compressText(text, command, exec, config, services) {
  const inBytes = utf8Bytes(text)
  if (inBytes < thresholdFor(command, config)) return undefined
  if (inBytes > config.compressMaxBytes) return undefined
  if (ALREADY_MARKED.test(text)) return undefined

  const name = exec && typeof exec.name === 'string' ? exec.name : ''
  if (name !== '' && config.compressExcludeTools.includes(name)) return undefined

  // Known file-reading tools are compressed ONLY when compressFileTools is
  // explicitly enabled — never implicitly by the default compressTools ['*'].
  if (isFileToolName(name)) {
    if (!config.compressFileTools) return undefined
  } else if (!config.compressTools.includes('*') && !config.compressTools.includes(name)) {
    return undefined
  }

  // Skip sensitive outputs by default.
  if (!config.compressRewritten && isAlreadyRtkResult(exec, command)) return undefined
  if (looksLikeStructuredData(text)) return undefined
  if (isExactSourceRead(name, command, text)) return undefined
  if (looksLikeFailureOutput(text)) return undefined
  if (hasRecoveryHint(text)) return undefined

  const subprocess = resolveSubprocess(services)
  if (!subprocess || typeof subprocess.spawn !== 'function') return undefined

  return runPipe(subprocess, text, {
    cwd: resolveCwd(exec, services),
    env: services.shellEnv && typeof services.shellEnv.collect === 'function' ? services.shellEnv.collect(exec) ?? {} : {},
    timeoutMs: config.compressTimeoutMs,
    maxBytes: config.compressMaxBytes,
    minSavingsPercent: config.compressMinSavingsPercent,
    minSavingsBytes: config.compressMinSavingsBytes,
    metrics: services ? services.metrics : undefined,
    signal: exec ? exec.signal : undefined
  })
}

async function decorate(base, exec, result, config, services) {
  if (!base || base.kind !== 'accept') return base
  if (Object.hasOwn(base, 'value')) return base
  if (!result || result.isError || hasFailedStructuredResult(result)) return base

  const content = Array.isArray(base.content) ? base.content : Array.isArray(result.content) ? result.content : undefined
  if (!content || content.length === 0) return base

  const index = content.findIndex(isTextBlock)
  if (index === -1) return base

  const original = content[index].text
  const command = effectiveCommand(exec)

  let text = original
  if (config.compress && command !== '') {
    const compressed = await compressText(original, command, exec, config, services)
    if (compressed !== undefined) text = compressed
  }

  const marker = markerFor(exec, original, config)
  if (marker !== '') text = marker + String.fromCharCode(10) + text
  if (text === original) return base

  const blocks = content.map((block, i) => (i === index ? { ...block, text } : block))
  return { ...base, content: blocks }
}

/**
 * Install the post-execute layer. `global: true` uses the same reasoning as the
 * pre-execute layer: a profile-level bundle applies on a context outside the
 * per-agent dispatch scope, so a scope-bound listener would never run.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {{ shellEnv?: object, subprocess?: object, metrics?: object }} services
 * @param {ReturnType<import('./config.js').normalizeConfig>} config
 */
export function installPostExecuteLayer(ctx, services, config) {
  ctx.on('tools/post-execute', async (exec, result, next) => {
    if (typeof next !== 'function') return next
    const base = await next()
    try {
      return await decorate(base, exec, result, config, services)
    } catch {
      return base
    }
  }, { global: true })
}
