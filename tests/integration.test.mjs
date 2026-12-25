import test from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../lib/index.js'
import { RTK_DB_UNAVAILABLE_MESSAGE } from '../lib/rewrite.js'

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
            if (spec.command.startsWith("rtk rewrite -- 'git status'")) {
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
            if (spec.command.startsWith("rtk rewrite -- 'git push -f'")) {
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

  assert.deepEqual(registered.map((tool) => tool.name), ['rtk', 'rtk_stats', 'rtk_recall'])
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
  const { ctx, listeners } = makeCtx()
  apply(ctx)
  const handler = listeners['tools/pre-execute'][0]

  const exec = { name: 'pwsh', arguments: { command: 'git status' } }
  await handler(exec, async () => 'allow')
  assert.equal(exec.arguments.command, 'rtk git status')
  assert.ok(!exec.arguments.command.includes('RTK_DB_PATH'), 'dbRedirect defaults to off')
})

test('pre-execute leaves non-shell tools, escape hatches and rtk commands untouched', async () => {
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
  const { ctx, listeners } = makeCtx()
  apply(ctx)
  const handler = listeners['tools/pre-execute'][0]

  const exec = { name: 'ops_bash', arguments: { command: 'git push -f' } }
  await assert.rejects(handler(exec, async () => 'allow'), /blocked by rtk pipeline rule: force push denied/)
  assert.equal(exec.arguments.command, 'git push -f', 'the command must not be rewritten')
})

test('pre-execute never blocks on rewrite failures', async () => {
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
  assert.match(shellCalls[0].command, /rtk ls$/)
})

test('pre-execute prefers the subprocess seam and preserves exit 3', async () => {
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
  assert.deepEqual(spawnCalls[0].argv, ['rtk', 'rewrite', '--', 'git status'])
  assert.equal(spawnCalls[0].env.RTK_REWRITE_HOST, undefined)
  assert.equal(shellCalls.length, 0, 'shell seam must stay idle when subprocess works')
  assert.equal(exec.arguments.command, 'rtk git status', 'exit 3 (ask) must count as a rewrite')
})

