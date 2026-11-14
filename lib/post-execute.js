/**
 * Post-execute layer: rewrite visibility markers and rtk output compression.
 *
 * Two independent jobs share one `tools/post-execute` listener:
 *
 * 1. Marker — when `tools/pre-execute` rewrote the command, prepend one line to
 *    a large enough result so the model knows what it is reading is already
 *    RTK-compressed (`[rtk] ran: rtk git status`) or that rtk proposed a rewrite
 *    the semantic guard rejected (`[rtk] fell back: <original>`).
 * 2. Compression — feed the result text through `rtk hook claude`, the same
 *    PostToolUse adapter rtk installs for Claude Code, and keep the shorter
 *    text. Text results only, never errors, never a result whose `value` a
 *    downstream policy already replaced.
 *
 * Invariants (each one prevents a measured failure mode):
 * - `next()` is awaited first; returning early would skip every listener after
 *   this one in the waterfall.
 * - Only the content carried by the downstream decision is transformed; the
 *   dispatch result itself is read-only.
 * - A downstream `value` replacement wins; content must never overwrite it.
 * - Non-text blocks are preserved verbatim — an image result must not be
 *   replaced by a lone annotation line.
 * - Nothing here throws: an exception would turn a successful call into an
 *   error result.
 */

const REWRITES = new WeakMap()

/**
 * Record what the pre-execute layer decided for this call. A WeakMap keeps the
 * note off the (eventually frozen) exec and releases it with the call.
 *
 * @param {object} exec
 * @param {{ from: string, to: string, fallback?: boolean, reason?: string }} info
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

function isTextBlock(block) {
  return Boolean(block) && block.type === 'text' && typeof block.text === 'string'
}

/**
 * @param {string} command
 * @param {ReturnType<import('./config.js').normalizeConfig>} config
 */
function thresholdFor(command, config) {
  const first = String(command ?? '').trim().split(/\s+/, 1)[0] ?? ''
  const base = first.split(String.fromCharCode(92)).pop().split("/").pop() ?? ''
  if (FAST_FAMILIES.has(base)) return Math.min(512, config.compressThresholdBytes)
  return config.compressThresholdBytes
}

/**
 * One compression round trip through the subprocess seam.
 *
 * `rtk pipe` is the stdin filter of rtk 1.2.0 (auto-detects the output family,
 * e.g. a 300-line `git status` collapses to a per-directory summary). The
 * `rtk hook claude` adapter is deliberately NOT used: in 1.2.0 it is a
 * PreToolUse hook that only emits `updatedInput` and answers a PostToolUse
 * payload with an empty stream.
 *
 * Returns undefined for "keep the original text": missing binary, timeout,
 * non-zero exit, empty output, or an output that is not shorter.
 */
async function runPipe(subprocess, text, options) {
  const handle = subprocess.spawn({
    argv: ['rtk', 'pipe'],
    cwd: options.cwd,
    stdio: {
      stdin: { data: text },
      stdout: { maxBytes: options.maxBytes, spill: { maxBytes: options.maxBytes * 2 } },
      stderr: { maxBytes: 65536 }
    },
    graceMs: 2000,
    env: { ...options.env, RTK_REWRITE_HOST: undefined },
    ...(options.signal ? { signal: options.signal } : {})
  })
  let timer
  const expired = new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), options.timeoutMs)
    timer.unref?.()
  })
  try {
    const outcome = await Promise.race([handle.done, expired])
    if (outcome === null) {
      handle.terminate?.()
      return undefined
    }
    if (!outcome || outcome.exitCode !== 0) return undefined
    const out = handle.collected?.stdout?.readFrom?.(0)?.text ?? ''
    if (out.trim() === '') return undefined
    if (out.length >= text.length) return undefined
    return out
  } finally {
    clearTimeout(timer)
  }
}

/** Working directory of the original call; the hook itself is cwd-agnostic. */
function resolveCwd(exec) {
  const args = exec && exec.arguments
  if (args && typeof args.workdir === 'string' && args.workdir.trim() !== '') return args.workdir
  if (args && typeof args.cwd === 'string' && args.cwd.trim() !== '') return args.cwd
  return process.cwd()
}

/**
 * The command whose output we are looking at: the rewritten one when the
 * pre-execute layer changed it (rtk's own `is_rtk_command` gate then skips
 * already-compressed output), the caller's text otherwise.
 */
function effectiveCommand(exec) {
  const info = rewriteOf(exec)
  if (info && typeof info.to === 'string' && info.to.length > 0) return info.to
  const command = exec && exec.arguments ? exec.arguments.command : undefined
  return typeof command === 'string' ? command.trim() : ''
}

/** The marker line for this call, or '' when no marker applies. */
function markerFor(exec, originalText, config) {
  if (!config.annotateRewrites) return ''
  const info = rewriteOf(exec)
  if (!info) return ''
  // Threshold on the ORIGINAL length: compression may shrink a large result
  // below annotateMinBytes, and that is exactly when the marker matters most.
  if (originalText.length < config.annotateMinBytes) return ''
  if (ALREADY_MARKED.test(originalText)) return ''
  if (info.fallback) return '[rtk] fell back: ' + info.from
  if (typeof info.to !== 'string' || info.to === '' || info.to === info.from) return ''
  return '[rtk] ran: ' + info.to
}

async function compressText(text, command, exec, config, services) {
  if (text.length < thresholdFor(command, config)) return undefined
  if (text.length > config.compressMaxBytes) return undefined
  if (ALREADY_MARKED.test(text)) return undefined

  const name = exec && typeof exec.name === 'string' ? exec.name : ''
  if (name !== '' && config.compressExcludeTools.includes(name)) return undefined
  if (!config.compressTools.includes('*') && !config.compressTools.includes(name)) return undefined

  const subprocess = services ? services.subprocess : undefined
  if (!subprocess || typeof subprocess.spawn !== 'function') return undefined

  return runPipe(subprocess, text, {
    cwd: resolveCwd(exec),
    env: services.shellEnv && typeof services.shellEnv.collect === 'function' ? services.shellEnv.collect(exec) ?? {} : {},
    timeoutMs: config.compressTimeoutMs,
    maxBytes: Math.max(65536, text.length * 2 + 65536),
    signal: exec ? exec.signal : undefined
  })
}

async function decorate(base, exec, result, config, services) {
  if (!base || base.kind !== 'accept') return base
  if (Object.hasOwn(base, 'value')) return base
  if (!result || result.isError) return base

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
  const decision = { kind: 'accept', content: blocks }
  if (base.additionalContexts !== undefined) decision.additionalContexts = base.additionalContexts
  return decision
}

/**
 * Install the post-execute layer. `global: true` uses the same reasoning as the
 * pre-execute layer: a profile-level bundle applies on a context outside the
 * per-agent dispatch scope, so a scope-bound listener would never run.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {{ shellEnv?: object, subprocess?: object }} services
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
