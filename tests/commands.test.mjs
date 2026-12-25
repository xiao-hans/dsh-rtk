import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { installSlashCommands, parseRtkSlashInput } from '../lib/commands.js'
import { buildConfigSchema, createLiveConfig, unwrapConfig, unwrapVolatile } from '../lib/schema.js'
import { createMetrics } from '../lib/metrics.js'
import { apply } from '../lib/index.js'
import { RTK_DB_UNAVAILABLE_MESSAGE } from '../lib/rewrite.js'

test('parseRtkSlashInput handles all supported subcommands and rejects garbage', () => {
  assert.deepEqual(parseRtkSlashInput(''), { kind: 'stats-plugin' })
  assert.deepEqual(parseRtkSlashInput('  stats  '), { kind: 'stats-plugin' })
  assert.deepEqual(parseRtkSlashInput('stats plugin'), { kind: 'stats-plugin' })
  assert.deepEqual(parseRtkSlashInput('stats gain'), { kind: 'stats-gain' })
  assert.deepEqual(parseRtkSlashInput('off'), { kind: 'mode', mode: 'off' })
  assert.deepEqual(parseRtkSlashInput('auto'), { kind: 'mode', mode: 'auto' })
  assert.deepEqual(parseRtkSlashInput('rewrite'), { kind: 'mode', mode: 'rewrite' })
  assert.deepEqual(parseRtkSlashInput('doctor'), { kind: 'doctor' })
  assert.deepEqual(parseRtkSlashInput('recall --list'), { kind: 'recall', args: { list: true } })
  assert.deepEqual(parseRtkSlashInput('recall abcd1234'), { kind: 'recall', args: { hash: 'abcd1234' } })
  assert.deepEqual(parseRtkSlashInput('reset'), { kind: 'invalid' })
  assert.deepEqual(parseRtkSlashInput('stats unknown'), { kind: 'invalid' })
})

test('/rtk slash command executes stats, gain, doctor, recall and runtime mode switch', async () => {
  const registered = []
  const metrics = createMetrics()
  const liveConfig = createLiveConfig({ mode: 'off' })
  let ensured = 0
  const commands = {
    register(def) {
      registered.push(def)
      return () => {}
    }
  }
  const subprocess = {
    spawn(req) {
      const cmd = req.argv.join(' ')
      const stdout =
        cmd === 'rtk --version' ? 'rtk 1.4.0\n'
          : cmd === 'rtk pipeline status' ? 'pipeline: ok\n'
            : cmd === 'rtk recall --help' ? 'Usage: rtk recall\n'
              : cmd === 'rtk gain --format text' ? 'Saved 1234 tokens\n'
                : cmd === 'rtk recall --list' ? 'abcd1234  git_log\n'
                  : cmd === 'rtk recall -- abcd1234' ? 'line 1\nline 2\n'
                    : ''
      return {
        done: Promise.resolve({ exitCode: 0 }),
        collected: { stdout: { readFrom: () => ({ text: stdout }) }, stderr: { readFrom: () => ({ text: '' }) } }
      }
    }
  }
  const ctx = { get: (n) => (n === 'commands' ? commands : undefined), effect() {} }
  installSlashCommands(ctx, { metrics, subprocess }, liveConfig, { ensureLayers: () => { ensured += 1 } })
  assert.equal(registered.length, 1)
  const handler = registered[0].handler

  const s1 = await handler({ rawInput: 'stats' })
  assert.equal(s1.kind, 'success')
  assert.match(s1.text, /mode: off/)

  const s2 = await handler({ rawInput: 'auto' })
  assert.equal(s2.kind, 'success')
  assert.equal(ensured, 1, 'switching from boot-time off to auto must lazily install layers')
  assert.equal(liveConfig.get().mode, 'auto')
  assert.equal(liveConfig.getModeOverride(), 'auto')

  const g = await handler({ rawInput: 'stats gain' })
  assert.equal(g.kind, 'success')
  assert.match(g.text, /Saved 1234 tokens/)

  const d = await handler({ rawInput: 'doctor' })
  assert.equal(d.kind, 'success')
  assert.match(d.text, /rtk 1\.4\.0/)
  assert.match(d.text, /pipeline: ok/)
  assert.match(d.text, /recall: available/)

  const rl = await handler({ rawInput: 'recall --list' })
  assert.equal(rl.kind, 'success')
  assert.match(rl.text, /abcd1234/)

  const rh = await handler({ rawInput: 'recall abcd1234' })
  assert.equal(rh.kind, 'success')
  assert.match(rh.text, /line 1/)

  const badHash = await handler({ rawInput: 'recall not-hex' })
  assert.equal(badHash.kind, 'error')
  assert.match(badHash.text, /invalid hash/)

  const badCmd = await handler({ rawInput: 'bogus' })
  assert.equal(badCmd.kind, 'error')
  assert.match(badCmd.text, /Usage: \/rtk/)
})