test('pre-execute falls back to the shell seam when the subprocess seam fails', async () => {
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

test('rtk_stats uses the strict RTK_DB_PATH prelude', async () => {
  const { ctx, registered, shellCalls } = makeCtx()
  apply(ctx)
  await registered.find((tool) => tool.name === 'rtk_stats').execute({ action: 'gain' }, fakeExec())

  assert.ok(shellCalls[0].command.includes(RTK_DB_UNAVAILABLE_MESSAGE))
  assert.match(shellCalls[0].command, /; exit 1 \}; rtk gain --format text$/)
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
  const { ctx, listeners } = makeCtx()
  apply(ctx, { dbRedirect: true })
  const handler = listeners['tools/pre-execute'][0]

  const pwshExec = { name: 'pwsh', arguments: { command: 'git status' } }
  await handler(pwshExec, async () => 'allow')
  assert.match(pwshExec.arguments.command, /^\$__dshrtk_prev_eap = \$ErrorActionPreference/)
  assert.ok(!pwshExec.arguments.command.includes("RTK_DB_PATH='"), 'pwsh must not get the POSIX prefix')
  assert.match(pwshExec.arguments.command, /; rtk git status$/)

  const bashExec = { name: 'ops_bash', arguments: { command: 'git status' } }
  await handler(bashExec, async () => 'allow')
  assert.match(bashExec.arguments.command, /^RTK_DB_PATH='[^']+' rtk git status$/)
})

test('mode off neither installs rewrite listener nor shadows stock pwsh', () => {
  const withPwsh = makeCtx({ hasStockPwsh: true })
  let agentCreated = null
  withPwsh.ctx.on = (event, cb) => {
    if (event === 'agent/created') agentCreated = cb
  }
  apply(withPwsh.ctx, { mode: 'off' })

  assert.equal(withPwsh.listeners['tools/pre-execute'], undefined)
  assert.equal(withPwsh.listeners['tools/post-execute'], undefined)
  assert.equal(agentCreated, null, 'mode off must not attach an agent/created pwsh shadow listener')
})

test('recallTool: false omits rtk_recall from registered tools and ownTools exclusion', () => {
  const { ctx, registered } = makeCtx()
  apply(ctx, { recallTool: false })
  assert.deepEqual(registered.map((tool) => tool.name), ['rtk', 'rtk_stats'])
})

test('shadowed pwsh going through pre-execute probes rtk rewrite only once and honors config', async () => {
  const { ctx, shellCalls } = makeCtx({ hasStockPwsh: true })
  let agentCreated = null
  const listeners = {}
  ctx.on = (event, cb) => {
    if (event === 'agent/created') agentCreated = cb
    else (listeners[event] ??= []).push(cb)
  }
  apply(ctx, { askPolicy: 'allow', maxCommandChars: 100 })

  const agentTools = []
  const agentSession = { header: { cwd: process.cwd() } }
  const agentCtx = {
    tools: {
      register(tool) {
        agentTools.push(tool)
        return () => {}
      },
      get: (name) => (name === 'pwsh' ? { name } : undefined)
    }
  }
  agentCreated({ agent: { ctx: agentCtx, session: agentSession } })

  const exec = {
    ...fakeExec(),
    name: 'pwsh',
    arguments: Object.freeze({ command: 'git status' })
  }
  await listeners['tools/pre-execute'][0](exec, async () => 'allow')
  assert.equal(exec.arguments.command, 'rtk git status')
  const result = await agentTools[0].execute({ ...exec.arguments, description: 'Show git status' }, exec)
  assert.equal(result.kind, 'foreground')
  const probes = shellCalls.filter((c) => c.command.startsWith('rtk rewrite'))
  assert.equal(probes.length, 1, 'pre-execute + shadowed pwsh execute must share one probe per call')
})

test('pwsh shadow honors askPolicy block and maxCommandChars when invoked directly', async () => {
  const { ctx, shellCalls } = makeCtx({ hasStockPwsh: true })
  let agentCreated = null
  ctx.on = (event, cb) => {
    if (event === 'agent/created') agentCreated = cb
  }
  apply(ctx, { askPolicy: 'block', maxCommandChars: 5 })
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
  const r = await agentTools[0].execute({ command: 'git status', description: 'Show git status' }, fakeExec())
  assert.equal(r.stdout.text, 'filtered output')
  assert.equal(shellCalls.filter((c) => c.command.startsWith('rtk rewrite')).length, 0, 'command over maxCommandChars skips probe')
})

test('rtk_recall tool is registered read-only and degrades cleanly when recall subcommand is absent', async () => {
  const { ctx, registered, shellCalls } = makeCtx()
  apply(ctx)
  const tool = registered.find((t) => t.name === 'rtk_recall')
  assert.ok(tool)
  assert.deepEqual(tool.parameters.required, undefined)

  await assert.rejects(tool.execute({ hash: 'not-a-hash!' }, fakeExec()), /invalid hash/)
  assert.equal(shellCalls.length, 0)

  // Our shell mock returns exitCode 0 'filtered output' — simulate missing subcommand:
  ctx.shell = {
    resolve: (r) => r,
    async execute(spec) {
      shellCalls.push(spec)
      return {
        async result() {
          return {
            exitCode: 127,
            signal: null,
            timedOut: false,
            aborted: false,
            timeoutMs: 0,
            stdout: { text: '', truncated: false },
            stderr: { text: 'rtk: error: unrecognized subcommand \'recall\'', truncated: false }
          }
        }
      }
    }
  }
  // Re-apply on a fresh context so services capture this shell
  const fresh = makeCtx()
  fresh.ctx.shell = ctx.shell
  apply(fresh.ctx)
  const recallTool = fresh.registered.find((t) => t.name === 'rtk_recall')
  const res = await recallTool.execute({ hash: 'abcd1234' }, fakeExec())
  assert.equal(res.exitCode, 127)
  assert.match(res.stdout.text, /rtk recall is unavailable/)
  assert.ok(shellCalls.some((c) => c.command.includes('rtk recall --') && c.command.includes('abcd1234')))
})

test('rtk_stats action plugin reports instance metrics in text and json without shell calls', async () => {
  const { ctx, registered, shellCalls, listeners } = makeCtx()
  apply(ctx)
  const handler = listeners['tools/pre-execute'][0]
  const exec = { name: 'ops_bash', arguments: { command: 'git status' } }
  await handler(exec, async () => 'allow')

  const tool = registered.find((t) => t.name === 'rtk_stats')
  const before = shellCalls.length
  const text = await tool.execute({ action: 'plugin', format: 'text' }, fakeExec())
  assert.equal(text.exitCode, 0)
  assert.match(text.stdout.text, /probes: 1/)
  const json = await tool.execute({ action: 'plugin', format: 'json' }, fakeExec())
  const parsed = JSON.parse(json.stdout.text)
  assert.equal(parsed.scope, 'plugin-instance')
  assert.equal(parsed.counters.probes, 1)
  assert.equal(parsed.counters.rewritten, 1)
  assert.equal(shellCalls.length, before, 'plugin report must not spawn rtk or touch the DB')
})

test('rtk_recall parameters schema is accepted by the host raw schema subset (see schema.test.mjs)', async () => {
  const { ctx, registered } = makeCtx()
  apply(ctx)
  const tool = registered.find((t) => t.name === 'rtk_recall')
  assert.equal(tool.parameters.type, 'object')
  assert.ok(!('pattern' in tool.parameters.properties.hash))
})

test('mode rewrite only rewrites and annotates, never second-pass compresses', async () => {
  const spawned = []
  const { ctx, registered, listeners } = makeCtx()
  ctx.get = (name) => {
    if (name === 'subprocess') {
      return {
        spawn(spec) {
          spawned.push(spec)
          const isPipe = spec.argv[1] === 'pipe'
          return {
            done: Promise.resolve({ exitCode: isPipe ? 0 : 3 }),
            terminate() {},
            collected: {
              stdout: { readFrom: () => ({ text: isPipe ? 'small' : 'rtk git status' }) },
              stderr: { readFrom: () => ({ text: '' }) }
            }
          }
        }
      }
    }
    return undefined
  }
  apply(ctx, { mode: 'rewrite', compressThresholdBytes: 1, compressMinSavingsBytes: 0, compressMinSavingsPercent: 1 })
  const pre = listeners['tools/pre-execute'][0]
  const post = listeners['tools/post-execute'][0]
  const exec = { name: 'ops_bash', arguments: { command: 'git status' } }
  await pre(exec, async () => 'allow')
  assert.equal(exec.arguments.command, 'rtk git status')

  const result = { isError: false, content: [{ type: 'text', text: 'x'.repeat(2000) }] }
  const out = await post(exec, result, async () => ({ kind: 'accept', content: result.content, additionalContexts: ['keep'] }))
  assert.deepEqual(spawned.length, 1, 'only rtk rewrite ran, rtk pipe did not')
  assert.equal(out.additionalContexts?.[0], 'keep')
  assert.match(out.content[0].text, /^\[rtk\] ran: rtk git status\nx{2000}$/)

  // mode auto compresses the same non-rewritten text through rtk pipe
  const auto = makeCtx()
  auto.ctx.get = ctx.get
  spawned.length = 0
  apply(auto.ctx, { compressThresholdBytes: 10, compressMinSavingsBytes: 0 })
  const postAuto = auto.listeners['tools/post-execute'][0]
  const outAuto = await postAuto({ name: 'ops_bash', arguments: { command: 'echo hi' } }, result, async () => ({
    kind: 'accept',
    content: result.content
  }))
  assert.equal(spawned.length, 1)
  assert.equal(spawned[0].argv[1], 'pipe')
  assert.equal(outAuto.content[0].text, 'small')
  assert.ok(registered.some((t) => t.name === 'rtk_stats'))
})

function subprocessRt({ stdout = '', stderr = '', exitCode = 0 } = {}) {
  const calls = []
  return {
    calls,
    rt: {
      subprocess: {
        spawn(spec) {
          calls.push(spec)
          return {
            done: Promise.resolve({ exitCode }),
            terminate() {},
            collected: {
              stdout: { readFrom: () => ({ text: stdout }) },
              stderr: { readFrom: () => ({ text: stderr }) }
            }
          }
        }
      }
    }
  }
}

test('L3: runtime package exports match lib/types/index.d.ts declarations and inject has no hard subprocess', async () => {
  const plugin = await import('../lib/index.js')
  const cfgMod = await import('../lib/config.js')
  assert.equal(typeof plugin.normalizeConfig, 'function')
  assert.equal(plugin.normalizeConfig, cfgMod.normalizeConfig)
  assert.deepEqual(plugin.KNOWN_SHELL_TOOLS, cfgMod.KNOWN_SHELL_TOOLS)
  assert.deepEqual(plugin.KNOWN_FILE_TOOLS, cfgMod.KNOWN_FILE_TOOLS)
  assert.equal(plugin.AWARENESS_TEXT, cfgMod.AWARENESS_TEXT)
  assert.equal(typeof plugin.buildConfigSchema, 'function')
  assert.ok(!plugin.inject.includes('subprocess'), 'subprocess must be optional so shell fallback works when service absent')
  assert.ok(!plugin.inject.includes('commands'), 'commands must be optional so headless hosts load cleanly')
  assert.ok(!plugin.inject.includes('sandboxPolicy'))
  assert.ok(!plugin.inject.includes('workingDirectory'))
})

test('L2: downstream next() sync throw / rejection propagates unchanged and next is called exactly once', async () => {
  // Probe returns exit 3 rewrite so the hook actually reaches next() after mutating exec.arguments.
  const { ctx, listeners } = makeCtx()
  ctx.get = (name) => (name === 'subprocess' ? subprocessRt({ stdout: 'rtk git status', exitCode: 3 }).rt.subprocess : undefined)
  apply(ctx)
  const pre = listeners['tools/pre-execute'][0]
  const boom = new Error('downstream sync boom')

  for (const target of ['ops_bash', 'unknown_non_shell_tool']) {
    let calls = 0
    const exec = { name: target, arguments: Object.freeze({ command: 'git status' }) }
    await assert.rejects(
      pre(exec, () => {
        calls += 1
        throw boom
      }),
      (err) => err === boom
    )
    assert.equal(calls, 1, `next must be called once for ${target} even when downstream throws synchronously`)

    const asyncBoom = new Error(`async boom for ${target}`)
    calls = 0
    await assert.rejects(
      pre({ name: target, arguments: { command: 'git status' } }, () => {
        calls += 1
        return Promise.reject(asyncBoom)
      }),
      (err) => err === asyncBoom
    )
    assert.equal(calls, 1)
  }
})

test('L2: rtk rewrite exit 2 with message throws block error without calling next', async () => {
  const { ctx, listeners } = makeCtx()
  ctx.get = (name) =>
    name === 'subprocess'
      ? subprocessRt({ stdout: '', stderr: 'force push denied by policy', exitCode: 2 }).rt.subprocess
      : undefined
  apply(ctx)
  const pre = listeners['tools/pre-execute'][0]
  let nextCalls = 0
  await assert.rejects(
    pre({ name: 'ops_bash', arguments: Object.freeze({ command: 'git push -f' }) }, () => {
      nextCalls += 1
      return { kind: 'allow' }
    }),
    /blocked by rtk pipeline rule: force push denied by policy/
  )
  assert.equal(nextCalls, 0)
})

test('L1: pre-execute probe cwd uses workingDirectory.ensure (dynamic session cwd), matching actual execution dir', async () => {
  const { ctx, listeners } = makeCtx()
  const dynamicDir = process.cwd()
  let probedCwd
  ctx.get = (name) => {
    if (name === 'subprocess') {
      return {
        spawn(spec) {
          probedCwd = spec.cwd
          return {
            done: Promise.resolve({ exitCode: 0 }),
            terminate() {},
            collected: { stdout: { readFrom: () => ({ text: 'rtk git status' }) }, stderr: { readFrom: () => ({ text: '' }) } }
          }
        }
      }
    }
    if (name === 'workingDirectory') {
      return {
        get: () => 'D:\\nonexistent-header-only',
        ensure: async (agent) => (agent ? dynamicDir : 'D:\\fallback')
      }
    }
    return undefined
  }
  apply(ctx)
  const pre = listeners['tools/pre-execute'][0]
  const exec = {
    name: 'ops_bash',
    agent: { session: { header: { cwd: 'D:\\old-header-cwd' } } },
    arguments: Object.freeze({ command: 'git status' })
  }
  await pre(exec, async () => ({ kind: 'allow' }))
  assert.equal(exec.arguments.command, 'rtk git status')
  assert.equal(probedCwd, dynamicDir, 'probe must run in dynamic workingDirectory cwd, not header.cwd')
})

test('L4: excludeTools ["pwsh"] disables BOTH pwsh rewriting and pwsh shadowing', async () => {
  const { ctx, shellCalls, listeners } = makeCtx({ hasStockPwsh: true })
  apply(ctx, { excludeTools: ['pwsh'] })
  assert.equal(listeners['agent/created'], undefined, 'excludeTools pwsh must not install pwsh shadow listener')
  assert.equal(typeof ctx.shell?.execute, 'function')
  assert.equal(shellCalls.length, 0)

  const pre = listeners['tools/pre-execute'][0]
  const exec = { name: 'pwsh', arguments: Object.freeze({ command: 'git status' }) }
  await pre(exec, async () => ({ kind: 'allow' }))
  assert.equal(exec.arguments.command, 'git status')
  assert.equal(shellCalls.length, 0)
})

test('L5: native pwsh shadow delegates to stock tool preserving run_in_background, escalation, schema and presentation', async () => {
  const { validateJsonSchemaValue } = await import(
    'file:///C:/nvm4w/nodejs/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-tools/lib/index.js'
  )
  const nativeCalls = []
  const stockOutput = {
    schema: {
      oneOf: [
        {
          type: 'object',
          properties: { kind: { type: 'string', const: 'background' }, jobId: { type: 'string' }, cwd: { type: 'string' } },
          required: ['kind', 'jobId', 'cwd'],
          additionalProperties: false
        },
        {
          type: 'object',
          properties: {
            kind: { type: 'string', const: 'foreground' },
            cwd: { type: 'string' },
            exitCode: { type: 'integer' }
          },
          required: ['kind', 'cwd', 'exitCode'],
          additionalProperties: false
        }
      ]
    },
    render: (_args, v) => [{ type: 'text', text: v.kind === 'background' ? `job ${v.jobId}` : `exit ${v.exitCode}` }]
  }
  const stockPwsh = {
    name: 'pwsh',
    description: 'Stock PowerShell tool.',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string' },
        description: { type: 'string' },
        timeoutMs: { type: 'number' },
        workdir: { type: 'string' },
        run_in_background: { type: 'boolean' },
        sandbox_permissions: { type: 'string', enum: ['workspace-write', 'danger-full-access'] },
        justification: { type: 'string' }
      },
      required: ['description', 'command']
    },
    output: stockOutput,
    presentCall: (args) => ({ card: 'terminal', title: args.command }),
    presentResult: (args, value) => ({ card: 'terminal', value }),
    async execute(args, exec) {
      // Simulate native escalation approval + canonical result contract.
      nativeCalls.push({ args, exec })
      if (args.run_in_background === true) {
        return { kind: 'background', jobId: 'job-42', cwd: process.cwd() }
      }
      return { kind: 'foreground', cwd: process.cwd(), exitCode: 0 }
    }
  }

  const { ctx, registered } = makeCtx({ hasStockPwsh: true })
  ctx.tools.get = (name) => (name === 'pwsh' ? stockPwsh : undefined)
  ctx.get = (name) => {
    if (name === 'subprocess') {
      return subprocessRt({ stdout: 'rtk git status', exitCode: 3 }).rt.subprocess
    }
    return undefined
  }

  const agentRegistered = []
  let agentListeners = {}
  const agentCtx = {
    tools: {
      register(def) {
        agentRegistered.push(def)
        return () => {}
      },
      get: (name) => (name === 'pwsh' ? stockPwsh : undefined)
    },
    on(event, cb) {
      ;(agentListeners[event] ??= []).push(cb)
      return () => {}
    }
  }
  ctx.on('agent/created', (cb) => {
    agentListeners.created = cb
  })
  // Use apply's agent/created wiring via captured listener list:
  const createdHandlers = []
  ctx.on = (event, cb) => {
    if (event === 'agent/created') createdHandlers.push(cb)
  }
  apply(ctx, {})
  assert.equal(createdHandlers.length, 1)
  createdHandlers[0]({ agent: { ctx: agentCtx, session: { header: { cwd: process.cwd() } } } })
  assert.equal(agentRegistered.length, 1)
  const shadow = agentRegistered[0]
  assert.equal(shadow.name, 'pwsh')
  assert.deepEqual(shadow.parameters, stockPwsh.parameters, 'shadow must expose native parameter schema including run_in_background and sandbox_permissions')
  assert.equal(shadow.output, stockPwsh.output, 'shadow must expose native output schema and renderer (incl. cwd, kind contracts)')
  assert.equal(shadow.presentCall, stockPwsh.presentCall)
  assert.equal(shadow.presentResult, stockPwsh.presentResult)

  // 1. Background: native execute receives original command verbatim and returns background oneOf value.
  const bgArgs = { command: 'git status', description: 'Run background git', run_in_background: true, timeoutMs: 60000 }
  const bgResult = await shadow.execute(bgArgs, { signal: new AbortController().signal })
  assert.deepEqual(bgResult, { kind: 'background', jobId: 'job-42', cwd: process.cwd() })
  assert.equal(nativeCalls[0].args.command, 'git status', 'background command must not be rewritten or prefixed')
  assert.deepEqual(validateJsonSchemaValue(stockOutput.schema, bgResult, 'value'), [])

  // 2. Escalation foreground: sandbox_permissions + justification passed straight to native execute (host approval preserved).
  const escArgs = {
    command: 'git status',
    description: 'Elevated git status',
    sandbox_permissions: 'danger-full-access',
    justification: 'Need to read protected path'
  }
  const execDirect = { signal: new AbortController().signal }
  const escResult = await shadow.execute(escArgs, execDirect)
  assert.deepEqual(escResult, { kind: 'foreground', cwd: process.cwd(), exitCode: 0 })
  assert.equal(nativeCalls[1].args.sandbox_permissions, 'danger-full-access')
  assert.equal(nativeCalls[1].args.justification, 'Need to read protected path')
  assert.equal(nativeCalls[1].args.command, 'rtk git status', 'foreground direct call was rewritten through RTK')
  assert.doesNotMatch(nativeCalls[1].args.command, /\$__dshrtk_prev_eap/, 'default dbRedirect:false must not inject DB prelude into foreground commands (N4)')
  assert.deepEqual(validateJsonSchemaValue(stockOutput.schema, escResult, 'value'), [])

  // 3. Via pre-execute hook: single probe, exec.arguments swapped, shadow delegates rewritten command to native execute.
  const preDecisionCallsBefore = nativeCalls.length
  const execViaHook = { name: 'pwsh', arguments: Object.freeze({ command: 'git status', description: 'Via hook' }), signal: new AbortController().signal }
  await shadow.execute(execViaHook.arguments, execViaHook) // preDecision absent for this exec -> probes once
  assert.equal(nativeCalls.length, preDecisionCallsBefore + 1)
})

