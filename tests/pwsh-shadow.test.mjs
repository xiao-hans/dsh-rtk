import { test } from 'node:test'
import assert from 'node:assert/strict'

import { installPwshShadowLifecycle, registerPwshTool } from '../lib/pwsh-tool.js'
import { normalizeConfig } from '../lib/config.js'
import { findGitBashWithRtk, deriveGitBashCandidates, isWslSystemBash } from '../scripts/git-bash.mjs'

function makeNativePwsh({ jobs = undefined, label = 'stock-v1', extras = {} } = {}) {
  const parameters = {
    type: 'object',
    required: ['command'],
    properties: { command: { type: 'string', description: 'cmd' } },
    additionalProperties: false
  }
  if (jobs !== undefined) {
    parameters.properties.run_in_background = {
      type: 'boolean',
      description: 'Run in background as a job'
    }
  }
  const calls = []
  const presentCall = (args) => ({ type: 'generic', title: `${label}: ${args.command}` })
  const presentResult = (_args, result) => result
  return {
    calls,
    presentCall,
    presentResult,
    def: {
      name: 'pwsh',
      description: `Stock ${label}`,
      parameters,
      output: {
        schema: { type: 'object' },
        render: (_args, value) => [{ type: 'text', text: String(value?.stdout ?? value) }]
      },
      presentCall,
      presentResult,
      timeoutMs: 60000,
      ...extras,
      async execute(args, exec) {
        if (args.run_in_background === true) {
          if (jobs === undefined) {
            throw new Error('TOOL_CONTEXT_UNAVAILABLE: background jobs unavailable')
          }
          const job = jobs.start({ label: args.description || args.command })
          calls.push({ kind: 'background', args, exec })
          return { value: { kind: 'job', id: job } }
        }
        calls.push({ kind: 'foreground', args, exec })
        return { value: { stdout: `ran:${args.command}`, label, backgroundReady: jobs !== undefined } }
      }
    }
  }
}

const services = {
  shell: { resolve: (r) => r, async execute() { throw new Error('unexpected shell seam') } },
  shellEnv: { collect: () => ({}) },
  getSubprocess: () => ({
    spawn({ argv }) {
      return {
        async result() {
          return { exitCode: 1, signal: null, timedOut: false, aborted: false, stdout: { text: '' }, stderr: { text: '' } }
        },
        terminate() {}
      }
    }
  })
}

test('N2: pwsh shadow survives jobs late-mount re-registration of stock pwsh (schema, background, presentCall)', async () => {
  const v1 = makeNativePwsh({ jobs: undefined, label: 'no-jobs' })
  let currentPreset = v1.def
  const presetLayer = { tools: { get: (n) => (n === 'pwsh' ? currentPreset : undefined) } }
  const agentRegistrations = []
  const agentLayer = {
    tools: {
      get(n) {
        if (n !== 'pwsh') return undefined
        return agentRegistrations.filter((e) => !e.disposed).at(-1)?.def
      }
    }
  }

  const handlers = new Map()
  const ctx = {
    on(event, fn) {
      if (!handlers.has(event)) handlers.set(event, [])
      handlers.get(event).push(fn)
    }
  }
  const fire = (event, payload) => {
    for (const fn of handlers.get(event) || []) fn(payload)
  }

  const agent = { id: 'agent-1' }
  const agentCtx = {
    // assigned below

    tools: {
      register(def) {
        const entry = { def, disposed: false }
        agentRegistrations.push(entry)
        return () => {
          if (!entry.disposed) {
            entry.disposed = true
            fire('tools/change')
          }
        }
      },
      get(name) {
        if (name !== 'pwsh') return undefined
        return agentLayer.tools.get('pwsh') ?? currentPreset
      },
      layers: {
        global: { tools: { get: () => undefined } },
        chainLayers(scope) {
          return scope === agent ? [presetLayer, agentLayer] : [presetLayer]
        }
      }
    }
  }
  agent.ctx = agentCtx

  const cfg = normalizeConfig({ semanticGuard: false })
  const lifecycle2 = installPwshShadowLifecycle(ctx, services, cfg)
  fire('agent/created', { agent })
  assert.equal(agentRegistrations.filter((e) => !e.disposed).length, 1, 'exactly one wrapper registered')
  const wrapper = agentRegistrations.filter((e) => !e.disposed).at(-1).def
  assert.equal(agentRegistrations.filter((e) => !e.disposed).length, 1, 'exactly one wrapper registered')
  assert.equal(wrapper.parameters.properties.run_in_background, undefined, 'before jobs mount, schema reflects stock v1')
  assert.match(wrapper.presentCall({ command: 'git status' }).title, /^no-jobs: git status$/)

  // 2. Jobs service mounts and tool-pwsh re-registers stock pwsh in preset scope.
  const jobs = { start: ({ label }) => `job-${label}` }
  const v2 = makeNativePwsh({ jobs, label: 'with-jobs' })
  currentPreset = v2.def
  fire('tools/change')

  // Still exactly ONE registration in the agent scope (no duplicate re-register), same wrapper object.
  assert.equal(agentRegistrations.filter((e) => !e.disposed).length, 1)
  assert.equal(agentRegistrations.filter((e) => !e.disposed)[0].def, wrapper, 'wrapper identity is stable')
  assert.ok(wrapper.parameters.properties.run_in_background, 'shadow schema updates live to v2 run_in_background')
  assert.equal(wrapper.presentCall, v2.def.presentCall, 'presentCall follows latest stock')
  assert.match(wrapper.presentCall({ command: 'npm test' }).title, /^with-jobs: npm test$/)

  // 3. Background call delegates verbatim to the NEW native execute (jobs available), no rewrite prefix.
  const bgRes = await wrapper.execute(
    { command: 'npm test --watch', description: 'tests', run_in_background: true },
    { signal: new AbortController().signal }
  )
  assert.equal(bgRes.value.kind, 'job')
  assert.equal(v2.calls.at(-1).args.command, 'npm test --watch', 'background command runs verbatim (no rtk/DB prefix)')
  assert.equal(v1.calls.length, 0, 'old stale native execute is never called again')

  // 4. Agent disposal disposes our single wrapper cleanly.
  fire('agent/disposed', { agent })
  assert.equal(agentRegistrations.every((e) => e.disposed), true)
  lifecycle2.stop()
})