test('apply respects slashCommands:false and supports deferred ctx.inject(["commands"])', async () => {
  const registered = []
  const makeBaseCtx = (getFn, injectFn) => {
    const listeners = {}
    return {
      listeners,
      ctx: {
        shell: { resolve: (r) => r, execute: async () => ({ result: async () => ({ exitCode: 0, stdout: { text: '' }, stderr: { text: '' } }) }) },
        shellEnv: { collect: () => ({}) },
        systemPrompt: { section() {} },
        tools: { register: () => () => {} },
        on(event, fn) { (listeners[event] ??= []).push(fn) },
        get: getFn,
        inject: injectFn,
        effect() {}
      }
    }
  }

  const first = makeBaseCtx(() => ({ register: (d) => { registered.push(d); return () => {} } }))
  apply(first.ctx, { slashCommands: false })
  assert.equal(registered.length, 0, 'slashCommands:false must not register /rtk')

  let deferredCb
  const deferred = makeBaseCtx(() => undefined, (names, cb) => {
    if (names.includes('commands')) deferredCb = cb
  })
  apply(deferred.ctx, { mode: 'off' })
  assert.equal(typeof deferredCb, 'function', 'must defer registration via ctx.inject(["commands"])')
  deferredCb({ commands: { register: (d) => { registered.push(d); return () => {} } }, effect() {} })
  assert.equal(registered.length, 1)
  assert.equal(registered[0].name, 'rtk')
  assert.equal(deferred.listeners['tools/pre-execute'], undefined, 'boot-time mode:off installs no pre-execute listener')
})

test('/rtk subprocess and shell fallback pass RTK_DB_PATH, DB prelude, sandboxPolicy and shellEnv', async () => {
  const registered = []
  const commands = { register: (def) => { registered.push(def); return () => {} } }
  const liveConfig = createLiveConfig({ mode: 'off' })
  const invocation = { rawInput: 'stats gain', agent: { session: { header: { cwd: 'D:/workspace/dsh-rtk' } } } }
  const policy = { mode: 'workspace-write' }
  const captured = []

  const subprocess = {
    spawn(req) {
      captured.push({ kind: 'subprocess', req })
      return {
        done: Promise.resolve({ exitCode: 0 }),
        collected: { stdout: { readFrom: () => ({ text: 'gain ok\n' }) }, stderr: { readFrom: () => ({ text: '' }) } }
      }
    }
  }
  installSlashCommands(
    { get: (n) => (n === 'commands' ? commands : undefined), effect() {} },
    { subprocess },
    liveConfig
  )
  const gain = await registered[0].handler(invocation)
  assert.equal(gain.kind, 'success')
  assert.equal(captured.length, 1)
  assert.deepEqual(captured[0].req.argv, ['rtk', 'gain', '--format', 'text'])
  assert.equal(captured[0].req.env.RTK_REWRITE_HOST, undefined)
  assert.ok(captured[0].req.env.RTK_DB_PATH, 'subprocess must receive the resolved RTK_DB_PATH')

  const shellRequests = []
  const shell = {
    program: { dialect: 'bash', executable: 'D:/Git/bin/bash.exe' },
    resolve: (r) => r,
    async execute(req) {
      shellRequests.push(req)
      return {
        result: async () => ({
          exitCode: 0,
          stdout: { text: cmdHasPreload(req.command) ? 'gain strict ok\n' : '' },
          stderr: { text: '' }
        })
      }
    }
  }
  function cmdHasPreload(cmd) {
    return cmd.includes('__dshrtk_ok=0') && cmd.includes(RTK_DB_UNAVAILABLE_MESSAGE)
  }
  const services = {
    shell,
    shellEnv: { collect(exec) { captured.push({ kind: 'shellEnv', exec }); return { FROM_DSH_ENV: '1' } } },
    sandboxPolicy: { resolve(arg) { captured.push({ kind: 'policy', arg }); return policy } }
  }
  installSlashCommands(
    { get: (n) => (n === 'commands' ? commands : undefined), effect() {} },
    services,
    liveConfig
  )
  const handler = registered[1].handler
  const gainShell = await handler(invocation)
  assert.equal(gainShell.kind, 'success')
  assert.match(gainShell.text, /gain strict ok/)
  assert.equal(shellRequests.length, 1)
  assert.match(shellRequests[0].command, /__dshrtk_ok=0/)
  assert.ok(shellRequests[0].command.includes(RTK_DB_UNAVAILABLE_MESSAGE), 'stats gain must use strict bash prelude')
  assert.deepEqual(shellRequests[0].dshEnv, { FROM_DSH_ENV: '1' })
  assert.equal(shellRequests[0].sandboxPolicy, policy)
  assert.ok(captured.some((c) => c.kind === 'shellEnv' && c.exec === invocation))
  assert.ok(captured.some((c) => c.kind === 'policy' && c.arg?.session === invocation.agent.session))

  const doctorShell = await handler({ ...invocation, rawInput: 'doctor' })
  assert.equal(doctorShell.kind, 'success')
  assert.ok(shellRequests.length >= 4)
  assert.ok(!shellRequests.slice(1).some((r) => r.command.includes(RTK_DB_UNAVAILABLE_MESSAGE)), 'doctor is non-strict')
})