test('L5: pre-execute hook + native pwsh shadow together probe rtk rewrite only once', async () => {
  let rewriteProbes = 0
  const { ctx } = makeCtx({ hasStockPwsh: true })
  ctx.get = (name) => {
    if (name === 'subprocess') {
      return {
        spawn() {
          rewriteProbes += 1
          return {
            done: Promise.resolve({ exitCode: 3 }),
            terminate() {},
            collected: { stdout: { readFrom: () => ({ text: 'rtk git status' }) }, stderr: { readFrom: () => ({ text: '' }) } }
          }
        }
      }
    }
    return undefined
  }
  const nativeCommands = []
  const stockPwsh = {
    name: 'pwsh',
    description: 'Stock PowerShell.',
    parameters: { type: 'object', properties: { command: { type: 'string' }, description: { type: 'string' } }, required: ['command', 'description'] },
    output: { schema: { type: 'object', properties: { kind: { type: 'string' } } }, render: () => [] },
    async execute(args) {
      nativeCommands.push(args.command)
      return { kind: 'foreground', cwd: process.cwd(), exitCode: 0 }
    }
  }
  ctx.tools.get = (name) => (name === 'pwsh' ? stockPwsh : undefined)
  const createdHandlers = []
  ctx.on = (event, cb) => {
    if (event === 'agent/created') createdHandlers.push(cb)
  }
  const preHandlers = []
  const rawOn = (event, cb) => {
    if (event === 'tools/pre-execute') preHandlers.push(cb)
    else if (event === 'agent/created') createdHandlers.push(cb)
  }
  ctx.on = rawOn
  apply(ctx, {})
  let shadow
  createdHandlers[0]({
    agent: {
      ctx: {
        tools: {
          register(def) { shadow = def; return () => {} },
          get(name) { return name === 'pwsh' ? stockPwsh : undefined }
        },
        on() {}
      },
      session: { header: { cwd: process.cwd() } }
    }
  })
  const exec = { name: 'pwsh', arguments: Object.freeze({ command: 'git status', description: 'Show git status' }), signal: new AbortController().signal }
  await preHandlers[0](exec, async () => ({ kind: 'allow' }))
  assert.match(exec.arguments.command, /^rtk git status/)
  await shadow.execute(exec.arguments, exec)
  assert.equal(rewriteProbes, 1, 'pwsh via pre-execute + shadow must probe rtk rewrite exactly once')
  assert.equal(nativeCommands.length, 1)
  assert.ok(nativeCommands[0].endsWith('rtk git status'), 'delegated command ends with rewritten command: ' + nativeCommands[0].slice(-80))
})

