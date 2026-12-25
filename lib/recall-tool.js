import { isBashShell, quoteBashArg, quotePowerShellArg, resolveCommandWorkdir, resolveSandboxPolicy, runShellForeground, withRtkDbEnvForShell } from './rewrite.js'
import { canonicalResult, renderForeground } from './pwsh-tool.js'
import { FOREGROUND_OUTPUT_SCHEMA } from './foreground-schema.js'
import { bumpMetric } from './metrics.js'
import { presentGenericResult, presentRecallCall } from './presentation.js'

export const RECALL_HASH_PATTERN = /^[0-9a-fA-F]{4,64}$/
export const RECALL_MAX_LINES_CAP = 1000
export const RECALL_DEFAULT_MAX_LINES = 200
export const RECALL_MAX_GREP_CHARS = 512

export const RECALL_UNAVAILABLE_MESSAGE =
  'dsh-rtk: rtk recall is unavailable (rtk binary missing, or the installed rtk predates the `recall` subcommand; recall requires RTK 1.3.0+). ' +
  'Use `rtk --version` to check, or re-run the original command with `RTK_DISABLED=1 <cmd>` to read it uncompressed.'

/**
 * Build a safe `rtk recall ...` command string (dialect-quoted argv).
 *
 * Pure and strict:
 * - `hash` must be 4..64 hex characters (the prefix format rtk prints in
 *   `[+N hidden: rtk recall <hash>]` recovery hints), never free text.
 * - `list: true` runs `rtk recall --list` (hash optional; if given, ignored).
 * - `from` (>=1) and `lines` (1..1000) are mutually exclusive, matching rtk.
 * - Conflicting combinations are rejected up front because rtk 1.3.0 resolves
 *   them silently with precedence that breaks paging offsets:
 *   - `full` + `from` / `full` + `lines`: `--full` returns the complete output
 *     and ignores `from`/`lines`;
 *   - `from` + `grep`: `--from` slices the unfiltered output first and `grep`
 *     filters afterwards, so matched lines do not map back to a simple offset.
 * - `--` precedes the positional hash so no input is ever parsed as a flag.
 *
 * @param {object} [args]
 * @param {{ dialect?: 'pwsh' | 'bash' }} [options]
 */
export function buildRtkRecallCommand(args = {}, options = {}) {
  const quoteArg = options.dialect === 'bash' ? quoteBashArg : quotePowerShellArg
  const list = args.list === true
  const hash = typeof args.hash === 'string' ? args.hash.trim() : ''
  if (!list) {
    if (!RECALL_HASH_PATTERN.test(hash)) {
      throw new Error('invalid hash: expected 4-64 hexadecimal characters from an `rtk recall <hash>` recovery hint (or set list: true)')
    }
  } else if (hash !== '' && !RECALL_HASH_PATTERN.test(hash)) {
    throw new Error('invalid hash: expected 4-64 hexadecimal characters')
  }

  if (args.full !== undefined && typeof args.full !== 'boolean') {
    throw new Error('invalid full: expected a boolean')
  }
  if (args.from !== undefined && (!Number.isInteger(args.from) || args.from < 1)) {
    throw new Error(`invalid from: expected a positive integer (1-based line number), got ${JSON.stringify(args.from)}`)
  }
  if (
    args.lines !== undefined &&
    (!Number.isInteger(args.lines) || args.lines < 1 || args.lines > RECALL_MAX_LINES_CAP)
  ) {
    throw new Error(`invalid lines: expected an integer between 1 and ${RECALL_MAX_LINES_CAP}, got ${JSON.stringify(args.lines)}`)
  }
  if (args.from !== undefined && args.lines !== undefined) {
    throw new Error('invalid arguments: from and lines cannot be combined; choose one')
  }
  if (args.full === true && args.from !== undefined) {
    throw new Error('invalid arguments: full and from cannot be combined (full returns the whole output and overrides from)')
  }
  if (args.full === true && args.lines !== undefined) {
    throw new Error('invalid arguments: full and lines cannot be combined (full returns the whole output and overrides lines)')
  }
  if (args.from !== undefined && args.grep !== undefined) {
    throw new Error('invalid arguments: from and grep cannot be combined (from slices unfiltered output before grep, so offsets are ambiguous); use grep with lines instead')
  }
  if (args.grep !== undefined) {
    if (typeof args.grep !== 'string' || args.grep.length === 0 || args.grep.length > RECALL_MAX_GREP_CHARS) {
      throw new Error(`invalid grep: expected a non-empty regex string of at most ${RECALL_MAX_GREP_CHARS} characters`)
    }
    try {
      new RegExp(args.grep)
    } catch {
      throw new Error('invalid grep: not a valid regular expression')
    }
  }
  if (args.list === true && (args.full || args.from !== undefined || args.lines !== undefined || args.grep !== undefined)) {
    throw new Error('invalid arguments: list mode cannot be combined with full/from/lines/grep')
  }

  const parts = ['rtk', 'recall']
  if (list) {
    parts.push('--list')
    return parts.join(' ')
  }
  if (args.full === true) parts.push('--full')
  if (args.from !== undefined) parts.push('--from', String(args.from))
  if (args.lines !== undefined) parts.push('--lines', String(args.lines))
  if (args.grep !== undefined) parts.push('--grep', quoteArg(args.grep))
  parts.push('--', quoteArg(hash.toLowerCase()))
  return parts.join(' ')
}