test('/rtk doctor reflects process.env.RTK_DB_PATH and never throws on service failure', async () => {
  const registered = []
  const commands = { register: (def) => { registered.push(def); return () => {} } }
  const liveConfig = createLiveConfig({ mode: 'off' })
  const prev = process.env.RTK_DB_PATH
  const root = mkdtempSync(join(tmpdir(), 'dsh-rtk-doctor-'))
  const customDb = join(root, 'custom-history.db')
  try {
    process.env.RTK_DB_PATH = customDb
    const subprocess = {
      spawn(req) {
        const text = req.argv.join(' ')
        const stdout = text === 'rtk --version' ? 'rtk 1.4.0\n'
          : text === 'rtk pipeline status' ? 'pipeline: ok\n'
            : 'Usage: rtk recall\n'
        return {
          done: Promise.resolve({ exitCode: 0 }),
          collected: { stdout: { readFrom: () => ({ text: stdout }) }, stderr: { readFrom: () => ({ text: '' }) } }
        }
      }
    }
    installSlashCommands(
      { get: (n) => (n === 'commands' ? commands : undefined), effect() {} },
      { subprocess },
      liveConfig
    )
    const doctor = await registered[0].handler({ rawInput: 'doctor' })
    assert.equal(doctor.kind, 'success')
    assert.ok(doctor.text.includes(`history db: writable (${customDb})`), `expected custom db path in doctor output, got:\n${doctor.text}`)

    const broken = { shellEnv: { collect() { throw new Error('broken') } }, sandboxPolicy: { resolve() { throw new Error('broken') } } }
    installSlashCommands(
      { get: (n) => (n === 'commands' ? commands : undefined), effect() {} },
      broken,
      liveConfig
    )
    const degraded = await registered[1].handler({ rawInput: 'stats gain' })
    assert.equal(degraded.kind, 'success')
    assert.match(degraded.text, /rtk gain unavailable/)
  } finally {
    if (prev === undefined) delete process.env.RTK_DB_PATH
    else process.env.RTK_DB_PATH = prev
    rmSync(root, { recursive: true, force: true })
  }
})

