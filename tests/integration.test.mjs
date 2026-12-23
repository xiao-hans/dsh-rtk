import test from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../lib/index.js'
import { RTK_DB_UNAVAILABLE_MESSAGE, RTK_DB_DISABLED_WARNING, clearRewriteCache } from '../lib/rewrite.js'

function makeCtx({ hasStockPwsh = false, sandboxPolicy } = {}) {
  const registered = []
  const prompts = []
  const shellCalls = []
  const listeners = {}
  const listenerOptions = {}
  const effects = []

  const ctx = {
    tools: {
      register(definition) {
        registered.push(definition)
        return () => {}
      },
      get(name) {
        return name === 'pwsh' && hasStockPwsh ? { name: 'pwsh' } : undefined
      }
    },
    systemPrompt: {
      section(section) {
        prompts.push(section)
      }
    },
    shellEnv: {
      collect() {
        return { DSH_SESSION_ID: 'test-session', RTK_REWRITE_HOST: 'leftover' }
      }
    },
    shell: {
      resolve: (request) => request,
      async execute(spec) {
        shellCalls.push(spec)
        return {
          async result() {
            if (spec.command.startsWith("rtk rewrite 'git status'")) {
              return {
                exitCode: 3,
                signal: null,
                timedOut: false,
                aborted: false,
                timeoutMs: 0,
                stdout: { text: 'rtk git status', truncated: false },
                stderr: { text: '', truncated: false }
              }
            }
            if (spec.command.startsWith("rtk rewrite 'git push -f'")) {
              return {
                exitCode: 2,
                signal: null,
                timedOut: false,
                aborted: false,
                timeoutMs: 0,
                stdout: { text: '', truncated: false },
                stderr: { text: 'force push denied', truncated: false }
              }
            }
            return {
              exitCode: 0,
              signal: null,
              timedOut: false,
              aborted: false,
              timeoutMs: 0,
              stdout: { text: 'filtered output', truncated: false },
              stderr: { text: '', truncated: false }
            }
          }
        }
      }
    },
    get(name) {
      return name === 'sandboxPolicy' ? sandboxPolicy : undefined
    },
    effect(fn) {
      effects.push(fn)
      return () => {}
    },
    on(event, cb, options) {
      listenerOptions[event] = options
      ;(listeners[event] ??= []).push(cb)
    }
  }

  return { ctx, registered, prompts, shellCalls, listeners, listenerOptions, effects }
}

function fakeExec() {
  return {
    signal: new AbortController().signal,
    agent: { session: { header: { cwd: process.cwd() } } }
  }
}

test('apply registers the rtk tool, awareness section and pre-execute listener — and no global pwsh', () => {
  const { ctx, registered, prompts, listeners, listenerOptions } = makeCtx()
  apply(ctx)

  assert.deepEqual(registered.map((tool) => tool.name), ['rtk', 'rtk_stats'])
  assert.ok(prompts.some((p) => p.name === 'tool:rtk' && p.order === 106))
  assert.ok((listeners['tools/pre-execute']?.length ?? 0) >= 1)
  assert.equal(
    listenerOptions['tools/pre-execute']?.global,
    true,
    'profile-level bundles need global listeners to pass the agent dispatch filter'
  )
})

test('apply with mode off installs no rewrite listener', () => {
  const { ctx, listeners } = makeCtx()
  apply(ctx, { mode: 'off' })
  assert.equal(listeners['tools/pre-execute'], undefined)
})

test('pre-execute transparently rewrites an ops_bash command in place', async () => {
  clearRewriteCache()
  const { ctx, shellCalls, listeners } = makeCtx()
  apply(ctx)
  const handler = listeners['tools/pre-execute'][0]

  // Real DSH 0.2.1-rc.2 contract: exec.arguments is deep-frozen while the
  // exec object itself is writable. A property write throws under ESM strict
  // mode and is swallowed by the never-block catch, so the rewrite MUST swap
  // the reference. Freezing here locks that regression in.
  const frozenArgs = Object.freeze({ command: 'git status' })
  const exec = { name: 'ops_bash', arguments: frozenArgs }
  await handler(exec, async () => 'allow')

  assert.equal(exec.arguments.command, 'rtk git status')
  assert.notEqual(exec.arguments, frozenArgs, 'rewrite must swap the reference, not mutate frozen args')
  const rewriteCall = shellCalls.find((c) => c.command.startsWith('rtk rewrite'))
  assert.ok(rewriteCall, 'must probe rtk rewrite')
  assert.equal(rewriteCall.dshEnv.RTK_REWRITE_HOST, undefined, 'RTK_REWRITE_HOST must be scrubbed from dshEnv')
  assert.equal(rewriteCall.env.RTK_REWRITE_HOST, '', 'ambient RTK_REWRITE_HOST must be neutralized')
})

