import { existsSync, statSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { verifyRewrite } from './verify.js'
import { bumpMetric, recordDuration } from './metrics.js'

/** Bash/PowerShell marker for the per-command RTK escape hatch. */
export const RTK_DISABLED_PREFIX = /^RTK_DISABLED\s*=/

/** User-facing message for `rtk_stats` when no writable history DB exists. */
export const RTK_DB_UNAVAILABLE_MESSAGE =
  'dsh-rtk: no writable RTK history DB (checked RTK_DB_PATH, DSH_HOME, TEMP, TMP); ' +
  'rtk statistics are unavailable in this sandbox.'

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
 * Quote a single argument for a POSIX shell (`bash -c ...`) command string.
 * Unlike PowerShell's `''` doubling, bash escapes an embedded single quote as
 * `'\''` — using PowerShell quoting on a bash shell seam silently drops quotes.
 *
 * @param {string} arg
 * @returns {string}
 */
export function quoteBashArg(arg) {
  return `'${String(arg).replace(/'/g, "'\\''")}'`
}

/**
 * Quote a single argument for the active shell dialect (`bash` vs `pwsh`).
 *
 * @param {object} shell
 * @param {string} arg
 * @returns {string}
 */
export function quoteShellArg(shell, arg) {
  return isBashShell(shell) ? quoteBashArg(arg) : quotePowerShellArg(arg)
}

/**
 * True when the shell executor runs a POSIX/bash dialect rather than PowerShell.
 *
 * @param {object} shell
 * @returns {boolean}
 */
export function isBashShell(shell) {
  const dialect = shell?.program?.dialect
  if (typeof dialect === 'string' && dialect.length > 0) return dialect !== 'pwsh'
  const executable = shell?.program?.executable
  return typeof executable === 'string' && /(?:bash|zsh|sh)(?:\.exe)?$/i.test(executable)
}

/**
 * Resolve an optional runtime service (lazy getter or value).
 * `subprocess` and `workingDirectory` are deliberately NOT in the plugin's
 * `inject` list so hosts without them (or late registration) never stall apply.
 */
export function resolveService(source) {
  try {
    return typeof source === 'function' ? source() : source
  } catch {
    return undefined
  }
}

/**
 * Resolve the subprocess seam service (lazy fallback when it registered after apply).
 */
export function resolveSubprocess(rt) {
  if (rt?.subprocess && typeof rt.subprocess.spawn === 'function') return rt.subprocess
  const lazy = resolveService(rt?.getSubprocess)
  return lazy && typeof lazy.spawn === 'function' ? lazy : undefined
}

/**
 * Resolve the sandbox policy for one execution, mirroring
 * `@deepseek-ai/dsh-tool-pwsh`:
 *   service.resolve(exec.agent === undefined ? {} : { session })
 *
 * Everything is optional: hosts and unit-test mocks without a `sandboxPolicy`
 * service yield `undefined`, and callers then omit the request field entirely.
 * Never throws — a policy lookup failure must not break a tool.
 *
 * @param {(() => object | undefined) | object | undefined} source lazy getter or service
 * @param {{ agent?: { session?: object } } | undefined} exec
 * @returns {object | undefined}
 */
export function resolveSandboxPolicy(source, exec) {
  try {
    const service = typeof source === 'function' ? source() : source
    if (!service || typeof service.resolve !== 'function') return undefined
    const session = exec?.agent?.session
    return service.resolve(session === undefined ? {} : { session }) ?? undefined
  } catch {
    return undefined
  }
}

function psDbCandidates() {
  return [
    // 0. Respect an explicit RTK_DB_PATH from the user or the host.
    '$(if ($env:RTK_DB_PATH) { $env:RTK_DB_PATH })',
    // 1. DSH_HOME — the normal location when the host grants write access.
    quotePowerShellArg(rtkDbPath()),
    // 2/3. The child process TEMP/TMP. Inside a sandbox these point at the
    // session-private writable directory; the host's ambient temp never does.
    // Join-Path is guarded: a bogus drive in TEMP/TMP must not abort the
    // whole candidate list (or leak an error record) while DSH_HOME is fine.
    "$(if ($env:TEMP) { try { Join-Path $env:TEMP 'rtk-history.db' } catch { } })",
    "$(if ($env:TMP) { try { Join-Path $env:TMP 'rtk-history.db' } catch { } })"
  ]
}

/**
 * PowerShell probe that picks the first writable candidate for the RTK
 * history DB. Sandboxed pwsh runs in ConstrainedLanguage, where every .NET
 * method call throws, so this uses cmdlets only and never opens the target
 * DB (`OpenOrCreate` on a 0-byte file is exactly the SQLite error 14 case).
 *
 * A probe file in the target directory proves SQLite can create its DB and
 * journal files there without truncating an existing DB.
 */
function psDbPrelude() {
  return [
    '$__dshrtk_prev_eap = $ErrorActionPreference',
    '$__dshrtk_ok = $false',
    '$__dshrtk_cands = @()',
    'try {',
    // Silence the error stream while probing: a denied candidate is expected
    // here, and a sandboxed pwsh would otherwise leak `InvalidOperation` lines
    // from the blocked call into the user-visible command output.
    "$ErrorActionPreference = 'SilentlyContinue'",
    `$__dshrtk_cands = @(${psDbCandidates().join(', ')}) | Where-Object { $_ } | Select-Object -Unique`,
    'foreach ($__dshrtk_db in $__dshrtk_cands) {',
    '$__dshrtk_dir = Split-Path -Parent $__dshrtk_db',
    'if (-not $__dshrtk_dir) { continue }',
    // Writability is decided by observing the filesystem, not by catching a
    // terminating error: every risky call is silenced and re-checked.
    'if (-not (Test-Path -LiteralPath $__dshrtk_dir)) { New-Item -ItemType Directory -Force -Path $__dshrtk_dir 2>$null | Out-Null }',
    'if (-not (Test-Path -LiteralPath $__dshrtk_dir)) { continue }',
    "$__dshrtk_probe = Join-Path $__dshrtk_dir ('.dsh-rtk-probe-' + $PID)",
    "Set-Content -LiteralPath $__dshrtk_probe -Value '' 2>$null",
    'if (-not (Test-Path -LiteralPath $__dshrtk_probe)) { continue }',
    'Remove-Item -LiteralPath $__dshrtk_probe -Force 2>$null',
    'if (Test-Path -LiteralPath $__dshrtk_db) { if ((Get-Item -LiteralPath $__dshrtk_db).IsReadOnly) { continue } }',
    '$env:RTK_DB_PATH = $__dshrtk_db',
    '$__dshrtk_ok = $true',
    'break',
    '}',
    '} catch { } finally {',
    '$ErrorActionPreference = $__dshrtk_prev_eap',
    '}',
    'if (-not $__dshrtk_ok) { Remove-Item Env:\\RTK_DB_PATH -ErrorAction SilentlyContinue }'
  ].join('; ')
}

/**
 * Prefix a PowerShell command with an `RTK_DB_PATH` redirect. The candidate
 * order is `RTK_DB_PATH` → `DSH_HOME/storages` → child `TEMP` → child `TMP`.
 *
 * `strict` is for `rtk_stats`: when no candidate is writable it prints a
 * readable message and exits 1 instead of letting rtk surface the raw
 * "Error code 14". Non-strict callers unset RTK_DB_PATH and still run the
 * command, so tracking degrades silently and execution never blocks.
 *
 * @param {string} command
 * @param {{ strict?: boolean }} [options]
 * @returns {string}
 */
export function withRtkDbEnv(command, options = {}) {
  const prelude = psDbPrelude()
  if (options.strict !== true) return `${prelude}; ${command}`
  return (
    `${prelude}; if (-not $__dshrtk_ok) { Write-Output ${quotePowerShellArg(RTK_DB_UNAVAILABLE_MESSAGE)}; exit 1 }; ` +
    command
  )
}

/**
 * Prefix a bash-style command with `RTK_DB_PATH` using bash env-prefix
 * syntax. Applies only to a single plain `rtk ...` invocation: compound
 * commands would leave later segments untracked, so they keep rtk's default
 * DB location (analytics degrade, execution never breaks).
 *
 * Deliberately unchanged: probing writability on the bash side would need a
 * compound `mkdir/test` command, which breaks the single-env-prefix contract
 * and the never-block rule. rtk itself degrades safely when the DB is not
 * writable, so the shell-side probe stays PowerShell-only.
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

function bashRtkDbPrelude() {
  const defaultDb = rtkDbPath().replace(/\\/g, '/')
  const loopBody = [
    '[ -n "$__dshrtk_db" ] || continue',
    '__dshrtk_dir=$(dirname "$__dshrtk_db" 2>/dev/null) || continue',
    '[ -n "$__dshrtk_dir" ] || continue',
    'mkdir -p "$__dshrtk_dir" 2>/dev/null || continue',
    '__dshrtk_probe="$__dshrtk_dir/.dsh-rtk-probe-$$"',
    '(: > "$__dshrtk_probe") 2>/dev/null || continue',
    'rm -f "$__dshrtk_probe" 2>/dev/null || true',
    'if [ -e "$__dshrtk_db" ] && [ ! -w "$__dshrtk_db" ]; then continue; fi',
    'export RTK_DB_PATH="$__dshrtk_db"',
    '__dshrtk_ok=1',
    'break'
  ].join('; ')
  return [
    'unset __dshrtk_rc',
    '__dshrtk_ok=0',
    '__dshrtk_had_db=0',
    '__dshrtk_prev_db=',
    'if [ "${RTK_DB_PATH+x}" = x ]; then __dshrtk_had_db=1; __dshrtk_prev_db=$RTK_DB_PATH; fi',
    `for __dshrtk_db in "\${RTK_DB_PATH:-}" ${quoteBashArg(defaultDb)} "\${TMPDIR:-/tmp}/rtk-history.db"; do ${loopBody}; done`,
    'if [ "$__dshrtk_ok" -ne 1 ]; then unset RTK_DB_PATH; fi'
  ].join('; ')
}

/**
 * Wrap a bash command with `RTK_DB_PATH` probing and restore the caller's
 * environment afterwards. The main command runs in the CURRENT shell (never a
 * subshell) so `cd` persists in a resident bash; on `strict` failure the
 * unavailability message is printed and `__dshrtk_rc=1` is recorded without
 * calling top-level `exit`, which would kill the host's persistent shell.
 * The final `(exit "$__dshrtk_rc")` is a subshell so only the wrapper's status
 * is set, never the parent shell's.
 *
 * @param {string} command
 * @param {{ strict?: boolean }} [options]
 * @returns {string}
 */
function bashRtkDbWrapper(command, { strict = false } = {}) {
  const runMain = `${command}\n__dshrtk_rc=$?`
  const body = strict
    ? `if [ "$__dshrtk_ok" -eq 1 ]; then ${runMain}; else printf '%s\\n' ${quoteBashArg(RTK_DB_UNAVAILABLE_MESSAGE)}; __dshrtk_rc=1; fi`
    : runMain
  return [
    bashRtkDbPrelude(),
    body,
    'if [ "$__dshrtk_had_db" -eq 1 ]; then export RTK_DB_PATH="$__dshrtk_prev_db"; else unset RTK_DB_PATH; fi',
    'unset __dshrtk_ok __dshrtk_db __dshrtk_dir __dshrtk_probe __dshrtk_prev_db __dshrtk_had_db',
    '(exit "$__dshrtk_rc")'
  ].join('; ')
}

/**
 * Prefix a command with `RTK_DB_PATH` redirection matching the active shell
 * dialect. PowerShell uses `withRtkDbEnv`; POSIX/bash uses either a single env
 * prefix (non-strict plain `rtk ...` command) or a POSIX probe wrapper that
 * restores the environment and never calls top-level `exit`.
 *
 * @param {object} shell
 * @param {string} command
 * @param {{ strict?: boolean }} [options]
 * @returns {string}
 */
export function withRtkDbEnvForShell(shell, command, options = {}) {
  if (!isBashShell(shell)) return withRtkDbEnv(command, options)
  if (options.strict !== true) {
    const trimmed = command.trim()
    if (/^rtk\s/i.test(trimmed) && !/[\r\n|;&><]/.test(trimmed)) {
      return withRtkDbEnvBash(command)
    }
  }
  return bashRtkDbWrapper(command, options)
}

/**
 * Resolve the effective working directory for a call:
 * - `args.workdir` (preferred) or `args.cwd`, relative to the session cwd
 *   (`exec.agent.session.header.cwd`, falling back to `process.cwd()`);
 * - absolute paths stay as given (normalized);
 * - omitted → the session cwd itself.
 *
 * Shared by pre-execute, shadowed pwsh, dedicated tools and post-execute so
 * project-local `.claude/settings.json` rules and post-execute cwd always agree.
 *
 * @param {{ workdir?: unknown, cwd?: unknown } | undefined} args
 * @param {{ agent?: { session?: { header?: { cwd?: string } } } } | undefined} exec
 * @returns {string}
 */
function sessionBaseCwd(exec, workingDirectory) {
  const session = exec?.agent?.session
  if (session) {
    const wd = resolveService(workingDirectory)
    if (wd && typeof wd.get === 'function') {
      try {
        const current = wd.get(session)
        if (typeof current === 'string' && current.trim() !== '') return current
      } catch {}
    }
    const headerCwd = session.header?.cwd
    if (typeof headerCwd === 'string' && headerCwd.trim() !== '') return headerCwd
  }
  return process.cwd()
}

/**
 * Async base cwd matching stock `pwsh` and `ops_bash` execution: prefer
 * `workingDirectory.ensure(agent, signal)` (which also recovers from a deleted
 * directory) and fall back to `get`/`header.cwd` on any failure. Never throws.
 */
export async function resolveSessionBaseCwd(exec, workingDirectory, signal) {
  const session = exec?.agent?.session
  if (exec?.agent && session) {
    const wd = resolveService(workingDirectory)
    if (wd && typeof wd.ensure === 'function') {
      try {
        const ensured = await wd.ensure(exec.agent, signal)
        if (typeof ensured === 'string' && ensured.trim() !== '') return ensured
      } catch {}
    }
  }
  return sessionBaseCwd(exec, workingDirectory)
}

/**
 * Resolve the effective working directory for a call:
 * - `args.workdir` (preferred) or `args.cwd`, relative to the session cwd
 *   (`workingDirectory.get(session)` first, then `session.header.cwd`, then
 *   `process.cwd()`);
 * - absolute paths stay as given (normalized);
 * - omitted → the session cwd itself.
 *
 * @param {{ workdir?: unknown, cwd?: unknown } | undefined} args
 * @param {{ agent?: { session?: { header?: { cwd?: string } } } | undefined} } exec
 * @param {object | (() => object)} [workingDirectory]
 * @returns {string}
 */
export function resolveCommandWorkdir(args, exec, workingDirectory) {
  const base = sessionBaseCwd(exec, workingDirectory)
  const raw =
    args && typeof args.workdir === 'string' && args.workdir.trim() !== ''
      ? args.workdir
      : args && typeof args.cwd === 'string' && args.cwd.trim() !== ''
        ? args.cwd
        : undefined
  if (raw === undefined) return resolve(base)
  return isAbsolute(raw) ? resolve(raw) : resolve(base, raw)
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
 *
 * There is deliberately NO cross-call decision cache: rtk reads project-local
 * permission rules from `cwd` (`.claude/settings.json`) and those rules can
 * change on disk between two identical commands. A command-keyed cache served
 * project A's allow to project B and kept serving stale allow after a rule was
 * edited to deny.
 */

/**
 * Race a probe promise against an internal timeout and the caller's external
 * signal. External cancellation and timeout have different causes, metrics and
 * recovery rules, so they MUST NOT be merged into one AbortSignal.any:
 * - timeout: `onTimeout()` -> `state.timedOut = true`
 * - caller abort: `onCancel()` -> `state.cancelled = true`
 * Both terminate the child immediately and neither falls back to a shell probe.
 */
function raceAbort(promise, signal, timeoutMs, handlers) {
  return new Promise((resolve, reject) => {
    let settled = false
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener?.('abort', onAbort)
      fn(value)
    }
    const timer = setTimeout(() => {
      if (settled) return
      try {
        handlers.onTimeout()
      } catch {}
      finish(reject, new Error('dsh-rtk: rtk rewrite timed out'))
    }, timeoutMs)
    timer.unref?.()
    const onAbort = () => {
      if (settled) return
      try {
        handlers.onCancel()
      } catch {}
      finish(reject, new Error('dsh-rtk: rtk rewrite cancelled'))
    }
    if (signal?.aborted) {
      onAbort()
      return
    }
    signal?.addEventListener?.('abort', onAbort, { once: true })
    promise.then(
      (value) => finish(resolve, value),
      (err) => finish(reject, err)
    )
  })
}

function isExistingDirectory(target) {
  try {
    return existsSync(target) && statSync(target).isDirectory()
  } catch {
    return false
  }
}

function isEnoentError(err) {
  if (err && typeof err === 'object' && err.code === 'ENOENT') return true
  const msg = err instanceof Error ? err.message : String(err ?? '')
  return /\bENOENT\b/i.test(msg)
}

/**
 * Run `rtk rewrite` via the subprocess service when available, else through
 * the shell service. Never throws: any failure resolves to `null`.
 *
 * @param {{ shell?: object, subprocess?: object, getSubprocess?: () => object }} rt resolved runtime services
 * @param {string} command
 * @param {{ workdir?: string, signal?: AbortSignal, timeoutMs?: number, dshEnv?: Record<string, string>, sandboxPolicy?: object, metrics?: object }} [options]
 * @returns {Promise<{ rewritten: string | null, exitCode: number | null, message: string } | null>}
 */
export async function runRtkRewrite(rt, command, options = {}) {
  const { workdir, signal, timeoutMs = 4000, dshEnv = {}, sandboxPolicy, metrics, hookAudit = false } = options
  const startedAt = Date.now()
  const state = { lastFailure: 'unavailable', timedOut: false, cancelled: false, skipShellFallback: false }

  if (signal?.aborted) {
    state.cancelled = true
    if (metrics) bumpMetric(metrics, 'cancelled')
    return null
  }

  let outcome = null

  // The raw subprocess seam is the primary path: argv is never
  // shell-interpreted and rtk's native exit codes survive. `--` keeps a
  // leading `--help`/`-V` command from being parsed as an rtk flag. The shell
  // seam collapses every non-zero exit code to 1 on Windows PowerShell
  // (`pwsh -Command` without `exit $LASTEXITCODE`), so rtk's exit 3 ("ask",
  // e.g. `git status`) reads as 1 ("no rewrite") and exit 2 ("deny") turns
  // into a silent pass-through. Keep it only as a fallback for hosts without
  // a subprocess service (or when the service itself throws, not when rtk is
  // simply absent — a missing binary fails identically on the shell seam and
  // costs a 0.45-0.64s cold pwsh start on every command).
  const subprocess = resolveSubprocess(rt)
  if (subprocess?.spawn) {
    outcome = await rewriteViaSubprocess(subprocess, command, { workdir, signal, timeoutMs, dshEnv, hookAudit }, state)
  }
  if (!outcome && !state.timedOut && !state.cancelled && !state.skipShellFallback && !signal?.aborted && rt?.shell?.resolve) {
    outcome = await rewriteViaShell(rt.shell, command, {
      workdir,
      signal,
      timeoutMs,
      dshEnv,
      sandboxPolicy,
      hookAudit
    }, state)
  }

  if (metrics) {
    if (state.cancelled) {
      bumpMetric(metrics, 'cancelled')
    } else {
      bumpMetric(metrics, 'probes')
      recordDuration(metrics, 'probeMs', Date.now() - startedAt)
      if (!outcome) bumpMetric(metrics, state.lastFailure === 'timeouts' ? 'timeouts' : state.lastFailure)
    }
  }
  return outcome
}

async function rewriteViaSubprocess(subprocess, command, { workdir, signal, timeoutMs, dshEnv, hookAudit }, state) {
  if (!subprocess?.spawn) return null
  const cwd = workdir || process.cwd()
  const terminate = () => {
    try {
      subprocessHandle?.terminate?.()
    } catch {}
  }
  let subprocessHandle
  try {
    subprocessHandle = subprocess.spawn({
      argv: ['rtk', 'rewrite', '--', command],
      cwd,
      stdio: {
        stdin: 'ignore',
        stdout: { maxBytes: 64 * 1024, spill: { maxBytes: 1024 * 1024 } },
        stderr: { maxBytes: 64 * 1024, spill: { maxBytes: 1024 * 1024 } }
      },
      graceMs: 2000,
      ...(signal ? { signal } : {}),
      // `undefined` is a documented tombstone that removes the ambient entry
      // from the child; every other entry is deliberately forwarded.
      env: { ...dshEnv, ...(hookAudit ? { RTK_HOOK_AUDIT: '1' } : {}), RTK_REWRITE_HOST: undefined }
    })
    const done = await raceAbort(subprocessHandle.done, signal, timeoutMs, {
      onTimeout: () => {
        state.timedOut = true
        terminate()
      },
      onCancel: () => {
        state.cancelled = true
        terminate()
      }
    })
    const text = subprocessHandle.collected?.stdout?.readFrom?.(0)?.text?.trim() ?? ''
    const stderr = subprocessHandle.collected?.stderr?.readFrom?.(0)?.text?.trim() ?? ''
    const exitCode = typeof done?.exitCode === 'number' ? done.exitCode : null
    // Some subprocess seams resolve `done` with `exitCode: null` instead of
    // rejecting when spawning the binary itself fails (e.g. ENOENT).
    if (exitCode === null && !done?.signal && /\bENOENT\b/.test(stderr)) {
      classifyEnoent(cwd, state)
      return null
    }
    return { rewritten: text || null, exitCode, message: stderr }
  } catch (err) {
    if (state.timedOut) state.lastFailure = 'timeouts'
    else if (state.cancelled || signal?.aborted) state.cancelled = true
    else if (isEnoentError(err)) classifyEnoent(cwd, state)
    else state.lastFailure = 'errors'
    return null
  }
}

/**
 * DSH's Windows spawn runner maps both a missing executable and a nonexistent
 * `cwd` to `{ code: 'ENOENT', message: 'spawn rtk ENOENT' }`, so the error
 * itself cannot tell them apart — check the directory on disk.
 * - missing `rtk` binary (cwd exists): unavailable, skip shell fallback (the
 *   binary is missing there too; cold pwsh would only burn 0.45-0.64s).
 * - missing `cwd`: errors, skip shell fallback too (running the probe in a
 *   different directory would evaluate the wrong project's rules).
 */
function classifyEnoent(cwd, state) {
  state.skipShellFallback = true
  state.lastFailure = isExistingDirectory(cwd) ? 'unavailable' : 'errors'
}

async function rewriteViaShell(shell, command, { workdir, signal, timeoutMs, dshEnv, sandboxPolicy, hookAudit }, state) {
  if (!shell?.resolve) return null
  try {
    // RTK_REWRITE_HOST flips `rtk rewrite` exit-code semantics (e.g. `3` → `0`
    // for the openclaw host). dshEnv merges last on this seam and cannot be
    // tombstoned, so drop a leaked entry from the managed bag and neutralize
    // any ambient value with an empty override.
    const managedEnv = dshEnv ? { ...dshEnv } : undefined
    if (managedEnv) delete managedEnv.RTK_REWRITE_HOST
    const quoted = isBashShell(shell) ? quoteBashArg(command) : quotePowerShellArg(command)
    const result = await runShellForeground(shell, {
      command: `rtk rewrite -- ${quoted}`,
      ...(workdir !== undefined ? { workdir } : {}),
      timeoutMs,
      onExpiry: 'kill',
      ...(managedEnv ? { dshEnv: managedEnv } : {}),
      env: { RTK_REWRITE_HOST: '', ...(hookAudit ? { RTK_HOOK_AUDIT: '1' } : {}) },
      ...(sandboxPolicy ? { sandboxPolicy } : {}),
      ...(signal ? { signal } : {})
    })
    if (signal?.aborted || result?.aborted === true) {
      if (state) state.cancelled = true
      return null
    }
    if (result?.timedOut === true) {
      if (state) state.lastFailure = 'timeouts'
      return null
    }
    const text = result.stdout?.text?.trim() ?? ''
    const stderr = result.stderr?.text?.trim() ?? ''
    const exitCode = typeof result.exitCode === 'number' ? result.exitCode : null
    return { rewritten: text || null, exitCode, message: stderr }
  } catch (err) {
    if (state && state.cancelled) return null
    if (state && signal?.aborted) {
      state.cancelled = true
      return null
    }
    if (state && !state.timedOut) {
      const msg = err instanceof Error ? err.message : ''
      state.lastFailure = /timeout|timed out|expired/i.test(msg) ? 'timeouts' : 'errors'
    }
    return null
  }
}

/**
 * Single rewrite decision shared by the pre-execute waterfall and the
 * RTK-aware pwsh shadow so both honor the exact same rules and settings:
 * `timeoutMs`, `maxCommandChars`, `askPolicy`, `semanticGuard`, `dbRedirect`
 * (applied by callers per shell dialect), escape hatches and already-rtk.
 *
 * Never throws except returning `{ action: 'deny', message }` for exit 2 with
 * a pipeline message; callers decide how to surface a deny (hook throws to
 * block the tool call, pwsh execute throws to reject the tool promise).
 *
 * @param {{ shell?: object, subprocess?: object }} rt
 * @param {string} command
 * @param {{
 *   workdir?: string, signal?: AbortSignal, timeoutMs?: number, maxCommandChars?: number,
 *   askPolicy?: 'allow' | 'block', semanticGuard?: boolean,
 *   dshEnv?: Record<string, string>, sandboxPolicy?: object, metrics?: object
 * }} [options]
 * @returns {Promise<
 *   | { action: 'none' | 'rewrite' | 'fallback', command: string, reason?: string, info?: object }
 *   | { action: 'deny', message: string, command: string }
 * >}
 */
export async function decideCommandRewrite(rt, command, options = {}) {
  const raw = typeof command === 'string' ? command : ''
  const trimmed = raw.trim()
  const maxChars = options.maxCommandChars ?? 16384
  if (
    trimmed.length === 0 ||
    trimmed.length > maxChars ||
    RTK_DISABLED_PREFIX.test(trimmed) ||
    /^rtk\s/i.test(trimmed)
  ) {
    return { action: 'none', command: raw }
  }

  const outcome = await runRtkRewrite(rt, trimmed, options)
  if (!outcome) return { action: 'none', command: trimmed }

  const { metrics } = options
  if (outcome.exitCode === 2) {
    const message = typeof outcome.message === 'string' ? outcome.message.trim() : ''
    if (metrics) bumpMetric(metrics, 'denied')
    if (message) return { action: 'deny', message, command: trimmed }
    // Exit 2 without a message is a permission deny with no rtk pipeline
    // message; defer to the host's own permission system (run verbatim).
    return { action: 'none', command: trimmed }
  }
  if (outcome.exitCode === 3 && options.askPolicy === 'block') {
    if (metrics) bumpMetric(metrics, 'askBlocked')
    return { action: 'none', command: trimmed }
  }

  const applicable =
    outcome.exitCode === 0 || outcome.exitCode === 3
  const rewritten = outcome.rewritten
  if (!applicable || !rewritten || rewritten === trimmed) {
    if (metrics) bumpMetric(metrics, 'noRewrite')
    return { action: 'none', command: trimmed }
  }

  if (metrics) bumpMetric(metrics, 'proposals')
  if (options.semanticGuard !== false) {
    const verdict = verifyRewrite(trimmed, rewritten)
    if (!verdict.ok) {
      if (metrics) bumpMetric(metrics, 'semanticFallbacks')
      return {
        action: 'fallback',
        command: trimmed,
        reason: verdict.reason,
        info: { from: trimmed, to: trimmed, fallback: true, reason: verdict.reason }
      }
    }
  }

  if (metrics) bumpMetric(metrics, 'rewritten')
  return {
    action: 'rewrite',
    command: rewritten,
    info: { from: trimmed, to: rewritten }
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
  const decision = await decideCommandRewrite(rt, command, options)
  if (decision.action === 'deny') {
    throw new Error(`[dsh-rtk] blocked by rtk pipeline rule: ${decision.message}`)
  }
  return decision.command
}
