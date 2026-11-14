import test from 'node:test'
import assert from 'node:assert/strict'
import { installPostExecuteLayer, recordRewrite } from '../lib/post-execute.js'
import { normalizeConfig } from '../lib/config.js'

const NL = String.fromCharCode(10)

/** Minimal host: capture the post-execute listener the layer installs. */
function makeLayer(config = {}, { subprocess } = {}) {
  let handler
  const options = {}
  const ctx = {
    on(event, cb, opts) {
      if (event === 'tools/post-execute') {
        handler = cb
        Object.assign(options, opts ?? {})
      }
    }
  }
  installPostExecuteLayer(ctx, { subprocess, shellEnv: { collect: () => ({ DSH_SESSION_ID: 'test' }) } }, normalizeConfig(config))
  return { handler, options }
}

function makeExec(command = 'git status', extra = {}) {
  return {
    name: 'ops_bash',
    arguments: { command },
    signal: new AbortController().signal,
    ...extra
  }
}

function resultWith(text, isError = false) {
  return { content: [{ type: 'text', text }], isError }
}

function accept(content) {
  return { kind: 'accept', ...(content === undefined ? {} : { content }) }
}

const nextReturning = (decision) => async () => decision

/** Fake subprocess seam: records the spawn spec, returns a canned hook reply. */
function fakeSubprocess(reply, { exitCode = 0, throwOnSpawn = false, hang = false } = {}) {
  const calls = []
  return {
    calls,
    spawn(spec) {
      if (throwOnSpawn) throw new Error('spawn exploded')
      calls.push(spec)
      return {
        collected: { stdout: { readFrom: () => ({ text: reply }) } },
        done: hang ? new Promise(() => {}) : Promise.resolve({ exitCode, signal: null }),
        terminate() {}
      }
    }
  }
}

test('prepends [rtk] ran: for a large rewritten result', async () => {
  const { handler } = makeLayer({ compress: false })
  const exec = makeExec()
  recordRewrite(exec, { from: 'git status', to: 'rtk git status' })
  const body = 'x'.repeat(600)
  const decision = await handler(exec, resultWith(body), nextReturning(accept([{ type: 'text', text: body }])))
  assert.equal(decision.kind, 'accept')
  assert.ok(decision.content[0].text.startsWith('[rtk] ran: rtk git status' + NL))
  assert.ok(decision.content[0].text.endsWith(body))
})

test('leaves a short rewritten result unannotated', async () => {
  const { handler } = makeLayer({ compress: false })
  const exec = makeExec()
  recordRewrite(exec, { from: 'git status', to: 'rtk git status' })
  const body = 'tiny'
  const decision = await handler(exec, resultWith(body), nextReturning(accept()))
  assert.deepEqual(decision, accept())
})

test('reports a semantic-guard rejection as fell back', async () => {
  const { handler } = makeLayer({ compress: false })
  const exec = makeExec('python -m pytest -q')
  recordRewrite(exec, { from: 'python -m pytest -q', to: 'python -m pytest -q', fallback: true, reason: 'dropped-args' })
  const body = 'y'.repeat(600)
  const decision = await handler(exec, resultWith(body), nextReturning(accept()))
  assert.ok(decision.content[0].text.startsWith('[rtk] fell back: python -m pytest -q' + NL))
})

test('compresses through rtk pipe and keeps the shorter text', async () => {
  const reply = 'compressed'
  const subprocess = fakeSubprocess(reply)
  const { handler } = makeLayer({ compressThresholdBytes: 10, annotateRewrites: false }, { subprocess })
  const exec = makeExec()
  const body = 'z'.repeat(400)
  const decision = await handler(exec, resultWith(body), nextReturning(accept()))
  assert.equal(decision.content[0].text, 'compressed')
  assert.equal(subprocess.calls.length, 1)
  assert.deepEqual(subprocess.calls[0].argv, ['rtk', 'pipe'])
  assert.equal(subprocess.calls[0].stdio.stdin.data, body)
})