test('pre-execute skips a fully frozen exec instead of throwing', async () => {
  clearRewriteCache()
  const { ctx, shellCalls, listeners } = makeCtx()
  apply(ctx)
  const handler = listeners['tools/pre-execute'][0]

  // Future contract drift: if the host ever freezes the whole exec, a
  // reference swap would throw. The guard must skip cleanly, never block.
  const exec = Object.freeze({
    name: 'ops_bash',
    arguments: Object.freeze({ command: 'git status' })
  })
  await handler(exec, async () => 'allow')

  assert.equal(exec.arguments.command, 'git status', 'frozen exec must be left untouched')
  assert.equal(shellCalls.length, 0, 'frozen exec must not spawn a rewrite probe')
})

test('pre-execute rewrites pwsh commands too (no bash env prefix by default)', async () => {
  clearRewriteCache()
  const { ctx, listeners } = makeCtx()
  apply(ctx)
  const handler = listeners['tools/pre-execute'][0]

  const exec = { name: 'pwsh', arguments: { command: 'git status' } }
  await handler(exec, async () => 'allow')
  assert.equal(exec.arguments.command, 'rtk git status')
  assert.ok(!exec.arguments.command.includes('RTK_DB_PATH'), 'dbRedirect defaults to off')
})

test('pre-execute leaves non-shell tools, escape hatches and rtk commands untouched', async () => {
  clearRewriteCache()
  const { ctx, shellCalls, listeners } = makeCtx()
  apply(ctx)
  const handler = listeners['tools/pre-execute'][0]
  const next = async () => 'allow'

  const grep = { name: 'ops_grep', arguments: { pattern: 'x' } }
  await handler(grep, next)
  assert.equal(grep.arguments.pattern, 'x')

  const disabled = { name: 'ops_bash', arguments: { command: 'RTK_DISABLED=1 git diff' } }
  await handler(disabled, next)
  assert.equal(disabled.arguments.command, 'RTK_DISABLED=1 git diff')

  const already = { name: 'ops_bash', arguments: { command: 'rtk git status' } }
  await handler(already, next)
  assert.equal(already.arguments.command, 'rtk git status')

  const scripted = { name: 'ops_bash', arguments: { command: 'bash x', script_path: 'job.sh' } }
  await handler(scripted, next)
  assert.equal(scripted.arguments.command, 'bash x')

  const own = { name: 'rtk', arguments: { command: 'git status' } }
  await handler(own, next)
  assert.equal(own.arguments.command, 'git status')

  assert.equal(shellCalls.length, 0, 'no rewrite probe may run for passthrough cases')
})

test('pre-execute honors config.shellTools and config.excludeTools', async () => {
  clearRewriteCache()
  const { ctx, shellCalls, listeners } = makeCtx()
  apply(ctx, { shellTools: ['my_shell'], excludeTools: ['ops_bash'] })
  const handler = listeners['tools/pre-execute'][0]
  const next = async () => 'allow'

  const custom = { name: 'my_shell', arguments: { command: 'git status' } }
  await handler(custom, next)
  assert.equal(custom.arguments.command, 'rtk git status')

  const excluded = { name: 'ops_bash', arguments: { command: 'git status' } }
  await handler(excluded, next)
  assert.equal(excluded.arguments.command, 'git status')
  assert.equal(shellCalls.length, 1)
})

