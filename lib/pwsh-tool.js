import {
  decideCommandRewrite,
  resolveCommandWorkdir,
  resolveSandboxPolicy,
  resolveSessionBaseCwd,
  resolveSubprocess,
  runShellForeground,
  withRtkDbEnv
} from './rewrite.js'
import { recordRewrite } from './post-execute.js'
import { preDecisionOf } from './hook.js'
import { FOREGROUND_OUTPUT_SCHEMA } from './foreground-schema.js'

function validateArgs(args) {
  if (typeof args.command !== 'string' || args.command.trim().length === 0) {
    throw new Error('invalid command: expected a non-empty string')
  }
  if (typeof args.description !== 'string' || args.description.trim().length === 0) {
    throw new Error('invalid description: expected a non-empty string')
  }
  if (args.timeoutMs !== undefined && (!Number.isFinite(args.timeoutMs) || args.timeoutMs <= 0)) {
    throw new Error(`invalid timeoutMs: expected a positive number, got ${JSON.stringify(args.timeoutMs)}`)
  }
}

function streamText(stream) {
  if (!stream?.truncated) return stream?.text ?? ''
  return `${stream.text ?? ''}\n[output truncated; full output: ${stream.spillPath ?? '(unavailable)'}]`
}

export function renderForeground(result) {
  const out = streamText(result.stdout)
  const err = streamText(result.stderr)
  let body = out
  if (err.length > 0) {
    if (body.length > 0 && !body.endsWith('\n')) body += '\n'
    body += `[stderr]\n${err}`
  }
  if (body.length === 0) body = '(no output)'

  const markers = []
  if (result.sandbox?.denied) {
    markers.push(`[sandbox: file access denied under ${result.sandbox.mode} mode]`)
  }
  if (result.timedOut) markers.push(`[timed out after ${result.timeoutMs}ms]`)
  if (result.signal !== null) markers.push(`[killed by signal: ${result.signal}]`)
  else if (result.exitCode !== 0) markers.push(`[exit code: ${result.exitCode}]`)

  if (markers.length > 0) {
    if (!body.endsWith('\n')) body += '\n'
    body += markers.join('\n')
  }
  return body
}

export function canonicalResult(result) {
  const output = (stream) => ({
    text: stream?.text ?? '',
    truncated: stream?.truncated ?? false,
    ...(stream?.spillPath !== undefined ? { spillPath: stream.spillPath } : {})
  })

  return {
    kind: 'foreground',
    exitCode: result.exitCode,
    signal: result.signal,
    timedOut: result.timedOut,
    aborted: result.aborted,
    timeoutMs: result.timeoutMs,
    stdout: output(result.stdout),
    stderr: output(result.stderr),
    ...(result.sandbox !== undefined ? { sandbox: result.sandbox } : {})
  }
}

function workdirForExec(args, exec, services) {
  return resolveCommandWorkdir(args, exec, services.workingDirectory)
}

/**
 * RTK-aware `pwsh` registration.
 *
 * Preferred path (`nativeTool` supplied and has `execute`, or `getNativeTool`
 * returns one): wrap the host's actual stock `pwsh` definition rather than
 * reimplementing it. That preserves every native capability and permission
 * check — `run_in_background`, job promotion on timeout,
 * `sandbox_permissions` + `justification` approval via `ctx.approval`,
 * `workingDirectory.ensure`, the `oneOf` output schema with `cwd`,
 * `presentCall`/`presentResult` — while routing foreground commands through
 * `decideCommandRewrite` (or reusing the pre-execute decision so one call
 * never probes twice). Commands are only prefixed with the `RTK_DB_PATH`
 * redirect when `config.dbRedirect` is explicitly `true`; otherwise the
 * command string is passed on (or rewritten) without an env prelude so
 * labels, job names and `presentCall` stay clean.
 *
 * Schema/UI fields (`parameters`, `output`, `description`, `presentCall`,
 * `presentResult`, ...) are read from the current native definition on each
 * access via getters, so a later stock re-registration (e.g. jobs mount
 * adding `run_in_background`) updates the already-registered wrapper in place.
 *
 * Fallback path (hosts/tests without a native `execute` and no
 * `options.getNativeTool`): standalone foreground implementation using
 * `runShellForeground` + `sandboxPolicy` (always PowerShell dialect).
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx - context to register on.
 * @param {{ shell: object, shellEnv: object, subprocess?: object, getSubprocess?: () => object, workingDirectory?: object | (() => object), sandboxPolicy?: (() => object | undefined) | object, metrics?: object }} services
 * @param {ReturnType<import('./config.js').normalizeConfig>} [config]
 * @param {object} [nativeTool] initial stock `pwsh` definition to wrap
 * @param {{ getNativeTool?: () => object | undefined, refreshNativeTool?: () => object | undefined }} [options]
 * @returns {{ definition: object, dispose: Function }}
 */