test('/rtk stats gain subprocess probes DB candidates and redirects to writable TEMP', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-rtk-dbprobe-'))
  const blocker = join(root, 'blocker-file')
  writeFileSync(blocker, 'x')
  const blockedHome = join(blocker, 'dsh-home')
  const writableTemp = join(root, 'writable-temp')
  const saved = {
    DSH_HOME: process.env.DSH_HOME,
    RTK_DB_PATH: process.env.RTK_DB_PATH,
    TEMP: process.env.TEMP,
    TMP: process.env.TMP
  }
  const captured = []
  try {
    process.env.DSH_HOME = blockedHome
    delete process.env.RTK_DB_PATH
    process.env.TEMP = writableTemp
    process.env.TMP = writableTemp

    const subprocess = {
      spawn(req) {
        captured.push(req)
        return {
          done: Promise.resolve({ exitCode: 0 }),
          collected: { stdout: { readFrom: () => ({ text: 'No tracking data yet.\n' }) }, stderr: { readFrom: () => ({ text: '' }) } }
        }
      }
    }
    const registered = []
    installSlashCommands(
      { get: (n) => (n === 'commands' ? { register: (def) => { registered.push(def); return () => {} } } : undefined), effect() {} },
      { subprocess },
      createLiveConfig({ mode: 'off' })
    )
    const res = await registered[0].handler({ rawInput: 'stats gain' })
    assert.equal(res.kind, 'success')
    assert.match(res.text, /No tracking data yet/)
    assert.equal(captured.length, 1)
    assert.deepEqual(captured[0].argv, ['rtk', 'gain', '--format', 'text'])
    assert.equal(captured[0].env.RTK_REWRITE_HOST, undefined)
    assert.equal(captured[0].env.RTK_DB_PATH, join(writableTemp, 'rtk-history.db'))
    assert.equal('sandboxPolicy' in captured[0], false)
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(root, { recursive: true, force: true })
  }
})

test('/rtk stats gain subprocess with no writable DB avoids spawning and prints friendly message', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-rtk-dbblock-'))
  const blocker = join(root, 'blocker-file')
  writeFileSync(blocker, 'x')
  const blocked = join(blocker, 'nope')
  const saved = {
    DSH_HOME: process.env.DSH_HOME,
    RTK_DB_PATH: process.env.RTK_DB_PATH,
    TEMP: process.env.TEMP,
    TMP: process.env.TMP
  }
  let spawns = 0
  try {
    process.env.DSH_HOME = blocked
    process.env.RTK_DB_PATH = join(blocked, 'explicit.db')
    process.env.TEMP = blocked
    process.env.TMP = blocked

    const subprocess = {
      spawn() {
        spawns += 1
        return {
          done: Promise.resolve({ exitCode: 1 }),
          collected: { stdout: { readFrom: () => ({ text: '' }) }, stderr: { readFrom: () => ({ text: 'os error 3' }) } }
        }
      }
    }
    const registered = []
    installSlashCommands(
      { get: (n) => (n === 'commands' ? { register: (def) => { registered.push(def); return () => {} } } : undefined), effect() {} },
      { subprocess },
      createLiveConfig({ mode: 'off' })
    )
    const res = await registered[0].handler({ rawInput: 'stats gain' })
    assert.equal(res.kind, 'success')
    assert.equal(spawns, 0, 'strict DB mode must not spawn rtk when no candidate is writable')
    assert.ok(res.text.includes(RTK_DB_UNAVAILABLE_MESSAGE), 'must report the friendly unavailability message')
    assert.doesNotMatch(res.text, /rtk gain unavailable \(/, 'must not double-wrap a message that already has parentheses')
    assert.ok(!/os error|sqlite/i.test(res.text), 'must not leak raw rtk/OS errors')
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(root, { recursive: true, force: true })
  }
})