test('pre-execute blocks with the rtk message on exit 2', async () => {
  clearRewriteCache()
  const { ctx, listeners } = makeCtx()
  apply(ctx)
  const handler = listeners['tools/pre-execute'][0]

  const exec = { name: 'ops_bash', arguments: { command: 'git push -f' } }
  await assert.rejects(handler(exec, async () => 'allow'), /blocked by rtk pipeline rule: force push denied/)
  assert.equal(exec.arguments.command, 'git push -f', 'the command must not be rewritten')
})

test('pre-execute never blocks on rewrite failures', async () => {
  clearRewriteCache()
  const { ctx, listeners } = makeCtx()
  // Shell that always explodes → rewrite probe fails.
  ctx.shell = {
    resolve: (r) => r,
    async execute() {
      throw new Error('boom')
    }
  }
  apply(ctx)
  const handler = listeners['tools/pre-execute'][0]

  const exec = { name: 'ops_bash', arguments: { command: 'git status' } }
  await handler(exec, async () => 'allow')
  assert.equal(exec.arguments.command, 'git status')
})

test('agent/created registers the RTK pwsh shadow only when a stock pwsh exists', () => {
  const withPwsh = makeCtx({ hasStockPwsh: true })
  let agentCreated = null
  withPwsh.ctx.on = (event, cb) => {
    if (event === 'agent/created') agentCreated = cb
  }
  apply(withPwsh.ctx)

  const agentTools = []
  agentCreated({
    agent: {
      ctx: {
        tools: {
          register(tool) {
            agentTools.push(tool)
            return () => {}
          },
          get: (name) => (name === 'pwsh' ? { name } : undefined)
        }
      }
    }
  })
  assert.equal(agentTools.length, 1)
  assert.equal(agentTools[0].name, 'pwsh')

  const withoutPwsh = makeCtx()
  let agentCreated2 = null
  withoutPwsh.ctx.on = (event, cb) => {
    if (event === 'agent/created') agentCreated2 = cb
  }
  apply(withoutPwsh.ctx)

  const noTools = []
  agentCreated2({
    agent: {
      ctx: {
        tools: {
          register(tool) {
            noTools.push(tool)
            return () => {}
          },
          get: () => undefined
        }
      }
    }
  })
  assert.equal(noTools.length, 0, 'pwsh-less profiles must keep their tool surface untouched')
})

test('agent-scoped pwsh rewrites through the services captured at apply time', async () => {
  clearRewriteCache()
  const { ctx, shellCalls } = makeCtx({ hasStockPwsh: true })

  let agentCreated = null
  ctx.on = (event, cb) => {
    if (event === 'tools/pre-execute') return
    if (event === 'agent/created') agentCreated = cb
  }
  apply(ctx)

  // Simulate an agent whose ctx exposes ONLY `tools` — no shell / shellEnv /
  // get. The v0.2.0 bug was resolving services from agent.ctx at execute
  // time, which threw "cannot get property without inject".
  const agentTools = []
  agentCreated({
    agent: {
      ctx: {
        tools: {
          register(tool) {
            agentTools.push(tool)
            return () => {}
          },
          get: (name) => (name === 'pwsh' ? { name } : undefined)
        }
      }
    }
  })

  const result = await agentTools[0].execute(
    { command: 'git status', description: 'Show git status' },
    fakeExec()
  )
  assert.equal(result.kind, 'foreground')
  assert.equal(result.stdout.text, 'filtered output')
  assert.ok(shellCalls.some((c) => c.command.startsWith('rtk rewrite')), 'rewrite reached the captured shell')
})

test('rtk tool routes commands with the pwsh-style RTK_DB_PATH redirect', async () => {
  const { ctx, registered, shellCalls } = makeCtx()
  apply(ctx)

  const rtk = registered.find((tool) => tool.name === 'rtk')
  const result = await rtk.execute(
    { command: 'ls', description: 'List files' },
    fakeExec()
  )

  assert.equal(result.kind, 'foreground')
  assert.equal(shellCalls.length, 1)
  assert.match(shellCalls[0].command, /^\$__dshrtk_prev_eap = \$ErrorActionPreference/)
  assert.match(shellCalls[0].command, /\$env:RTK_DB_PATH = \$__dshrtk_db/)
  assert.doesNotMatch(shellCalls[0].command, /\[IO\.|OpenOrCreate/)
  assert.ok(shellCalls[0].command.includes(RTK_DB_DISABLED_WARNING))
  assert.match(shellCalls[0].command, /\$env:RTK_DISABLED=1; rtk ls \}$/)
})

