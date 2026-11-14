import { join } from 'node:path'
import { verifyRewrite } from './verify.js'
import { tmpdir } from 'node:os'

/** Bash/PowerShell marker for the per-command RTK escape hatch. */
export const RTK_DISABLED_PREFIX = /^RTK_DISABLED\s*=/

/**
 * Default DSH home directory. Used to place the redirected RTK history DB.
 *
 * @returns {string}
 */
export function dshHome() {
  return process.env.DSH_HOME || join(process.env.USERPROFILE || process.env.HOME || '.', '.dsh')
}

/**
 * RTK history database path redirected into DSH-writable storage.
 *
 * @returns {string}
 */
export function rtkDbPath() {
  return join(dshHome(), 'storages', 'rtk-history.db')
}

/**
 * Quote a single argument for PowerShell command strings.
 *
 * @param {string} arg
 * @returns {string}
 */
export function quotePowerShellArg(arg) {
  return `'${String(arg).replace(/'/g, "''")}'`
}

/**
 * Prefix a PowerShell command with `RTK_DB_PATH` so RTK writes its history DB
 * inside DSH storage instead of the sandbox-denied AppData location.
 *
 * The primary path (`$DSH_HOME/storages`) may itself be outside the command
 * sandbox's writable set. Probe writability at command time in PowerShell and
 * silently fall back to `$env:TEMP` when denied, so tracking keeps working
 * inside the sandbox.
 *
 * @param {string} command
 * @returns {string}
 */