test('L6: when subprocess service is absent from ctx, plugin loads and rewrites via shell seam fallback', async () => {
  const { ctx, shellCalls, listeners } = makeCtx()
  ctx.get = () => undefined // no subprocess, no sandboxPolicy, no workingDirectory
  apply(ctx)
  assert.ok(listeners['tools/pre-execute'])
  const exec = { name: 'ops_bash', arguments: Object.freeze({ command: 'git status' }) }
  await listeners['tools/pre-execute'][0](exec, async () => ({ kind: 'allow' }))
  assert.equal(exec.arguments.command, 'rtk git status')
  assert.equal(shellCalls.length, 1, 'shell seam fallback ran when subprocess service absent')
})

test('pre-execute skips run_in_background:true commands and counts backgroundSkipped', async () => {
  const { ctx, listeners, registered } = makeCtx()
  let probes = 0
  ctx.get = (name) => name === 'subprocess' ? {
    spawn() {
      probes += 1
      return {
        done: Promise.resolve({ exitCode: 3 }),
        collected: { stdout: { readFrom: () => ({ text: 'rtk npm run dev' }) }, stderr: { readFrom: () => ({ text: '' }) } }
      }
    }
  } : undefined
  apply(ctx)
  const bgExec = { name: 'pwsh', arguments: Object.freeze({ command: 'npm run dev', run_in_background: true }) }
  await listeners['tools/pre-execute'][0](bgExec, async () => ({ kind: 'allow' }))
  assert.equal(probes, 0, 'background command must not be probed by pre-execute')
  assert.equal(bgExec.arguments.command, 'npm run dev')

  const stats = registered.find((t) => t.name === 'rtk_stats')
  const snap = JSON.parse((await stats.execute({ action: 'plugin', format: 'json' }, {})).stdout.text)
  assert.equal(snap.counters.backgroundSkipped, 1)
})