export function registerPwshTool(ctx, services, configOrGetter = {}, nativeTool, options = {}) {
  const { shell, shellEnv, sandboxPolicy, metrics } = services
  const readConfig = typeof configOrGetter === 'function' ? configOrGetter : () => configOrGetter
  const runtimeCfg = () => {
    const c = readConfig() ?? {}
    return {
      timeoutMs: c.timeoutMs ?? 4000,
      maxCommandChars: c.maxCommandChars ?? 16384,
      askPolicy: c.askPolicy ?? 'allow',
      semanticGuard: c.semanticGuard !== false,
      dbRedirect: c.dbRedirect === true,
      hookAudit: c.hookAudit === true,
      disableRewrite:
        c.mode === 'off' ||
        c.disableRewrite === true ||
        (Array.isArray(c.excludeTools) && c.excludeTools.includes('pwsh'))
    }
  }
  const subprocessFor = () => resolveSubprocess(services) ?? services.subprocess
  const getNativeTool = options.getNativeTool ?? (() => nativeTool)
  const currentNative = () => getNativeTool() ?? nativeTool

  // Choose native-wrapper vs standalone branch from the definition available at
  // registration time. Once in native mode, `execute` dynamically follows later
  // native definitions supplied by `getNativeTool` (e.g. after jobs mount).
  if (nativeTool && typeof nativeTool.execute === 'function') {
    const definition = {
      name: 'pwsh',
      get description() {
        const stock = currentNative()
        return (
          String(stock?.description ?? 'Execute a PowerShell command.') +
          ' Commands are also routed through RTK to reduce token usage.'
        )
      },
      get parameters() {
        return currentNative()?.parameters
      },
      get output() {
        return currentNative()?.output
      },
      async execute(args, exec) {
        const cfg = runtimeCfg()
        // Delegate to the latest native definition; if the host momentarily
        // has no native pwsh, re-check the live definition once.
        let native = currentNative()
        if (!native || typeof native.execute !== 'function') {
          native = options.refreshNativeTool?.() ?? currentNative()
        }
        if (!native || typeof native.execute !== 'function') {
          throw new Error('pwsh is currently unavailable (stock pwsh definition not registered)')
        }
        if (exec?.signal?.aborted) {
          const err = new Error('The tool call was aborted.')
          err.name = 'AbortError'
          throw err
        }
        // Background jobs keep their verbatim command (and clean label).
        if (args?.run_in_background === true) {
          return native.execute(args, exec)
        }

        let resolved = typeof args?.command === 'string' ? args.command : ''
        const pre = preDecisionOf(exec)
        if (pre) {
          // Pre-execute already probed for this exact `exec` and swapped
          // `exec.arguments.command` (which `args` IS in DSH's pipeline).
          resolved = args.command
        } else if (!cfg.disableRewrite) {
          const dshEnv = shellEnv?.collect?.(exec) ?? {}
          const baseCwd = await resolveSessionBaseCwd(exec, services.workingDirectory, exec?.signal)
          const hasArgDir =
            (typeof args?.workdir === 'string' && args.workdir.trim() !== '') ||
            (typeof args?.cwd === 'string' && args.cwd.trim() !== '')
          const workdir = hasArgDir
            ? resolveCommandWorkdir(args, exec, () => ({ get: () => baseCwd }))
            : baseCwd
          const policy = resolveSandboxPolicy(sandboxPolicy, exec)
          const decision = await decideCommandRewrite({ shell, subprocess: subprocessFor() }, resolved, {
            workdir,
            signal: exec?.signal,
            timeoutMs: cfg.timeoutMs,
            maxCommandChars: cfg.maxCommandChars,
            askPolicy: cfg.askPolicy,
            semanticGuard: cfg.semanticGuard,
            hookAudit: cfg.hookAudit,
            dshEnv,
            metrics,
            ...(policy === undefined ? {} : { sandboxPolicy: policy })
          })
          if (decision.action === 'deny') {
            throw new Error(`[dsh-rtk] blocked by rtk pipeline rule: ${decision.message}`)
          }
          resolved = decision.command
          if (decision.info && exec) recordRewrite(exec, { ...decision.info, workdir, viaPwshTool: true })
        }

        const command =
          !cfg.disableRewrite && cfg.dbRedirect && !resolved.includes('$__dshrtk_prev_eap')
            ? withRtkDbEnv(resolved)
            : resolved
        return native.execute({ ...args, command }, exec)
      }
    }
    // Live getters for optional native presentation/schema fields so that a
    // stock definition swap updates them without re-registering `definition`.
    for (const key of [
      'timeoutMs',
      'deferLoading',
      'presentCall',
      'presentResult',
      'projectContent',
      'finalizeContent'
    ]) {
      Object.defineProperty(definition, key, {
        enumerable: true,
        configurable: true,
        get() {
          return currentNative()?.[key]
        }
      })
    }
    return { definition, dispose: ctx.tools.register(definition) }
  }

  const definition = {
    name: 'pwsh',
    description: 'Execute a PowerShell command. Common commands are automatically rewritten through RTK to reduce token usage. Each call runs in a fresh pwsh process: no state persists between calls — pass `workdir` instead of using `cd`.',
    parameters: {
      type: 'object',
      properties: {
        command: {
          type: 'string',
          description: 'The PowerShell command to execute.'
        },
        description: {
          type: 'string',
          description: 'Clear, concise description of what this command does in active voice, 5-10 words (shown in the UI).'
        },
        timeoutMs: {
          type: 'number',
          description: 'Timeout in milliseconds. The executor applies its configured default and cap, and kills the command on expiry.'
        },
        workdir: {
          type: 'string',
          description: 'Working directory for this command. Defaults to the session workspace; a relative path is resolved against it.'
        }
      },
      required: ['command', 'description']
    },
    output: {
      schema: FOREGROUND_OUTPUT_SCHEMA,
      render: (_args, value) => [{
        type: 'text',
        text: renderForeground(value)
      }]
    },
    async execute(args, exec) {
      validateArgs(args)
      const cfg = runtimeCfg()

      const pre = preDecisionOf(exec)
      const baseCwd = pre
        ? workdirForExec(args, exec, services)
        : await resolveSessionBaseCwd(exec, services.workingDirectory, exec?.signal)
      const workdir = args.workdir
        ? resolveCommandWorkdir(args, exec, () => ({ get: () => baseCwd }))
        : baseCwd
      const dshEnv = shellEnv?.collect(exec) ?? {}
      const policy = resolveSandboxPolicy(sandboxPolicy, exec)

      let resolved = args.command
      if (pre) {
        // The pre-execute layer already ran `rtk rewrite` for this exact exec
        // and swapped `args.command` accordingly; never probe a second time.
        resolved = args.command
      } else if (!cfg.disableRewrite) {
        const decision = await decideCommandRewrite({ shell, subprocess: subprocessFor() }, args.command, {
          workdir,
          signal: exec?.signal,
          timeoutMs: cfg.timeoutMs,
          maxCommandChars: cfg.maxCommandChars,
          askPolicy: cfg.askPolicy,
          semanticGuard: cfg.semanticGuard,
          hookAudit: cfg.hookAudit,
          dshEnv,
          metrics,
          ...(policy === undefined ? {} : { sandboxPolicy: policy })
        })
        if (decision.action === 'deny') {
          throw new Error(`[dsh-rtk] blocked by rtk pipeline rule: ${decision.message}`)
        }
        resolved = decision.command
        if (decision.info && exec) recordRewrite(exec, { ...decision.info, workdir, viaPwshTool: true })
      }

      const command =
        !cfg.disableRewrite && cfg.dbRedirect && !resolved.includes('$__dshrtk_prev_eap')
          ? withRtkDbEnv(resolved)
          : resolved
      const request = {
        command,
        ...(workdir !== undefined ? { workdir } : {}),
        ...(args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {}),
        dshEnv,
        signal: exec?.signal,
        ...(policy === undefined ? {} : { sandboxPolicy: policy })
      }

      const result = await runShellForeground(shell, request)
      return canonicalResult(result)
    }
  }
  return { definition, dispose: ctx.tools.register(definition) }
}