test('N2: pwsh shadow falls back to tools.get when layers API is absent and never overwrites own wrapper with itself', async () => {
  const v1 = makeNativePwsh({ jobs: undefined, label: 'no-jobs' })
  const handlers = new Map()
  let stockVisible = v1.def
  let wrapper
  const ctx = { on(e, fn) { (handlers.get(e) ?? handlers.set(e, []).get(e)).push(fn) } }
  const agentCtx = {
    tools: {
      register(def) { wrapper = def; return () => {} },
      get(name) { return name === 'pwsh' ? (stockVisible === wrapper ? wrapper : stockVisible) : undefined }
    }
  }
  const lifecycle = installPwshShadowLifecycle(ctx, services, normalizeConfig({ semanticGuard: false }))
  const agent = { ctx: agentCtx }
  handlers.get('agent/created')[0]({ agent })
  assert.ok(wrapper)

  const v2 = makeNativePwsh({ jobs: {}, label: 'v2' })
  stockVisible = v2.def
  handlers.get('tools/change')[0]()
  assert.equal(wrapper.parameters.properties.run_in_background !== undefined, true)
  const r = await wrapper.execute({ command: 'echo hi' }, { signal: new AbortController().signal })
  assert.equal(r.value.label, 'v2')
  lifecycle.stop()
})

test('N4: pwsh wrapper only injects RTK_DB_PATH prelude when dbRedirect:true and keeps clean display', async () => {
  const v = makeNativePwsh({ jobs: { start: ({ label }) => `job-${label}` }, label: 'v' })
  const stock = v.def
  const makeSubHandle = () => ({
    done: Promise.resolve({ exitCode: 0 }),
    collected: {
      stdout: { readFrom: () => ({ text: 'rtk git status' }) },
      stderr: { readFrom: () => ({ text: '' }) }
    },
    terminate() {}
  })
  const svc = {
    ...services,
    getSubprocess: () => ({ spawn: makeSubHandle })
  }

  // Default dbRedirect=false: native wrapper must NOT add prelude.
  const regs1 = []
  const { definition: w1 } = registerPwshTool({ tools: { register(d) { regs1.push(d); return () => {} } } }, svc, normalizeConfig({ semanticGuard: false }), stock)
  await w1.execute({ command: 'git status', description: 'status' }, { signal: new AbortController().signal })
  assert.equal(v.calls.at(-1).args.command, 'rtk git status')
  assert.match(w1.presentCall({ command: 'rtk git status' }).title, /: rtk git status$/)

  // Explicit dbRedirect=true: native wrapper adds prelude on foreground, NEVER on background.
  v.calls.length = 0
  const { definition: w2 } = registerPwshTool({ tools: { register(d) { regs1.push(d); return () => {} } } }, svc, normalizeConfig({ dbRedirect: true, semanticGuard: false }), stock)
  await w2.execute({ command: 'git status' }, { signal: new AbortController().signal })
  assert.match(v.calls.at(-1).args.command, /\$__dshrtk_prev_eap/)
  assert.match(v.calls.at(-1).args.command, /rtk git status$/)
  await w2.execute({ command: 'git status', run_in_background: true }, { signal: new AbortController().signal })
  assert.equal(v.calls.at(-1).args.command, 'git status', 'background command has no prelude even with dbRedirect:true')
})