test('pre-execute tracks privacy-safe bypassAfterRewrite without storing raw commands', async () => {
  const { ctx, listeners, registered } = makeCtx()
  ctx.get = (name) => name === 'subprocess' ? subprocessRt({ stdout: 'rtk git status', exitCode: 3 }).rt.subprocess : undefined
  apply(ctx)
  const pre = listeners['tools/pre-execute'][0]
  const exec1 = { name: 'ops_bash', arguments: Object.freeze({ command: 'git status' }) }
  await pre(exec1, async () => ({ kind: 'allow' }))
  assert.equal(exec1.arguments.command, 'rtk git status')

  const exec2 = { name: 'ops_bash', arguments: Object.freeze({ command: 'RTK_DISABLED=1 git status' }) }
  await pre(exec2, async () => ({ kind: 'allow' }))
  assert.equal(exec2.arguments.command, 'RTK_DISABLED=1 git status')

  // Repeating bypass must not double-count the consumed entry.
  const exec3 = { name: 'ops_bash', arguments: Object.freeze({ command: 'RTK_DISABLED=1 git status' }) }
  await pre(exec3, async () => ({ kind: 'allow' }))

  const stats = registered.find((t) => t.name === 'rtk_stats')
  const jsonText = (await stats.execute({ action: 'plugin', format: 'json' }, {})).stdout.text
  const snap = JSON.parse(jsonText)
  assert.equal(snap.counters.bypassAfterRewrite, 1)
  assert.doesNotMatch(jsonText, /git status/, 'metrics snapshot must never store command strings')
})

