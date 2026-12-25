/**
 * Semantic guard for `rtk rewrite` proposals.
 *
 * `rtk rewrite` is the single source of truth for *which* command maps to an
 * rtk equivalent, but it also rewrites a few leading words: `next build` →
 * `rtk next`, `python -m pytest` → `rtk pytest`, `gradle build` →
 * `rtk gradlew build`. Those rewrites are lossless by construction; a mapping
 * that dropped a real argument would silently run a different command. The
 * guard re-derives the caller's command from the proposal and rejects anything
 * that does not match, so the fallback is always the original command.
 *
 * @module dsh-rtk/verify
 */

/** Top-level control operators, matching how rtk splits a command chain. */
const CONTROL_OPERATORS = /(&&|\|\||[;|\n])/

const OPERATOR_SET = new Set(['&&', '||', ';', '|', '\n'])

/**
 * Leading words rtk is allowed to rewrite. Each entry replaces a token prefix
 * of the original; every remaining token must survive verbatim.
 */
const REDUCTIONS = [
  { from: ['next', 'build'], to: ['next'] },
  { from: ['python', '-m'], to: [] },
  { from: ['python3', '-m'], to: [] },
  { from: ['py', '-m'], to: [] },
  { from: ['gradle'], to: ['gradlew'] },
  { from: ['npx'], to: [] },
  { from: ['pnpm', 'exec'], to: [] },
  { from: ['pnpm', 'dlx'], to: [] },
  { from: ['eslint'], to: ['lint'] },
  { from: ['vitest', 'run'], to: ['vitest'] },
  { from: ['jest', 'run'], to: ['jest'] },
  { from: ['cat'], to: ['read'] }
]

/**
 * Parse lossless `head`/`tail` line-count invocations that rtk maps to
 * `rtk read <file> --head-lines <N>` / `--tail-lines <N>`.
 * Returns `null` for anything with multiple files, extra flags or ambiguous args.
 *
 * @param {string[]} originalTokens
 * @returns {{ file: string, flag: '--head-lines' | '--tail-lines', count: string } | null}
 */
function parseHeadTailRewrite(originalTokens) {
  if (originalTokens.length < 2) return null
  const cmd = originalTokens[0]
  if (cmd !== 'head' && cmd !== 'tail') return null
  const flag = cmd === 'head' ? '--head-lines' : '--tail-lines'
  const rest = originalTokens.slice(1)
  let count = '10'
  let file = ''
  if (rest.length === 1) {
    if (rest[0].startsWith('-')) return null
    file = rest[0]
  } else if (rest.length === 2) {
    const [opt, target] = rest
    if (!target || target.startsWith('-')) return null
    const m = /^-n?(\d+)$/.exec(opt) || /^--lines=(\d+)$/.exec(opt)
    if (!m) return null
    count = m[1]
    file = target
  } else if (rest.length === 3 && (rest[0] === '-n' || rest[0] === '--lines')) {
    const [, n, target] = rest
    if (!/^\d+$/.test(n) || !target || target.startsWith('-')) return null
    count = n
    file = target
  } else {
    return null
  }
  return { file, flag, count }
}

/**
 * Split a command line into its top-level segments and the operators between
 * them. Quoting is not interpreted on purpose: a `&&` inside a quoted string
 * only costs a conservative rejection, never a wrong execution.
 *
 * @param {string} command
 * @returns {{ operators: string[], segments: string[] }}
 */
export function splitCommand(command) {
  const parts = String(command).split(CONTROL_OPERATORS)
  const operators = []
  const segments = []
  for (const part of parts) {
    if (OPERATOR_SET.has(part)) operators.push(part)
    else if (part.trim().length > 0) segments.push(part.trim())
  }
  return { operators, segments }
}

/**
 * @param {string} segment
 * @returns {string[]}
 */
function tokens(segment) {
  return segment.split(/\s+/).filter((token) => token.length > 0)
}

/**
 * Every token sequence the original may legally reduce to. Reductions compose
 * (a wrapper may be stripped before a rename), so the set is closed up to a
 * small depth instead of trying one rule at a time.
 *
 * @param {string[]} original
 * @returns {Set<string>}
 */
function acceptedForms(original) {
  const forms = new Set([original.join(' ')])
  let frontier = [original]
  for (let depth = 0; depth < 3; depth += 1) {
    const next = []
    for (const form of frontier) {
      for (const rule of REDUCTIONS) {
        if (form.length < rule.from.length) continue
        if (form.slice(0, rule.from.length).join(' ') !== rule.from.join(' ')) continue
        const mapped = [...rule.to, ...form.slice(rule.from.length)]
        const key = mapped.join(' ')
        if (forms.has(key)) continue
        forms.add(key)
        next.push(mapped)
      }
    }
    if (next.length === 0) break
    frontier = next
  }
  return forms
}

/**
 * @param {string} original
 * @param {string} candidate
 * @returns {{ ok: boolean, reason: string }}
 */
function verifySegment(original, candidate) {
  // A segment rtk left alone is trivially still the caller's command.
  if (candidate === original) return { ok: true, reason: '' }
  const originalTokens = tokens(original)
  const candidateTokens = tokens(candidate)
  const accepted = acceptedForms(originalTokens)
  const headTail = parseHeadTailRewrite(originalTokens)
  for (let index = 0; index < candidateTokens.length; index += 1) {
    if (candidateTokens[index].toLowerCase() !== 'rtk') continue
    const coreTokens = candidateTokens.filter((_, at) => at !== index)
    const core = coreTokens.join(' ')
    if (core.length === 0) continue
    if (accepted.has(core)) return { ok: true, reason: '' }
    if (
      headTail &&
      coreTokens.length === 4 &&
      coreTokens[0] === 'read' &&
      coreTokens[1] === headTail.file &&
      coreTokens[2] === headTail.flag &&
      coreTokens[3] === headTail.count
    ) {
      return { ok: true, reason: '' }
    }
  }
  return { ok: false, reason: candidateTokens.some((t) => t.toLowerCase() === 'rtk') ? 'dropped-args' : 'no-rtk' }
}

/**
 * Decide whether a proposal still runs the command the caller asked for.
 *
 * @param {string} original the command the model wrote
 * @param {string} candidate the command `rtk rewrite` proposed
 * @returns {{ ok: boolean, reason: string }}
 */
export function verifyRewrite(original, candidate) {
  const source = String(original).trim()
  const proposal = String(candidate ?? '').trim()
  if (proposal.length === 0) return { ok: false, reason: 'empty' }
  if (proposal === source) return { ok: false, reason: 'unchanged' }
  if (proposal.length > Math.max(4096, source.length * 8)) return { ok: false, reason: 'too-long' }

  const before = splitCommand(source)
  const after = splitCommand(proposal)
  if (before.operators.join(' ') !== after.operators.join(' ')) return { ok: false, reason: 'operators' }
  if (before.segments.length !== after.segments.length) return { ok: false, reason: 'segments' }

  for (let index = 0; index < before.segments.length; index += 1) {
    const verdict = verifySegment(before.segments[index], after.segments[index])
    if (!verdict.ok) return verdict
  }
  return { ok: true, reason: '' }
}