test('/rtk doctor reports fallback writable TEMP DB path when DSH_HOME is blocked', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-rtk-doctorfb-'))
  const blocker = join(root, 'blocker-file')
  writeFileSync(blocker, 'x')
  const blockedHome = join(blocker, 'dsh-home')
  const writableTemp = join(root, 'writable-temp')
  const saved = {
    DSH_HOME: process.env.DSH_HOME,
    RTK_DB_PATH: process.env.RTK_DB_PATH,
    TEMP: process.env.TEMP,
    TMP: process.env.TMP
  }
  try {
    process.env.DSH_HOME = blockedHome
    delete process.env.RTK_DB_PATH
    process.env.TEMP = writableTemp
    process.env.TMP = writableTemp

    const subprocess = {
      spawn(req) {
        const text = req.argv.join(' ')
        const stdout = text === 'rtk --version' ? 'rtk 1.4.0\n'
          : text === 'rtk pipeline status' ? 'pipeline: ok\n'
            : 'Usage: rtk recall\n'
        return {
          done: Promise.resolve({ exitCode: 0 }),
          collected: { stdout: { readFrom: () => ({ text: stdout }) }, stderr: { readFrom: () => ({ text: '' }) } }
        }
      }
    }
    const registered = []
    installSlashCommands(
      { get: (n) => (n === 'commands' ? { register: (def) => { registered.push(def); return () => {} } } : undefined), effect() {} },
      { subprocess },
      createLiveConfig({ mode: 'off' })
    )
    const doctor = await registered[0].handler({ rawInput: 'doctor' })
    assert.equal(doctor.kind, 'success')
    const expectedDb = join(writableTemp, 'rtk-history.db')
    assert.ok(doctor.text.includes(`history db: writable (${expectedDb})`), `expected fallback DB path in doctor output, got:\n${doctor.text}`)
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(root, { recursive: true, force: true })
  }
})

test('createLiveConfig clears modeOverride when a later volatile mode edit supersedes it', () => {
  let baseMode = 'auto'
  const live = createLiveConfig({ mode: Object.freeze({ get: () => baseMode }) })
  assert.equal(live.get().mode, 'auto')
  assert.equal(live.getModeOverride(), null)

  live.setModeOverride('off')
  assert.equal(live.get().mode, 'off')
  assert.equal(live.getModeOverride(), 'off')

  // Later Settings UI volatile edit changes underlying baseMode -> clears override.
  baseMode = 'rewrite'
  assert.equal(live.getModeOverride(), null)
  assert.equal(live.get().mode, 'rewrite')

  // Setting override back to the current baseMode clears override too.
  live.setModeOverride('auto')
  assert.equal(live.getModeOverride(), 'auto')
  live.setModeOverride('rewrite')
  assert.equal(live.getModeOverride(), null)
  assert.equal(live.get().mode, 'rewrite')
})

test('apply never touches ctx.commands directly when ctx.get("commands") returns undefined (Cordis 4 strict proxy)', () => {
  const registered = []
  let deferredCb
  const ctx = {
    shell: { resolve: (r) => r, execute: async () => ({ result: async () => ({ exitCode: 0, stdout: { text: '' }, stderr: { text: '' } }) }) },
    shellEnv: { collect: () => ({}) },
    systemPrompt: { section() {} },
    tools: { register: () => () => {} },
    on() {},
    get: () => undefined,
    inject(names, cb) {
      if (names.includes('commands')) deferredCb = cb
    },
    effect() {}
  }
  Object.defineProperty(ctx, 'commands', {
    get() {
      throw new Error('cannot get property "commands" without inject')
    }
  })

  apply(ctx, { mode: 'off' })
  assert.equal(typeof deferredCb, 'function', 'must defer /rtk via ctx.inject(["commands"])')
  deferredCb({
    get: (name) => (name === 'commands' ? { register: (d) => { registered.push(d); return () => {} } } : undefined),
    effect() {}
  })
  assert.equal(registered.length, 1)
  assert.equal(registered[0].name, 'rtk')
})

test('unwrapVolatile, unwrapConfig and buildConfigSchema preserve volatile metadata and defaults', () => {
  const ref = Object.freeze({ get: () => true })
  assert.equal(unwrapVolatile(ref), true)
  assert.deepEqual(unwrapConfig({ compress: ref, shellTools: Object.freeze({ get: () => ['my_sh'] }) }), {
    compress: true,
    shellTools: ['my_sh']
  })

  const makeField = (type, value) => ({
    type,
    value,
    isVolatile: false,
    desc: '',
    default(v) { this.value = v; return this },
    description(d) { this.desc = d; return this },
    volatile() { this.isVolatile = true; return this }
  })
  const mockZ = {
    object: (dict) => ({ type: 'object', dict }),
    string: () => makeField('string'),
    number: () => makeField('number'),
    boolean: () => makeField('boolean'),
    array: () => makeField('array'),
    const: (v) => makeField('const', v),
    union: () => makeField('union')
  }
  const schema = buildConfigSchema(mockZ)
  assert.equal(schema.dict.mode.isVolatile, true)
  assert.equal(schema.dict.compress.isVolatile, true)
  assert.equal(schema.dict.hookAudit.isVolatile, true)
  assert.equal(schema.dict.slashCommands.isVolatile, false)
  assert.equal(schema.dict.recallTool.isVolatile, false)
  assert.equal(schema.dict.awareness.isVolatile, false)
})