test('pre-execute prefers the subprocess seam and preserves exit 3', async () => {
  clearRewriteCache()
  const spawnCalls = []
  const { ctx, shellCalls, listeners } = makeCtx()
  ctx.get = (name) =>
    name === 'subprocess'
      ? {
          spawn(spec) {
            spawnCalls.push(spec)
            return {
              collected: {
                stdout: { readFrom: () => ({ text: 'rtk git status\n', nextOffset: 15, lossy: false }) },
                stderr: { readFrom: () => ({ text: '', nextOffset: 0, lossy: false }) }
              },
              done: Promise.resolve({ exitCode: 3, signal: null }),
              terminate() {}
            }
          }
        }
      : undefined
  apply(ctx)
  const handler = listeners['tools/pre-execute'][0]

  const exec = { name: 'ops_bash', arguments: Object.freeze({ command: 'git status' }) }
  await handler(exec, async () => 'allow')

  assert.equal(spawnCalls.length, 1, 'subprocess seam must be the primary path')
  assert.deepEqual(spawnCalls[0].argv, ['rtk', 'rewrite', 'git status'])
  assert.equal(spawnCalls[0].env.RTK_REWRITE_HOST, undefined)
  assert.equal(shellCalls.length, 0, 'shell seam must stay idle when subprocess works')
  assert.equal(exec.arguments.command, 'rtk git status', 'exit 3 (ask) must count as a rewrite')
})

test('pre-execute falls back to the shell seam when the subprocess seam fails', async () => {
  clearRewriteCache()
  const { ctx, shellCalls, listeners } = makeCtx()
  ctx.get = (name) =>
    name === 'subprocess'
      ? {
          spawn() {
            throw new Error('spawn unavailable')
          }
        }
      : undefined
  apply(ctx)
  const handler = listeners['tools/pre-execute'][0]

  const exec = { name: 'ops_bash', arguments: Object.freeze({ command: 'git status' }) }
  await handler(exec, async () => 'allow')

  assert.ok(shellCalls.some((c) => c.command.startsWith('rtk rewrite')), 'shell fallback must run')
  assert.equal(exec.arguments.command, 'rtk git status')
})

function subprocessReturning(text, exitCode = 0) {
  return (name) =>
    name === 'subprocess'
      ? {
          spawn() {
            return {
              collected: {
                stdout: { readFrom: () => ({ text, nextOffset: text.length, lossy: false }) },
                stderr: { readFrom: () => ({ text: '', nextOffset: 0, lossy: false }) }
              },
              done: Promise.resolve({ exitCode, signal: null }),
              terminate() {}
            }
          }
        }
      : undefined
}

test('pre-execute rejects a rewrite that drops an argument', async () => {
  clearRewriteCache()
  const { ctx, listeners } = makeCtx()
  // Real rtk shape for `python -m pytest -q` with the trailing `-q` dropped.
  ctx.get = subprocessReturning('rtk pytest\n')
  apply(ctx)
  const handler = listeners['tools/pre-execute'][0]

  const exec = { name: 'ops_bash', arguments: Object.freeze({ command: 'python -m pytest -q' }) }
  await handler(exec, async () => 'allow')

  assert.equal(exec.arguments.command, 'python -m pytest -q', 'a lossy proposal must fall back to the original')
})

test('semanticGuard: false restores verbatim upstream proposals', async () => {
  clearRewriteCache()
  const { ctx, listeners } = makeCtx()
  ctx.get = subprocessReturning('rtk pytest\n')
  apply(ctx, { semanticGuard: false })
  const handler = listeners['tools/pre-execute'][0]

  const exec = { name: 'ops_bash', arguments: Object.freeze({ command: 'python -m pytest -q' }) }
  await handler(exec, async () => 'allow')

  assert.equal(exec.arguments.command, 'rtk pytest')
})