test('hookAudit:true forwards RTK_HOOK_AUDIT=1 to subprocess and shell fallback while erasing RTK_REWRITE_HOST', async () => {
  const seenSubEnv = []
  const { ctx, listeners } = makeCtx()
  ctx.get = (name) => name === 'subprocess' ? {
    spawn(req) {
      seenSubEnv.push(req.env)
      return {
        done: Promise.resolve({ exitCode: 1 }),
        collected: { stdout: { readFrom: () => ({ text: '' }) }, stderr: { readFrom: () => ({ text: '' }) } }
      }
    }
  } : undefined
  apply(ctx, { hookAudit: true })
  await listeners['tools/pre-execute'][0]({ name: 'ops_bash', arguments: Object.freeze({ command: 'echo hi' }) }, async () => ({ kind: 'allow' }))
  assert.equal(seenSubEnv[0].RTK_HOOK_AUDIT, '1')
  assert.equal(seenSubEnv[0].RTK_REWRITE_HOST, undefined)

  const fb = makeCtx()
  fb.ctx.get = () => undefined
  apply(fb.ctx, { hookAudit: true })
  await fb.listeners['tools/pre-execute'][0]({ name: 'ops_bash', arguments: Object.freeze({ command: 'echo hi' }) }, async () => ({ kind: 'allow' }))
  assert.equal(fb.shellCalls[0].env.RTK_HOOK_AUDIT, '1')
  assert.equal(fb.shellCalls[0].env.RTK_REWRITE_HOST, '')
})