/**
 * Per-agent `pwsh` shadow lifecycle that survives stock `pwsh` re-registrations.
 *
 * DSH 0.3.0-rc.5 `tool-pwsh` first mounts a foreground-only `pwsh` when `jobs`
 * is not yet available, then disposes it and registers a new `pwshTool(jobs)`
 * inside `ctx.inject(['jobs'], ...)` once jobs mount. A wrapper that captured
 * the initial definition (or its `execute` closure) at `agent/created` keeps
 * delegating to the stale definition whose `jobs` is `undefined` and fails
 * `run_in_background` with TOOL_CONTEXT_UNAVAILABLE.
 *
 * This lifecycle instead registers ONE stable wrapper definition per agent
 * and keeps pointing its getters and `execute` at the *currently* registered
 * stock `pwsh` in layers below our wrapper, refreshed on `tools/change` and
 * `agent/created`. It never re-registers or overwrites `pwsh` on a change, so
 * no duplicate-registration error can occur and preset/global schema or
 * presentation updates propagate immediately.
 *
 * @param {object} ctx - plugin context (`ctx.on` used for events)
 * @param {object} services - apply-time services
 * @param {ReturnType<import('./config.js').normalizeConfig>} cfg - normalized config
 * @returns {{ stop: () => void }} controller for disposal/tests
 */