test('dedicated tools resolve sandboxPolicy per execute and forward it', async () => {
  const calls = []
  const sandboxPolicy = {
    resolve(input) {
      calls.push(input)
      return { mode: 'danger-full-access' }
    }
  }
  const { ctx, registered, shellCalls } = makeCtx({ sandboxPolicy })
  apply(ctx)
  const exec = fakeExec()

  await registered.find((tool) => tool.name === 'rtk').execute({ command: 'ls', description: 'List files' }, exec)
  await registered.find((tool) => tool.name === 'rtk_stats').execute({ action: 'gain' }, exec)

  const requests = shellCalls.filter((call) => !call.command.startsWith('rtk rewrite'))
  assert.equal(requests.length, 2)
  for (const request of requests) {
    assert.deepEqual(request.sandboxPolicy, { mode: 'danger-full-access' })
  }
  assert.deepEqual(calls, [{ session: exec.agent.session }, { session: exec.agent.session }])
})

test('dedicated tools omit sandboxPolicy when the host has no service', async () => {
  const { ctx, registered, shellCalls } = makeCtx()
  apply(ctx)
  const exec = fakeExec()

  await registered.find((tool) => tool.name === 'rtk').execute({ command: 'ls', description: 'List files' }, exec)
  await registered.find((tool) => tool.name === 'rtk_stats').execute({ action: 'gain' }, exec)

  for (const request of shellCalls) {
    assert.equal('sandboxPolicy' in request, false, 'an absent service must not add the field')
  }
})

test('rtk_stats reads the real global ledger by default without redirecting', async () => {
  const { ctx, registered, shellCalls } = makeCtx()
  apply(ctx)
  await registered.find((tool) => tool.name === 'rtk_stats').execute({ action: 'gain' }, fakeExec())

  assert.equal(shellCalls[0].command, 'rtk gain --format text')
  assert.ok(!shellCalls[0].command.includes(RTK_DB_UNAVAILABLE_MESSAGE))
})

test('rtk_stats respects explicit statsRedirect and dbRedirect options', async () => {
  for (const config of [{ statsRedirect: true }, { dbRedirect: true }]) {
    const { ctx, registered, shellCalls } = makeCtx()
    apply(ctx, config)
    await registered.find((tool) => tool.name === 'rtk_stats').execute({ action: 'gain' }, fakeExec())
    assert.ok(shellCalls[0].command.includes(RTK_DB_UNAVAILABLE_MESSAGE))
    assert.match(shellCalls[0].command, /; exit 1 \}; rtk gain --format text$/)
  }
})

test('rtk_stats forwards sandboxPolicy and includes workspace fallback when redirecting', async () => {
  const sandboxPolicy = {
    resolve() {
      return { mode: 'workspace-write', workspaceRoot: 'D:/workspace' }
    }
  }
  const { ctx, registered, shellCalls } = makeCtx({ sandboxPolicy })
  apply(ctx, { statsRedirect: true })
  await registered.find((tool) => tool.name === 'rtk_stats').execute({ action: 'gain' }, fakeExec())

  assert.deepEqual(shellCalls[0].sandboxPolicy, { mode: 'workspace-write', workspaceRoot: 'D:/workspace' })
  assert.ok(shellCalls[0].command.includes('D:/workspace/.dsh-rtk/rtk-history.db'))
  assert.ok(shellCalls[0].command.includes('sandbox mode: workspace-write'))
})

test('shadowed pwsh forwards sandboxPolicy to the rewrite probe and execution', async () => {
  const calls = []
  const sandboxPolicy = {
    resolve(input) {
      calls.push(input)
      return { mode: 'danger-full-access' }
    }
  }
  const { ctx, shellCalls } = makeCtx({ hasStockPwsh: true, sandboxPolicy })
  let agentCreated = null
  ctx.on = (event, cb) => {
    if (event === 'agent/created') agentCreated = cb
  }
  apply(ctx)

  const agentTools = []
  agentCreated({
    agent: {
      ctx: {
        tools: {
          register(tool) {
            agentTools.push(tool)
            return () => {}
          },
          get: (name) => (name === 'pwsh' ? { name } : undefined)
        }
      }
    }
  })

  const exec = fakeExec()
  await agentTools[0].execute({ command: 'git status', description: 'Show git status' }, exec)

  const rewrite = shellCalls.find((call) => call.command.startsWith('rtk rewrite'))
  const execution = shellCalls.find((call) => !call.command.startsWith('rtk rewrite'))
  assert.deepEqual(rewrite.sandboxPolicy, { mode: 'danger-full-access' })
  assert.deepEqual(execution.sandboxPolicy, { mode: 'danger-full-access' })
  assert.deepEqual(calls, [{ session: exec.agent.session }], 'one resolve per execute call')
})