test('N1: rtk_recall propagates exec.signal cancellation and AbortError while still degrading for missing rtk', async () => {
  const { registerRtkRecallTool } = await import('../lib/recall-tool.js')

  const runWith = async ({ execImpl, signal }) => {
    const reg = []
    const ctx = { tools: { register(def) { reg.push(def); return () => {} } } }
    const shell = {
      resolve: (r) => r,
      async execute(req) {
        return execImpl(req, signal)
      }
    }
    registerRtkRecallTool(ctx, { shell, shellEnv: { collect: () => ({}) } })
    return reg[0].execute({ hash: 'abcd1234' }, { signal })
  }

  // 1. AbortError from shell execution must reject, not become friendly exitCode 1.
  await assert.rejects(
    runWith({
      signal: new AbortController().signal,
      execImpl: async () => {
        const e = new Error('aborted')
        e.name = 'AbortError'
        throw e
      }
    }),
    (err) => err.name === 'AbortError'
  )

  // 2. Aborted signal with generic error must reject too.
  const ac = new AbortController()
  ac.abort()
  await assert.rejects(
    runWith({
      signal: ac.signal,
      execImpl: async () => {
        throw new Error('process killed')
      }
    }),
    /process killed/
  )

  // 3. Ordinary missing-rtk error still degrades to friendly message.
  const fallback = await runWith({
    signal: new AbortController().signal,
    execImpl: async () => {
      throw new Error('spawn rtk ENOENT')
    }
  })
  assert.equal(fallback.exitCode, 1)
  assert.match(fallback.stderr.text, /rtk recall/i)
  assert.equal(fallback.aborted, false)
})

test('Extra: Git Bash discovery derives paths from git location, rejects System32 WSL bash, and probes real rtk', () => {
  assert.equal(isWslSystemBash('C:\\Windows\\System32\\bash.exe'), true)
  assert.equal(isWslSystemBash('C:/Windows/System32/bash.exe'), true)
  assert.equal(isWslSystemBash('C:\\Windows\\Sysnative\\bash.exe'), true)
  assert.equal(isWslSystemBash('D:\\Git\\bin\\bash.exe'), false)
  assert.equal(isWslSystemBash('D:\\Git\\usr\\bin\\bash.exe'), false)

  const candidates = deriveGitBashCandidates(['D:\\Git\\mingw64\\bin\\git.exe', 'C:\\Windows\\System32\\git.exe'], { platform: 'win32' })
  assert.ok(candidates.includes('D:\\Git\\bin\\bash.exe') || candidates.some((c) => c.replaceAll('\\', '/') === 'D:/Git/bin/bash.exe'))
  assert.equal(candidates.some((c) => isWslSystemBash(c)), false)

  // findGitBashWithRtk skips candidates where rtk is absent and never probes WSL System32 bash.
  const spawned = []
  const found = findGitBashWithRtk({
    platform: 'win32',
    env: { PATH: 'D:\\Git\\cmd' },
    exists: (p) => /bin[\\/]bash\.exe$/i.test(p),
    spawn(cmd, args) {
      spawned.push(cmd)
      if (cmd === 'where') return { status: 0, stdout: 'D:\\Git\\cmd\\git.exe\r\n' }
      if (/usr[\\/]bin[\\/]bash\.exe$/i.test(cmd)) {
        return { status: 0, stdout: 'rtk 1.3.0\n' }
      }
      return { status: 1, stdout: '' }
    }
  })
  assert.ok(found && /bash\.exe$/i.test(found.bashPath))
  assert.ok(spawned.every((c) => !isWslSystemBash(c)))

  // When no bash can run rtk, returns null (so live-verify records SKIP, never a false PASS).
  const none = findGitBashWithRtk({
    platform: 'win32',
    env: { PATH: 'D:\\Git\\cmd' },
    exists: () => true,
    spawn(cmd) {
      if (cmd === 'where') return { status: 0, stdout: 'D:\\Git\\cmd\\git.exe\n' }
      return { status: 127, stdout: '' }
    }
  })
  assert.equal(none, null)
})