export function installPwshShadowLifecycle(ctx, services, cfg) {
  const states = new Map() // agent -> { agent, agentCtx, nativeTool, definition, dispose }
  const pending = new Map() // agent -> agentCtx for agents without a stock pwsh yet
  let refreshing = false
  let stopped = false

  const lookupStockPwsh = (state) => {
    const { agent, agentCtx, nativeTool } = state
    const tools = agentCtx?.tools
    if (!tools) return undefined

    // Walk scope layers from nearest to farthest, skipping our own wrapper.
    try {
      const layers = tools.layers
      if (layers && typeof layers.chainLayers === 'function') {
        const chain = layers.chainLayers(agent)
        for (let i = chain.length - 1; i >= 0; i -= 1) {
          const own = chain[i]?.tools?.get?.('pwsh')
          if (own && own !== state.definition) return own
        }
        const globalOwn = layers.global?.tools?.get?.('pwsh')
        if (globalOwn && globalOwn !== state.definition) return globalOwn
      }
    } catch {
      // Fall back to tools.get below.
    }
    try {
      const resolved = tools.get?.('pwsh')
      if (resolved && resolved !== state.definition) return resolved
    } catch {
      // Scope registry not available yet.
    }
    // Keep the last known nativeTool if the current lookup only sees our wrapper.
    return nativeTool
  }

  const refreshState = (state) => {
    const found = lookupStockPwsh(state)
    if (!found || found === state.definition) return
    // Never downgrade a live executable native definition to a non-executable
    // placeholder; otherwise keep pointing at the latest stock definition.
    if (typeof found.execute === 'function' || typeof state.nativeTool?.execute !== 'function') {
      state.nativeTool = found
    }
  }

  const installForAgent = (agent, agentCtx, initialStock) => {
    if (stopped || states.has(agent)) return
    pending.delete(agent)
    const state = { agent, agentCtx, nativeTool: initialStock, definition: undefined, dispose: undefined }
    const handle = registerPwshTool(agentCtx, services, cfg, initialStock, {
      getNativeTool: () => state.nativeTool,
      refreshNativeTool: () => {
        refreshState(state)
        return state.nativeTool
      }
    })
    state.definition = handle.definition
    state.dispose = handle.dispose
    states.set(agent, state)
    pending.delete(agent)
  }

  const removeAgent = (agent) => {
    pending.delete(agent)
    const state = states.get(agent)
    if (!state) return
    states.delete(agent)
    try {
      if (typeof state.dispose === 'function') state.dispose()
    } catch {
      // Effect already unwound with the agent scope.
    }
  }

  const refreshAll = () => {
    if (stopped || refreshing) return
    refreshing = true
    try {
      for (const state of states.values()) refreshState(state)
      for (const [agent, agentCtx] of [...pending]) {
        if (!agentCtx?.tools) {
          pending.delete(agent)
          continue
        }
        try {
          const stock = agentCtx.tools.get?.('pwsh')
          if (stock && stock !== undefined) installForAgent(agent, agentCtx, stock)
        } catch {
          // Retry on the next tools/change.
        }
      }
    } catch {
      // tools/change listeners must never throw (host notifyChange calls listeners directly).
    } finally {
      refreshing = false
    }
  }

  const onCreated = ({ agent } = {}) => {
    if (stopped) return
    const agentCtx = agent?.ctx
    if (!agentCtx?.tools) return
    let stockPwsh
    try {
      stockPwsh = agentCtx.tools.get?.('pwsh')
    } catch {
      stockPwsh = undefined
    }
    if (!stockPwsh) {
      if (!pending.has(agent) && pending.size < 256) pending.set(agent, agentCtx)
      return
    }
    try {
      installForAgent(agent, agentCtx, stockPwsh)
    } catch {
      // Never block agent creation on shadow registration failure.
    }
  }

  const onDisposed = ({ agent } = {}) => {
    if (agent) removeAgent(agent)
  }

  if (typeof ctx.on === 'function') {
    ctx.on('agent/created', onCreated)
    ctx.on('tools/change', refreshAll, { global: true })
    ctx.on('agent/disposed', onDisposed, { global: true })
  }

  return {
    stop() {
      stopped = true
      for (const agent of [...states.keys()]) removeAgent(agent)
      pending.clear()
    },
    refreshAll
  }
}