test('pre-execute forwards sandboxPolicy when the shell fallback runs the probe', async () => {
  clearRewriteCache()
  const calls = []
  const sandboxPolicy = {
    resolve(input) {
      calls.push(input)
      return { mode: 'danger-full-access' }
    }
  }
  const { ctx, shellCalls, listeners } = makeCtx()
  ctx.get = (name) => {
    if (name === 'sandboxPolicy') return sandboxPolicy
    if (name === 'subprocess') {
      return {
        spawn() {
          throw new Error('spawn unavailable')
        }
      }
    }
    return undefined
  }
  apply(ctx)
  const handler = listeners['tools/pre-execute'][0]

  const exec = { ...fakeExec(), name: 'ops_bash', arguments: Object.freeze({ command: 'git status' }) }
  await handler(exec, async () => 'allow')

  const probe = shellCalls.find((call) => call.command.startsWith('rtk rewrite'))
  assert.ok(probe, 'shell fallback must run the probe')
  assert.deepEqual(probe.sandboxPolicy, { mode: 'danger-full-access' })
  assert.deepEqual(calls, [{ session: exec.agent.session }])
  assert.equal(exec.arguments.command, 'rtk git status')
})

test('dbRedirect picks the PowerShell prelude for pwsh and the bash prefix for ops_bash', async () => {
  clearRewriteCache()
  const { ctx, listeners } = makeCtx()
  apply(ctx, { dbRedirect: true })
  const handler = listeners['tools/pre-execute'][0]

  const pwshExec = { name: 'pwsh', arguments: { command: 'git status' } }
  await handler(pwshExec, async () => 'allow')
  assert.match(pwshExec.arguments.command, /^\$__dshrtk_prev_eap = \$ErrorActionPreference/)
  assert.ok(!pwshExec.arguments.command.includes("RTK_DB_PATH='"), 'pwsh must not get the POSIX prefix')
  assert.match(pwshExec.arguments.command, /\$env:RTK_DISABLED=1; rtk git status \}$/)

  clearRewriteCache()
  const bashExec = { name: 'ops_bash', arguments: { command: 'git status' } }
  await handler(bashExec, async () => 'allow')
  assert.match(bashExec.arguments.command, /^RTK_DB_PATH='[^']+' rtk git status$/)
})

test('ctx.effect cleanup clears the rewrite cache when the fiber is disposed', async () => {
  clearRewriteCache()
  let spawnCalls = 0
  const { ctx, listeners, effects } = makeCtx()
  ctx.get = (name) =>
    name === 'subprocess'
      ? {
          spawn() {
            spawnCalls += 1
            return {
              collected: {
                stdout: { readFrom: () => ({ text: 'rtk git status', nextOffset: 14, lossy: false }) },
                stderr: { readFrom: () => ({ text: '', nextOffset: 0, lossy: false }) }
              },
              done: Promise.resolve({ exitCode: 3, signal: null }),
              terminate() {}
            }
          }
        }
      : undefined
  apply(ctx)
  assert.equal(effects.length, 1, 'apply must register exactly one effect')
  const handler = listeners['tools/pre-execute'][0]
  const run = () =>
    handler({ name: 'ops_bash', arguments: Object.freeze({ command: 'git status' }) }, async () => 'allow')

  await run()
  await run()
  assert.equal(spawnCalls, 1, 'the second identical rewrite comes from the cache')

  const dispose = effects[0]()
  dispose()
  await run()
  assert.equal(spawnCalls, 2, 'dispose must clear the module-level rewrite cache')
})