/** Friendly message when the host/rtk cannot serve recall (never throws). */
function isRecallUnsupported(result) {
  const combined = `${result?.stderr?.text ?? ''}\n${result?.stdout?.text ?? ''}`
  return (
    result?.exitCode === 127 ||
    /unrecognized subcommand ['"]?recall|unexpected argument ['"]?recall|no such (sub)?command.*recall|not recognized as (the name of|an internal or external) (a )?cmdlet|command not found:?\s*rtk|rtk: command not found|failed to spawn .*rtk/i.test(combined)
  )
}

function capLines(text, maxLines) {
  const lines = text.split('\n')
  if (lines.at(-1) === '') lines.pop()
  if (lines.length <= maxLines) return { text, capped: false, shownLines: lines.length }
  return { text: lines.slice(0, maxLines).join('\n'), capped: true, shownLines: maxLines }
}

/**
 * Register the optional, read-only `rtk_recall` tool.
 *
 * Runs through the shell seam with `sandboxPolicy` so host permissions and
 * sandboxing apply exactly as for normal shell commands. Only executed when
 * explicitly called — this tool never mutates rtk state or session logs.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {{ shell: object, shellEnv: object, sandboxPolicy?: (() => object | undefined) | object }} services
 */
export function registerRtkRecallTool(ctx, services) {
  const { shell, shellEnv, sandboxPolicy, metrics } = services
  ctx.tools.register({
    name: 'rtk_recall',
    description:
      'Read lines hidden by an RTK filter, using the hex hash from a `rtk recall <hash>` recovery hint. ' +
      'Pass `hash` verbatim (4-64 hex chars). Use `lines` (1-1000) or `from` (start line, mutually exclusive with `lines` and `grep`) to bound output, ' +
      'or `list: true` to list recent stored entries. Read-only; not every `rtk pipe` compression emits a recall hash. ' +
      'If your RTK version lacks `recall`, this reports it gracefully and suggests `RTK_DISABLED=1 <cmd>`.',
    parameters: {
      type: 'object',
      properties: {
        hash: {
          type: 'string',
          description: 'Hex hash (4-64 characters, e.g. "1c4b944acc241b1e") from an rtk recovery hint. Pass verbatim; a unique prefix is enough. Required unless list is true.'
        },
        full: {
          type: 'boolean',
          description: 'Return the complete stored output instead of only the elided lines. Cannot be combined with from or lines (full overrides them); can be combined with grep.'
        },
        from: {
          type: 'integer',
          description: 'Start from this 1-based line of the full (unfiltered) output. Cannot be combined with lines, full, or grep; page forward by advancing from in subsequent calls (default window is 200 lines).'
        },
        lines: {
          type: 'integer',
          description: 'Return at most this many lines from the output (1-1000; default 200 also caps a from read). Cannot be combined with from; can be combined with grep.'
        },
        grep: {
          type: 'string',
          description: 'Only return lines matching this regular expression (max 512 characters). Can be combined with full or lines, but not from.'
        },
        list: {
          type: 'boolean',
          description: 'List stored recall entries (hashes, commands, sizes) via `rtk recall --list`. Cannot be combined with filter options.'
        },
        timeoutMs: {
          type: 'number',
          description: 'Timeout in milliseconds. The executor applies its configured default and cap, and kills the command on expiry.'
        },
        workdir: {
          type: 'string',
          description: 'Working directory for this command. Defaults to the session workspace; a relative path is resolved against it.'
        }
      }
    },
    output: {
      schema: FOREGROUND_OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: renderForeground(value) }]
    },
    async execute(args, exec) {
      const dialect = isBashShell(shell) ? 'bash' : 'pwsh'
      const commandLine = buildRtkRecallCommand(args, { dialect })
      const workdir = resolveCommandWorkdir(args, exec, services.workingDirectory)
      const dshEnv = shellEnv?.collect(exec) ?? {}
      const policy = resolveSandboxPolicy(sandboxPolicy, exec)
      if (metrics) bumpMetric(metrics, 'recallCalls')

      let result
      try {
        result = await runShellForeground(shell, {
          // Non-strict DB redirect: recall reads rtk's cache, not the history
          // DB, and must still run when the history DB directory is read-only.
          command: withRtkDbEnvForShell(shell, commandLine),
          ...(workdir !== undefined ? { workdir } : {}),
          ...(args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {}),
          dshEnv,
          ...(exec?.signal ? { signal: exec.signal } : {}),
          ...(policy === undefined ? {} : { sandboxPolicy: policy })
        })
      } catch (err) {
        // Cancellation must propagate to the host: converting an aborted call
        // into a friendly "rtk recall unavailable" result hides cancellation
        // from the tool pipeline and reports a misleading failure.
        if (exec?.signal?.aborted || err?.name === 'AbortError' || err?.code === 'ABORT_ERR') throw err
        if (metrics) bumpMetric(metrics, 'recallUnavailable')
        const message = err instanceof Error ? err.message : String(err)
        return canonicalResult({
          exitCode: 1,
          signal: null,
          timedOut: false,
          aborted: false,
          timeoutMs: args.timeoutMs ?? 0,
          stdout: { text: '', truncated: false },
          stderr: { text: `${RECALL_UNAVAILABLE_MESSAGE}\nDetail: ${message}`, truncated: false }
        })
      }

      if (result && isRecallUnsupported(result)) {
        if (metrics) bumpMetric(metrics, 'recallUnavailable')
        return canonicalResult({
          ...result,
          exitCode: result.exitCode === 0 ? 1 : result.exitCode,
          stdout: { text: RECALL_UNAVAILABLE_MESSAGE, truncated: false },
          stderr: { text: '', truncated: false }
        })
      }

      const value = canonicalResult(result)
      if (!result || result.exitCode !== 0 || result.timedOut || result.aborted) return value
      if (metrics) bumpMetric(metrics, 'recallHits')

      const maxLines = Math.min(args.lines ?? RECALL_DEFAULT_MAX_LINES, RECALL_MAX_LINES_CAP)
      const { text, capped, shownLines } = capLines(value.stdout.text, maxLines)
      // Paging hints must stay executable under the combinations
      // buildRtkRecallCommand accepts:
      // - list mode rejects from/lines, so never suggest them there;
      // - lines is capped at 1000, so never suggest increasing past 1000;
      // - from+grep and full+from/lines are rejected above, so only suggest
      //   `from` on plain non-grep, non-full reads;
      // - grep runs AFTER lines slicing, so a matched-line count cannot be
      //   converted into a `from` offset — suggest a larger `lines` window.
      let suffix = ''
      if (capped) {
        if (args.list === true) {
          suffix = `\n[dsh-rtk: showing first ${shownLines} lines; list mode does not accept from/lines — use shell to slice --list output or query a specific hash]`
        } else if (args.grep !== undefined) {
          if (maxLines >= RECALL_MAX_LINES_CAP) {
            suffix = `\n[dsh-rtk: showing first ${shownLines} matching lines; lines is already at the 1000 cap — narrow grep to see more matches]`
          } else {
            const nextLines = Math.min(RECALL_MAX_LINES_CAP, maxLines * 2)
            suffix = `\n[dsh-rtk: showing first ${shownLines} matching lines; re-run with a larger lines (e.g. ${nextLines}, up to ${RECALL_MAX_LINES_CAP}, keeping the same grep) to widen the scan window — from cannot be combined with grep]`
          }
        } else if (args.full === true) {
          suffix = `\n[dsh-rtk: showing first ${shownLines} lines of full output; full cannot be combined with from/lines — omit full to page the elided output with from, or run \`rtk recall --full -- ${String(args.hash).trim().toLowerCase()}\` in shell and slice]`
        } else {
          const nextFrom = (args.from ?? 1) + shownLines
          suffix = `\n[dsh-rtk: showing first ${shownLines} lines; continue with from: ${nextFrom} (omit lines when using from)]`
        }
      }
      value.stdout.text = text + suffix
      value.stdout.truncated = value.stdout.truncated || capped
      return value
    },
    presentCall: presentRecallCall,
    presentResult: presentGenericResult
  })
}