test('bash dialect works on rtk, rtk_stats and rtk_recall without PowerShell prelude syntax', async () => {
  const bashCalls = []
  const { ctx, registered } = makeCtx()
  ctx.shell = {
    program: { dialect: 'bash', executable: '/bin/bash' },
    resolve: (r) => r,
    async execute(spec) {
      bashCalls.push(spec.command)
      return { async result() { return { exitCode: 0, signal: null, timedOut: false, aborted: false, timeoutMs: 0, stdout: { text: 'ok\n', truncated: false }, stderr: { text: '', truncated: false } } } }
    }
  }
  apply(ctx)
  await registered.find((t) => t.name === 'rtk').execute({ command: 'git status', description: 'status' }, {})
  await registered.find((t) => t.name === 'rtk_stats').execute({ action: 'gain' }, {})
  await registered.find((t) => t.name === 'rtk_recall').execute({ hash: 'abcd1234', grep: "foo'bar" }, {})
  assert.equal(bashCalls.length, 3)
  for (const cmd of bashCalls) {
    assert.doesNotMatch(cmd, /\$__dshrtk_prev_eap/, 'bash command must never include PowerShell prelude')
  }
  assert.match(bashCalls[0], /^RTK_DB_PATH='.*' rtk git status$/)
  assert.match(bashCalls[1], /__dshrtk_ok=0/)
  assert.match(bashCalls[2], /--grep 'foo'\\''bar'/)
})

test('live volatile config hot-reloads mode without remounting hooks or pwsh shadow', async () => {
  let modeVal = 'auto'
  const modeRef = Object.freeze({ get: () => modeVal })
  const { ctx, listeners } = makeCtx()
  let probes = 0
  ctx.get = (name) => name === 'subprocess' ? {
    spawn() {
      probes += 1
      return {
        done: Promise.resolve({ exitCode: 3 }),
        collected: { stdout: { readFrom: () => ({ text: 'rtk git status' }) }, stderr: { readFrom: () => ({ text: '' }) } }
      }
    }
  } : undefined
  apply(ctx, { mode: modeRef })

  const exec1 = { name: 'ops_bash', arguments: Object.freeze({ command: 'git status' }) }
  await listeners['tools/pre-execute'][0](exec1, async () => ({ kind: 'allow' }))
  assert.equal(exec1.arguments.command, 'rtk git status')
  assert.equal(probes, 1)

  modeVal = 'off'
  const exec2 = { name: 'ops_bash', arguments: Object.freeze({ command: 'git status' }) }
  await listeners['tools/pre-execute'][0](exec2, async () => ({ kind: 'allow' }))
  assert.equal(exec2.arguments.command, 'git status')
  assert.equal(probes, 1, 'volatile mode=off must stop rewriting immediately')
})

test('rtk, rtk_stats and rtk_recall expose DSH presentCall / presentResult cards', () => {
  const { ctx, registered } = makeCtx()
  apply(ctx)
  const rtkTool = registered.find((t) => t.name === 'rtk')
  const statsTool = registered.find((t) => t.name === 'rtk_stats')
  const recallTool = registered.find((t) => t.name === 'rtk_recall')
  const rtkCall = rtkTool.presentCall({ command: 'git status', description: 'Status', workdir: 'D:/repo' })
  assert.deepEqual(rtkCall, { card: 'terminal', title: 'rtk git status', description: 'Status', cwd: 'D:/repo' })
  const rtkRes = rtkTool.presentResult({}, { content: [{ type: 'text', text: 'clean' }], value: { exitCode: 0 } })
  assert.deepEqual(rtkRes, { card: 'terminal', output: 'clean', exitCode: 0 })
  assert.deepEqual(
    rtkTool.presentResult({}, { content: [{ type: 'text', text: 'clean' }], meta: { exitCode: 0 }, value: { exitCode: 1 } }),
    { card: 'terminal', output: 'clean', exitCode: 0 },
    'meta.exitCode must take precedence over value.exitCode (including 0)'
  )
  assert.deepEqual(
    rtkTool.presentResult({}, { content: [{ type: 'text', text: 'clean' }], value: { exitCode: 3 } }),
    { card: 'terminal', output: 'clean', exitCode: 3 },
    'fall back to value.exitCode when meta is missing'
  )
  assert.deepEqual(
    rtkTool.presentResult({}, { content: [{ type: 'text', text: 'clean\n' }], isError: false }),
    { card: 'terminal', output: 'clean\n', exitCode: 0 },
    'real DSH ToolResult without meta/value defaults exitCode to 0'
  )
  assert.deepEqual(
    rtkTool.presentResult({}, { content: [{ type: 'text', text: 'oops\n[exit code: 2]' }], isError: false }),
    { card: 'terminal', output: 'oops', exitCode: 2 },
    'parses trailing [exit code: N] marker when meta/value are absent'
  )
  const sigCard = rtkTool.presentResult({}, { content: [{ type: 'text', text: 'aborted\n[killed by signal: SIGTERM]' }], isError: false })
  assert.deepEqual(sigCard, { card: 'terminal', output: 'aborted', signal: 'SIGTERM' })
  assert.equal('exitCode' in sigCard, false, 'signal and exitCode must be mutually exclusive')
  assert.deepEqual(
    rtkTool.presentResult({}, { content: [{ type: 'text', text: 'plain' }], meta: { exitCode: 7 }, isError: false }),
    { card: 'terminal', output: 'plain', exitCode: 7 }
  )

  const statsCall = statsTool.presentCall({ action: 'plugin' })
  assert.equal(statsCall.card, 'generic')
  assert.equal(statsCall.title, 'RTK stats · plugin')
  const statsRes = statsTool.presentResult({}, { content: [{ type: 'text', text: 'ok' }] })
  assert.deepEqual(statsRes, { card: 'generic', content: [{ type: 'text', text: 'ok' }] })

  const recallCall = recallTool.presentCall({ hash: 'abcd1234' })
  assert.equal(recallCall.title, 'RTK recall · abcd1234')
  assert.equal(recallTool.presentCall({ list: true }).title, 'RTK recall · list')
})
