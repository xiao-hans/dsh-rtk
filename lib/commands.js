import { existsSync, mkdirSync, openSync, closeSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { formatMetricsText, snapshotMetrics } from './metrics.js'
import { RECALL_DEFAULT_MAX_LINES, RECALL_UNAVAILABLE_MESSAGE, buildRtkRecallCommand } from './recall-tool.js'
import {
  RTK_DB_UNAVAILABLE_MESSAGE,
  isBashShell,
  quoteShellArg,
  resolveCommandWorkdir,
  resolveSandboxPolicy,
  resolveSubprocess,
  rtkDbPath,
  runShellForeground,
  withRtkDbEnvForShell
} from './rewrite.js'

const USAGE = 'Usage: /rtk [stats | stats gain | off | auto | rewrite | doctor | recall <hash> | recall --list]'

/**
 * Pure parser for `/rtk <rawInput>`.
 *
 * @param {unknown} rawInput
 * @returns
 *   | { kind: 'stats-plugin' }
 *   | { kind: 'stats-gain' }
 *   | { kind: 'mode', mode: 'auto' | 'rewrite' | 'off' }
 *   | { kind: 'doctor' }
 *   | { kind: 'recall', args: { list?: boolean, hash?: string } }
 *   | { kind: 'invalid' }
 */
export function parseRtkSlashInput(rawInput) {
  const text = typeof rawInput === 'string' ? rawInput.trim() : ''
  if (text === '' || text === 'stats' || text === 'stats plugin') {
    return { kind: 'stats-plugin' }
  }
  if (text === 'stats gain') return { kind: 'stats-gain' }
  if (text === 'off' || text === 'auto' || text === 'rewrite') {
    return { kind: 'mode', mode: text }
  }
  if (text === 'doctor') return { kind: 'doctor' }
  if (text === 'recall --list' || text === 'recall list') {
    return { kind: 'recall', args: { list: true } }
  }
  const recallMatch = /^recall\s+(\S+)$/.exec(text)
  if (recallMatch) {
    return { kind: 'recall', args: { hash: recallMatch[1] } }
  }
  return { kind: 'invalid' }
}

function capLines(text, maxLines) {
  const lines = String(text ?? '').split('\n')
  if (lines.at(-1) === '') lines.pop()
  if (lines.length <= maxLines) return { text: String(text ?? '').trimEnd(), capped: false }
  return { text: `${lines.slice(0, maxLines).join('\n')}\n[dsh-rtk: truncated to ${maxLines} lines]`, capped: true }
}

function checkDbWritable(env) {
  const resolved = resolveWritableRtkDbPath(env)
  if (resolved) {
    return { path: resolved, writable: true, detail: 'writable' }
  }
  const primary = env?.RTK_DB_PATH || (env?.DSH_HOME ? join(env.DSH_HOME, 'storages', 'rtk-history.db') : rtkDbPath())
  return {
    path: primary,
    writable: false,
    detail: 'no writable candidate (checked RTK_DB_PATH, DSH_HOME, TEMP, TMP)'
  }
}

function writableCandidate(dbPath) {
  if (!dbPath) return undefined
  const dir = dirname(dbPath)
  try {
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    if (!existsSync(dir)) return undefined
    const probe = join(dir, `.dsh-rtk-probe-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`)
    try {
      writeFileSync(probe, '')
      if (!existsSync(probe)) return undefined
    } finally {
      try {
        if (existsSync(probe)) unlinkSync(probe)
      } catch {}
    }
    if (existsSync(dbPath)) {
      // Mirrors the PowerShell prelude's IsReadOnly check without opening or
      // truncating an existing DB.
      try {
        const fd = openSync(dbPath, 'r+')
        closeSync(fd)
      } catch {
        return undefined
      }
    }
    return dbPath
  } catch {
    return undefined
  }
}

/** Pick the first writable RTK DB candidate in the same order as the DB prelude. */
function resolveWritableRtkDbPath(env) {
  const tempDir = env?.TEMP || process.env.TEMP
  const tmpDir = env?.TMP || process.env.TMP
  const candidates = [
    env?.RTK_DB_PATH || process.env.RTK_DB_PATH,
    env?.DSH_HOME ? join(env.DSH_HOME, 'storages', 'rtk-history.db') : rtkDbPath(),
    tempDir ? join(tempDir, 'rtk-history.db') : undefined,
    tmpDir ? join(tmpDir, 'rtk-history.db') : undefined
  ]
  for (const candidate of candidates) {
    const writable = writableCandidate(candidate)
    if (writable) return writable
  }
  return undefined
}

async function runRtkReadonly(services, argv, { workdir, signal, timeoutMs = 4000, invocation, strictDb = false } = {}) {
  let dshEnv = {}
  try {
    dshEnv = services?.shellEnv?.collect?.(invocation) ?? {}
  } catch {}

  const subprocess = resolveSubprocess(services)
  if (subprocess?.spawn) {
    const dbPath = resolveWritableRtkDbPath(dshEnv)
    if (!dbPath && strictDb) {
      return { exitCode: 1, stdout: RTK_DB_UNAVAILABLE_MESSAGE, stderr: '', timedOut: false, aborted: false }
    }
    const handle = subprocess.spawn({
      argv,
      cwd: workdir || process.cwd(),
      stdio: {
        stdin: 'ignore',
        stdout: { maxBytes: 128 * 1024 },
        stderr: { maxBytes: 64 * 1024 }
      },
      graceMs: 1500,
      env: {
        ...dshEnv,
        RTK_REWRITE_HOST: undefined,
        RTK_DB_PATH: dbPath
      },
      ...(signal ? { signal } : {})
    })
    let timer
    let onAbort
    const expired = new Promise((resolve) => {
      timer = setTimeout(() => resolve('timeout'), timeoutMs)
      timer.unref?.()
    })
    const aborted = new Promise((resolve) => {
      if (!signal) return
      onAbort = () => resolve('aborted')
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    })
    try {
      const done = await Promise.race([handle.done, expired, aborted])
      if (done === 'timeout' || done === 'aborted') {
        try {
          handle.terminate?.()
        } catch {}
        return { exitCode: null, stdout: '', stderr: done, timedOut: done === 'timeout', aborted: done === 'aborted' }
      }
      return {
        exitCode: typeof done?.exitCode === 'number' ? done.exitCode : null,
        stdout: handle.collected?.stdout?.readFrom?.(0)?.text ?? '',
        stderr: handle.collected?.stderr?.readFrom?.(0)?.text ?? '',
        timedOut: false,
        aborted: false
      }
    } catch (err) {
      return { exitCode: null, stdout: '', stderr: err instanceof Error ? err.message : String(err), timedOut: false, aborted: Boolean(signal?.aborted) }
    } finally {
      clearTimeout(timer)
      if (onAbort) signal?.removeEventListener?.('abort', onAbort)
    }
  }

  const shell = services?.shell
  if (!shell?.resolve) {
    return { exitCode: null, stdout: '', stderr: 'no subprocess or shell service available', timedOut: false, aborted: false }
  }
  const raw = argv
    .map((part, i) => (i === 0 ? part : quoteShellArg(shell, part)))
    .join(' ')
  const cmd = withRtkDbEnvForShell(shell, raw, { strict: strictDb })
  const policy = resolveSandboxPolicy(services?.sandboxPolicy, invocation)
  try {
    const res = await runShellForeground(shell, {
      command: cmd,
      ...(workdir ? { workdir } : {}),
      timeoutMs,
      onExpiry: 'kill',
      dshEnv,
      ...(signal ? { signal } : {}),
      ...(policy === undefined ? {} : { sandboxPolicy: policy })
    })
    return {
      exitCode: typeof res?.exitCode === 'number' ? res.exitCode : null,
      stdout: res?.stdout?.text ?? '',
      stderr: res?.stderr?.text ?? '',
      timedOut: res?.timedOut === true,
      aborted: res?.aborted === true
    }
  } catch (err) {
    return { exitCode: null, stdout: '', stderr: err instanceof Error ? err.message : String(err), timedOut: false, aborted: Boolean(signal?.aborted) }
  }
}

function modeLine(liveConfig) {
  const cfg = liveConfig.get()
  const override = liveConfig.getModeOverride?.()
  return `mode: ${cfg.mode}${override !== null && override !== undefined ? ' (runtime override)' : ''}`
}

function buildCommandDefinition(services, liveConfig, options = {}) {
  return {
    name: 'rtk',
    description: 'Inspect RTK savings, run health checks, toggle mode, or recall hidden output',
    input: { hint: '[stats | stats gain | off | auto | rewrite | doctor | recall <hash>]' },
    async handler(invocation) {
      try {
        const parsed = parseRtkSlashInput(invocation?.rawInput)
        const signal = invocation?.signal
        const workdir = resolveCommandWorkdir(undefined, invocation, services?.workingDirectory)

        if (parsed.kind === 'invalid') {
          return { kind: 'error', text: USAGE }
        }

        if (parsed.kind === 'stats-plugin') {
          const text = `${modeLine(liveConfig)}\n${formatMetricsText(snapshotMetrics(services?.metrics))}`
          return { kind: 'success', text }
        }

        if (parsed.kind === 'mode') {
          liveConfig.setModeOverride(parsed.mode)
          if (parsed.mode !== 'off') options.ensureLayers?.()
          const note =
            parsed.mode === 'off'
              ? 'dsh-rtk runtime mode set to `off` (rewriting, compression and pwsh shadowing paused for this session instance).'
              : `dsh-rtk runtime mode set to \`${parsed.mode}\` (active immediately).`
          return { kind: 'success', text: note }
        }

        if (parsed.kind === 'stats-gain') {
          const gain = await runRtkReadonly(services, ['rtk', 'gain', '--format', 'text'], {
            workdir,
            signal,
            invocation,
            strictDb: true
          })
          const pluginSummary = formatMetricsText(snapshotMetrics(services?.metrics))
          if (gain.exitCode !== 0) {
            const detail = (gain.stderr || gain.stdout || 'unavailable').trim()
            const statusLine =
              detail === RTK_DB_UNAVAILABLE_MESSAGE || detail.startsWith('dsh-rtk:')
                ? detail
                : `rtk gain unavailable: ${detail}`
            return {
              kind: 'success',
              text: `${modeLine(liveConfig)}\n${statusLine}\n\n${pluginSummary}`
            }
          }
          return {
            kind: 'success',
            text: `${modeLine(liveConfig)}\n${gain.stdout.trimEnd()}\n\n${pluginSummary}`
          }
        }

        if (parsed.kind === 'doctor') {
          const cfg = liveConfig.get()
          const [ver, pipeStatus, recallHelp] = await Promise.all([
            runRtkReadonly(services, ['rtk', '--version'], { workdir, signal, invocation }),
            runRtkReadonly(services, ['rtk', 'pipeline', 'status'], { workdir, signal, invocation }),
            runRtkReadonly(services, ['rtk', 'recall', '--help'], { workdir, signal, invocation })
          ])
          let dshEnv = {}
          try {
            dshEnv = services?.shellEnv?.collect?.(invocation) ?? {}
          } catch {}
          const dbCheck = checkDbWritable(dshEnv)
          const lines = [
            'dsh-rtk doctor',
            modeLine(liveConfig),
            `rtk binary: ${ver.exitCode === 0 ? ver.stdout.trim() : `unavailable (${(ver.stderr || ver.stdout || 'not found').trim()})`}`,
            `pipeline: ${pipeStatus.exitCode === 0 ? (pipeStatus.stdout.trim() || 'ok') : `unavailable (${(pipeStatus.stderr || pipeStatus.stdout || '').trim()})`}`,
            `history db: ${dbCheck.writable ? 'writable' : 'NOT writable'} (${dbCheck.path}${dbCheck.writable ? '' : ` — ${dbCheck.detail}`})`,
            `recall: ${recallHelp.exitCode === 0 ? 'available' : 'unavailable (requires RTK 1.3.0+)'}`,
            `toggles: compress=${cfg.compress}, compressRewritten=${cfg.compressRewritten}, compressFileTools=${cfg.compressFileTools}, semanticGuard=${cfg.semanticGuard}, recallTool=${cfg.recallTool}, hookAudit=${cfg.hookAudit}, dbRedirect=${cfg.dbRedirect}`
          ]
          return { kind: 'success', text: lines.join('\n') }
        }

        // recall
        let commandLine
        try {
          const dialect = isBashShell(services?.shell) ? 'bash' : 'pwsh'
          commandLine = buildRtkRecallCommand(parsed.args, { dialect })
        } catch (err) {
          return { kind: 'error', text: err instanceof Error ? err.message : String(err) }
        }
        const argv = parsed.args.list
          ? ['rtk', 'recall', '--list']
          : ['rtk', 'recall', '--', String(parsed.args.hash).toLowerCase()]
        const res = await runRtkReadonly(services, argv, { workdir, signal, invocation })
        if (res.aborted) return { kind: 'error', text: 'recall cancelled.' }
        if (res.exitCode !== 0) {
          const combined = `${res.stderr}\n${res.stdout}`.trim()
          if (!combined || /unrecognized subcommand|ENOENT|not found/i.test(combined)) {
            return { kind: 'error', text: RECALL_UNAVAILABLE_MESSAGE }
          }
          return { kind: 'error', text: combined }
        }
        const { text } = capLines(res.stdout, RECALL_DEFAULT_MAX_LINES)
        return { kind: 'success', text: text || `(empty recall output for ${commandLine})` }
      } catch (err) {
        return { kind: 'error', text: err instanceof Error ? err.message : String(err) }
      }
    }
  }
}

/**
 * Optionally register `/rtk` when `dsh-commands` is present (never hard-injects).
 * Supports both immediate registration (when `commands` is already mounted) and
 * deferred mounting via `ctx.inject(['commands'], ...)`.
 */
export function installSlashCommands(ctx, services, liveConfig, options = {}) {
  const def = buildCommandDefinition(services, liveConfig, options)
  // Cordis 4 throws `cannot get property "commands" without inject` on direct
  // `ctx.commands` reads when `commands` is not in `inject`, so NEVER fall back
  // from `ctx.get('commands')` to `ctx.commands` when `ctx.get` exists.
  let existing
  if (typeof ctx.get === 'function') {
    existing = ctx.get('commands')
  } else {
    try {
      existing = ctx.commands
    } catch {
      existing = undefined
    }
  }
  if (existing && typeof existing.register === 'function') {
    const dispose = existing.register(def)
    if (typeof dispose === 'function' && typeof ctx.effect === 'function') {
      ctx.effect(() => dispose)
    }
    return dispose
  }
  if (typeof ctx.inject === 'function') {
    try {
      ctx.inject(['commands'], (cmdCtx) => {
        const cmds = typeof cmdCtx?.get === 'function' ? cmdCtx.get('commands') : cmdCtx?.commands
        if (!cmds || typeof cmds.register !== 'function') return
        const dispose = cmds.register(def)
        if (typeof dispose === 'function' && typeof cmdCtx.effect === 'function') {
          cmdCtx.effect(() => dispose)
        }
      })
    } catch {
      // Optional UI capability — never stall or fail plugin load.
    }
  }
  return undefined
}