test('keeps the original when the hook output is not shorter', async () => {
  const reply = 'w'.repeat(900)
  const subprocess = fakeSubprocess(reply)
  const { handler } = makeLayer({ compressThresholdBytes: 10, annotateRewrites: false }, { subprocess })
  const body = 'w'.repeat(400)
  const decision = await handler(makeExec(), resultWith(body), nextReturning(accept()))
  assert.deepEqual(decision, accept())
})

test('skips compression below the threshold and for errors', async () => {
  const subprocess = fakeSubprocess('{}')
  const { handler } = makeLayer({ compressThresholdBytes: 1000, annotateRewrites: false }, { subprocess })
  await handler(makeExec(), resultWith('short'), nextReturning(accept()))
  await handler(makeExec(), resultWith('e'.repeat(2000), true), nextReturning(accept()))
  assert.equal(subprocess.calls.length, 0)
})

test('a downstream value replacement wins over content rewriting', async () => {
  const subprocess = fakeSubprocess('{}')
  const { handler } = makeLayer({ compressThresholdBytes: 10 }, { subprocess })
  const decision = await handler(makeExec(), resultWith('v'.repeat(400)), nextReturning({ kind: 'accept', value: { ok: true } }))
  assert.deepEqual(decision, { kind: 'accept', value: { ok: true } })
  assert.equal(subprocess.calls.length, 0)
})

test('a block decision passes through untouched', async () => {
  const { handler } = makeLayer({ compressThresholdBytes: 10 })
  const blocked = { kind: 'block', feedback: [{ type: 'text', text: 'nope' }] }
  const decision = await handler(makeExec(), resultWith('b'.repeat(400)), nextReturning(blocked))
  assert.equal(decision, blocked)
})

test('a throwing subprocess seam degrades to the original result', async () => {
  const subprocess = fakeSubprocess('', { throwOnSpawn: true })
  const { handler } = makeLayer({ compressThresholdBytes: 10, annotateRewrites: false }, { subprocess })
  const decision = await handler(makeExec(), resultWith('t'.repeat(400)), nextReturning(accept()))
  assert.deepEqual(decision, accept())
})

test('a hanging hook times out and keeps the original result', async () => {
  const subprocess = fakeSubprocess('', { hang: true })
  const { handler } = makeLayer({ compressThresholdBytes: 10, compressTimeoutMs: 20, annotateRewrites: false }, { subprocess })
  const decision = await handler(makeExec(), resultWith('h'.repeat(400)), nextReturning(accept()))
  assert.deepEqual(decision, accept())
})

test('non-text blocks survive compression', async () => {
  const reply = 'small'
  const subprocess = fakeSubprocess(reply)
  const { handler } = makeLayer({ compressThresholdBytes: 10, annotateRewrites: false }, { subprocess })
  const image = { type: 'image', data: 'AAAA', mimeType: 'image/png' }
  const content = [{ type: 'text', text: 'q'.repeat(400) }, image]
  const decision = await handler(makeExec(), resultWith('q'.repeat(400)), nextReturning(accept(content)))
  assert.equal(decision.content[0].text, 'small')
  assert.deepEqual(decision.content[1], image)
})

test('installs a global listener and ignores calls without next', async () => {
  const { handler, options } = makeLayer()
  assert.equal(options.global, true)
  assert.equal(await handler(makeExec(), resultWith('x'), undefined), undefined)
})

test('marker survives compression that shrinks the text below annotateMinBytes', async () => {
  const subprocess = fakeSubprocess('tiny summary')
  const { handler } = makeLayer({ compressThresholdBytes: 10, annotateMinBytes: 500 }, { subprocess })
  const exec = makeExec()
  recordRewrite(exec, { from: 'git status', to: 'rtk git status' })
  const body = 'g'.repeat(600)
  const decision = await handler(exec, resultWith(body), nextReturning(accept()))
  assert.equal(decision.content[0].text, '[rtk] ran: rtk git status' + NL + 'tiny summary')
})