export function withRtkDbEnv(command) {
  const primary = rtkDbPath().replace(/'/g, "''")
  const fallback = join(tmpdir(), 'rtk-history.db').replace(/'/g, "''")
  const probe =
    `$p='${primary}'; ` +
    "try { [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($p)) | Out-Null; ([IO.File]::Open($p, 'OpenOrCreate')).Close() } " +
    `catch { $p='${fallback}' }; ` +
    '$env:RTK_DB_PATH=$p'
  return `${probe}; ${command}`
}

/**
 * Prefix a bash-style command with `RTK_DB_PATH` using bash env-prefix
 * syntax. Applies only to a single plain `rtk ...` invocation: compound
 * commands would leave later segments untracked, so they keep rtk's default
 * DB location (analytics degrade, execution never breaks).
 *
 * @param {string} command
 * @returns {string}
 */
export function withRtkDbEnvBash(command) {
  const trimmed = command.trim()
  if (!/^rtk\s/i.test(trimmed)) return command
  if (/[\r\n|;&><]/.test(trimmed)) return command
  const dbPath = rtkDbPath().replace(/'/g, "'\\''")
  return `RTK_DB_PATH='${dbPath}' ${trimmed}`
}

/**
 * Run one foreground command through the shell executor seam, supporting both
 * the current contract — `execute(resolve(request))` → `execution.result()` —
 * and the legacy `run(resolve(request))` one, so the plugin keeps working on
 * older DSH builds.
 *
 * @param {{ resolve?: Function, execute?: Function, run?: Function }} shell
 * @param {object} request ShellExecRequest
 * @returns {Promise<object>} ShellRunResult
 */
export async function runShellForeground(shell, request) {
  if (typeof shell?.execute === 'function') {
    const execution = await shell.execute(shell.resolve(request))
    return execution.result()
  }
  return shell.run(shell.resolve(request))
}

/**
 * `rtk rewrite` exit-code contract (hooks/README.md of rtk-ai/rtk):
 * 0 = rewritten, all allow rules cover it; 1 = no rewrite, run verbatim;
 * 2 = deny (no output → host denies natively; message → block with it);
 * 3 = rewritten but needs host approval.
 */

const rewriteCache = new Map()
const CACHE_LIMIT = 256

function cacheGet(key) {
  if (!rewriteCache.has(key)) return undefined
  const value = rewriteCache.get(key)
  rewriteCache.delete(key)
  rewriteCache.set(key, value)
  return value
}

function cachePut(key, value) {
  if (rewriteCache.has(key)) rewriteCache.delete(key)
  else if (rewriteCache.size >= CACHE_LIMIT) {
    rewriteCache.delete(rewriteCache.keys().next().value)
  }
  rewriteCache.set(key, value)
}

/**
 * Drop memoized rewrite outcomes. Exposed for tests and host reloads.
 */
export function clearRewriteCache() {
  rewriteCache.clear()
}

/**
 * Combine the caller's signal with a timeout so a hung `rtk rewrite` can
 * never stall the waterfall.
 */
function raceAbort(promise, signal, timeoutMs, onTimeout) {
  const timeout = AbortSignal.timeout(timeoutMs)
  const composed = signal ? AbortSignal.any([signal, timeout]) : timeout
  return new Promise((resolve, reject) => {
    if (composed.aborted) {
      onTimeout()
      reject(new Error('dsh-rtk: rtk rewrite aborted'))
      return
    }
    const onAbort = () => {
      onTimeout()
      reject(new Error('dsh-rtk: rtk rewrite aborted'))
    }
    composed.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        composed.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (err) => {
        composed.removeEventListener('abort', onAbort)
        reject(err)
      }
    )
  })
}

/**
 * Run `rtk rewrite` via the subprocess service when available, else through
 * the shell service. Never throws: any failure resolves to `null`.
 *
 * @param {{ shell?: object, subprocess?: object }} rt resolved runtime services
 * @param {string} command
 * @param {{ workdir?: string, signal?: AbortSignal, timeoutMs?: number, dshEnv?: Record<string, string> }} [options]
 * @returns {Promise<{ rewritten: string | null, exitCode: number | null, message: string } | null>}
 */
export async function runRtkRewrite(rt, command, options = {}) {
  const { workdir, signal, timeoutMs = 4000, dshEnv = {} } = options

  const cached = cacheGet(command)
  if (cached) return cached

  let outcome = null

  // The raw subprocess seam is the primary path: argv is never
  // shell-interpreted and rtk's native exit codes survive. The shell seam
  // collapses every non-zero exit code to 1 on Windows PowerShell
  // (`pwsh -Command` without `exit $LASTEXITCODE`), so rtk's exit 3 ("ask",
  // e.g. `git status`) reads as 1 ("no rewrite") and exit 2 ("deny") turns
  // into a silent pass-through. Keep it only as a fallback for hosts without
  // a subprocess service.
  const subprocess = rt?.subprocess
  if (subprocess?.spawn) {
    outcome = await rewriteViaSubprocess(subprocess, command, { workdir, signal, timeoutMs, dshEnv })
  }
  if (!outcome && rt?.shell?.resolve) {
    outcome = await rewriteViaShell(rt.shell, command, { workdir, signal, timeoutMs, dshEnv })
  }

  // rtk's decision for a given command text is stable, so cache every
  // completed call (0/1/2/3 alike). Failures stay uncached and retry.
  if (outcome) cachePut(command, outcome)
  return outcome
}

async function rewriteViaSubprocess(subprocess, command, { workdir, signal, timeoutMs, dshEnv }) {
  if (!subprocess?.spawn) return null
  let handle
  try {
    handle = subprocess.spawn({
      argv: ['rtk', 'rewrite', command],
      cwd: workdir || process.cwd(),
      stdio: {
        stdin: 'ignore',
        stdout: { maxBytes: 64 * 1024, spill: { maxBytes: 1024 * 1024 } },
        stderr: { maxBytes: 64 * 1024, spill: { maxBytes: 1024 * 1024 } }
      },
      graceMs: 2000,
      ...(signal ? { signal } : {}),
      // `undefined` is a documented tombstone that removes the ambient entry
      // from the child; every other entry is deliberately forwarded.
      env: { ...dshEnv, RTK_REWRITE_HOST: undefined }
    })
    const done = await raceAbort(
      handle.done,
      signal,
      timeoutMs,
      () => {
        try {
          handle.terminate?.()
        } catch {}
      }
    )
    const text = handle.collected?.stdout?.readFrom?.(0)?.text?.trim() ?? ''
    const stderr = handle.collected?.stderr?.readFrom?.(0)?.text?.trim() ?? ''
    const exitCode = typeof done?.exitCode === 'number' ? done.exitCode : null
    return { rewritten: text || null, exitCode, message: stderr }
  } catch {
    return null
  }
}

async function rewriteViaShell(shell, command, { workdir, signal, timeoutMs, dshEnv }) {
  if (!shell?.resolve) return null
  try {
    // RTK_REWRITE_HOST flips `rtk rewrite` exit-code semantics (e.g. `3` → `0`
    // for the openclaw host). dshEnv merges last on this seam and cannot be
    // tombstoned, so drop a leaked entry from the managed bag and neutralize
    // any ambient value with an empty override.
    const managedEnv = dshEnv ? { ...dshEnv } : undefined
    if (managedEnv) delete managedEnv.RTK_REWRITE_HOST
    const result = await runShellForeground(shell, {
      command: `rtk rewrite ${quotePowerShellArg(command)}`,
      ...(workdir !== undefined ? { workdir } : {}),
      timeoutMs,
      onExpiry: 'kill',
      ...(managedEnv ? { dshEnv: managedEnv } : {}),
      env: { RTK_REWRITE_HOST: '' },
      ...(signal ? { signal } : {})
    })
    const text = result.stdout?.text?.trim() ?? ''
    const stderr = result.stderr?.text?.trim() ?? ''
    const exitCode = typeof result.exitCode === 'number' ? result.exitCode : null
    return { rewritten: text || null, exitCode, message: stderr }
  } catch {
    return null
  }
}

/**
 * Resolve the final command to execute inside our own tools:
 * - already `rtk ...` → unchanged;
 * - exit 2 with a message → throw (deny);
 * - any rewrite output (exit 0/3) → use it;
 * - everything else (no rtk / exit 1 / failure) → the original command.
 *
 * @param {{ shell?: object, subprocess?: object }} rt
 * @param {string} command
 * @param {{ workdir?: string, signal?: AbortSignal, timeoutMs?: number, dshEnv?: Record<string, string> }} [options]
 * @returns {Promise<string>}
 */
export async function resolveRtkCommand(rt, command, options = {}) {
  const trimmed = command.trim()
  if (/^rtk\s/i.test(trimmed)) return trimmed

  const outcome = await runRtkRewrite(rt, trimmed, options)
  if (outcome?.exitCode === 2 && outcome.message && outcome.message.trim().length > 0) {
    throw new Error(`[dsh-rtk] blocked by rtk pipeline rule: ${outcome.message.trim()}`)
  }
  const applicable =
    outcome && (outcome.exitCode === 0 || outcome.exitCode === 3 || outcome.exitCode == null)
  if (!applicable || !outcome.rewritten) return trimmed
  if (options.semanticGuard !== false && !verifyRewrite(trimmed, outcome.rewritten).ok) return trimmed
  return outcome.rewritten
}