test('apply activates lazy layers on loader/volatile-update when boot-time mode is off', () => {
  let mode = 'off'
  const listeners = {}
  const ctx = {
    shell: { resolve: (r) => r, execute: async () => ({ result: async () => ({ exitCode: 0, stdout: { text: '' }, stderr: { text: '' } }) }) },
    shellEnv: { collect: () => ({}) },
    systemPrompt: { section() {} },
    tools: { register: () => () => {} },
    on(event, fn) {
      ;(listeners[event] ??= []).push(fn)
    },
    get: () => undefined,
    inject() {},
    effect() {}
  }

  apply(ctx, { mode: Object.freeze({ get: () => mode }) })
  assert.equal(listeners['tools/pre-execute'], undefined)
  assert.equal(listeners['tools/post-execute'], undefined)
  assert.equal(listeners['loader/volatile-update']?.length, 1)

  // Staying off does nothing.
  listeners['loader/volatile-update'][0]()
  assert.equal(listeners['tools/pre-execute'], undefined)
  assert.equal(listeners['tools/post-execute'], undefined)

  // Switching to auto wakes up layers live, and repeated emits stay idempotent.
  mode = 'auto'
  listeners['loader/volatile-update'][0]()
  assert.equal(listeners['tools/pre-execute']?.length, 1)
  assert.equal(listeners['tools/post-execute']?.length, 1)
  listeners['loader/volatile-update'][0]()
  assert.equal(listeners['tools/pre-execute']?.length, 1)
  assert.equal(listeners['tools/post-execute']?.length, 1)
})

test('/rtk stats gain and doctor forward shellEnv.collect into subprocess env and DB probe', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-rtk-env-'))
  try {
    const envDb = join(dir, 'custom-rtk.db')
    writeFileSync(envDb, '')
    const capturedEnvs = []
    const registered = []
    const commands = { register: (def) => { registered.push(def); return () => {} } }
    const subprocess = {
      spawn(req) {
        capturedEnvs.push({ argv: req.argv, env: req.env })
        return {
          done: Promise.resolve({ exitCode: 0 }),
          collected: { stdout: { readFrom: () => ({ text: 'ok\n' }) }, stderr: { readFrom: () => ({ text: '' }) } }
        }
      }
    }
    const shellEnv = {
      collect: () => ({ PATH: 'C:\\custom\\bin', RTK_DB_PATH: envDb, RTK_REWRITE_HOST: 'should-strip' })
    }
    installSlashCommands(
      { get: (n) => (n === 'commands' ? commands : undefined), effect() {} },
      { metrics: createMetrics(), subprocess, shellEnv },
      createLiveConfig({ mode: 'off' })
    )
    const handler = registered[0].handler

    const gain = await handler({ rawInput: 'stats gain' })
    assert.equal(gain.kind, 'success')
    const gainCall = capturedEnvs.find((c) => c.argv[1] === 'gain')
    assert.ok(gainCall)
    assert.equal(gainCall.env.PATH, 'C:\\custom\\bin')
    assert.equal(gainCall.env.RTK_DB_PATH, envDb)
    assert.equal(gainCall.env.RTK_REWRITE_HOST, undefined)

    const doctor = await handler({ rawInput: 'doctor' })
    assert.equal(doctor.kind, 'success')
    assert.ok(doctor.text.includes(`history db: writable (${envDb})`), doctor.text)
    const verCall = capturedEnvs.find((c) => c.argv[1] === '--version')
    assert.equal(verCall.env.PATH, 'C:\\custom\\bin')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
