import test from 'node:test'
import assert from 'node:assert/strict'
import { installPostExecuteLayer, recordRewrite } from '../lib/post-execute.js'
import { normalizeConfig } from '../lib/config.js'
import { createMetrics } from '../lib/metrics.js'

const NL = String.fromCharCode(10)

/** Minimal host: capture the post-execute listener the layer installs. */
function makeLayer(config = {}, { subprocess, metrics } = {}) {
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
  installPostExecuteLayer(
    ctx,
    { subprocess, shellEnv: { collect: () => ({ DSH_SESSION_ID: 'test' }) }, metrics },
    normalizeConfig(config)
  )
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

/** Fake subprocess seam: records the spawn spec, returns a canned pipe reply. */
function fakeSubprocess(reply, { exitCode = 0, throwOnSpawn = false, hang = false, truncated = false } = {}) {
  const calls = []
  return {
    calls,
    spawn(spec) {
      if (throwOnSpawn) throw new Error('spawn exploded')
      calls.push(spec)
      return {
        collected: { stdout: { readFrom: () => ({ text: reply, truncated }) } },
        done: hang ? new Promise(() => {}) : Promise.resolve({ exitCode, signal: null }),
        terminate() {}
      }
    }
  }
}

const compressAny = { compressThresholdBytes: 10, annotateRewrites: false, compressMinSavingsBytes: 0, compressMinSavingsPercent: 1 }

test('prepends [rtk] ran: for a large rewritten result (UTF-8 byte threshold)', async () => {
  const { handler } = makeLayer({ compress: false })
  const exec = makeExec()
  recordRewrite(exec, { from: 'git status', to: 'rtk git status' })
  const body = 'x'.repeat(600)
  const decision = await handler(exec, resultWith(body), nextReturning(accept([{ type: 'text', text: body }])))
  assert.equal(decision.kind, 'accept')
  assert.ok(decision.content[0].text.startsWith('[rtk] ran: rtk git status' + NL))
  assert.ok(decision.content[0].text.endsWith(body))
})

test('annotateMinBytes measures UTF-8 bytes, not UTF-16 code units', async () => {
  const { handler } = makeLayer({ compress: false, annotateMinBytes: 500 })
  const exec = makeExec()
  recordRewrite(exec, { from: 'git status', to: 'rtk git status' })
  // 200 CJK characters = 200 UTF-16 units (<500) but 600 UTF-8 bytes (>=500).
  const cjk = '汉'.repeat(200)
  const d1 = await handler(exec, resultWith(cjk), nextReturning(accept()))
  assert.ok(d1.content[0].text.startsWith('[rtk] ran:'))

  // 160 CJK chars = 480 UTF-8 bytes (<500) even though 160*3 > 300 code units.
  const d2 = await handler(makeExec(), resultWith('汉'.repeat(160)), nextReturning(accept()))
  assert.deepEqual(d2, accept())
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

test('compresses repeated build output through rtk pipe and keeps decision fields', async () => {
  const reply = 'compressed build summary'
  const subprocess = fakeSubprocess(reply)
  const { handler } = makeLayer({ ...compressAny, compressThresholdBytes: 10, annotateMinBytes: 10 }, { subprocess })
  const exec = makeExec('make -j4')
  const body = 'warning: unused variable in src/lib.rs\n'.repeat(30)
  const baseDecision = {
    kind: 'accept',
    content: [{ type: 'text', text: body }],
    additionalContexts: ['keep-me'],
    isError: false
  }
  const decision = await handler(exec, resultWith(body), nextReturning(baseDecision))
  assert.equal(decision.content[0].text, 'compressed build summary')
  assert.deepEqual(decision.additionalContexts, ['keep-me'])
  assert.equal(decision.isError, false)
  assert.equal(subprocess.calls.length, 1)
  assert.deepEqual(subprocess.calls[0].argv, ['rtk', 'pipe'])
  assert.equal(subprocess.calls[0].stdio.stdin.data, body)
})

test('compressThresholdBytes compares UTF-8 byte length for CJK output', async () => {
  const subprocess = fakeSubprocess('tiny summary')
  const { handler } = makeLayer({ ...compressAny, compressThresholdBytes: 1000 }, { subprocess })
  // 100 CJK chars = 100 UTF-16 units, 300 UTF-8 bytes (<1000)
  await handler(makeExec(), resultWith('汉'.repeat(100)), nextReturning(accept()))
  assert.equal(subprocess.calls.length, 0)
  // 400 CJK chars = 1200 UTF-8 bytes (>=1000)
  await handler(makeExec(), resultWith('汉'.repeat(400)), nextReturning(accept()))
  assert.equal(subprocess.calls.length, 1)
})

test('minimum savings percent and bytes are both enforced and support 0', async () => {
  // Default floors: 15% and 256 bytes.
  assert.equal(normalizeConfig({}).compressMinSavingsPercent, 15)
  assert.equal(normalizeConfig({}).compressMinSavingsBytes, 256)

  // 2000 -> 1900 saves 5% (< 15%) and 100 bytes (< 256): rejected by default.
  const smallGain = fakeSubprocess('x'.repeat(1900))
  const defLayer = makeLayer({ compressThresholdBytes: 10, annotateRewrites: false }, { subprocess: smallGain })
  const body = 'y'.repeat(2000)
  assert.deepEqual(await defLayer.handler(makeExec('make'), resultWith(body), nextReturning(accept())), accept())

  // Setting floors to 0 accepts strictly shorter output.
  const zeroFloors = fakeSubprocess('x'.repeat(1900))
  const zeroLayer = makeLayer({ compressThresholdBytes: 10, annotateRewrites: false, compressMinSavingsBytes: 0, compressMinSavingsPercent: 0 }, { subprocess: zeroFloors })
  const accepted = await zeroLayer.handler(makeExec('make'), resultWith(body), nextReturning(accept()))
  assert.equal(accepted.content[0].text, 'x'.repeat(1900))

  // Byte floor alone (percent met, bytes below floor) rejects.
  const byteFloor = fakeSubprocess('x'.repeat(100))
  const bfLayer = makeLayer({ compressThresholdBytes: 10, annotateRewrites: false, compressMinSavingsBytes: 200, compressMinSavingsPercent: 0 }, { subprocess: byteFloor })
  assert.deepEqual(await bfLayer.handler(makeExec('make'), resultWith('y'.repeat(200)), nextReturning(accept())), accept())
})

test('rejects empty, non-zero-exit, truncated and recovery-hint pipe results', async () => {
  for (const bad of [
    fakeSubprocess('', { exitCode: 0 }),
    fakeSubprocess('short', { exitCode: 1 }),
    fakeSubprocess('short', { exitCode: 0, truncated: true }),
    fakeSubprocess('short\n[output truncated; full output: C:/tmp/x]')
  ]) {
    const { handler } = makeLayer({ ...compressAny }, { subprocess: bad })
    const body = 'z'.repeat(600)
    assert.deepEqual(await handler(makeExec('make'), resultWith(body), nextReturning(accept())), accept())
  }
})

test('skips compression for already-rewritten and explicit rtk commands unless compressRewritten is true', async () => {
  const subprocess = fakeSubprocess('short')
  const { handler } = makeLayer({ ...compressAny }, { subprocess })
  const rewrittenExec = makeExec('git status')
  recordRewrite(rewrittenExec, { from: 'git status', to: 'rtk git status' })
  const body = 'w'.repeat(600)
  await handler(rewrittenExec, resultWith(body), nextReturning(accept()))
  await handler(makeExec('rtk git status'), resultWith(body), nextReturning(accept()))
  assert.equal(subprocess.calls.length, 0, 'already-rtk output must not be compressed twice by default')

  const optIn = fakeSubprocess('short')
  const optLayer = makeLayer({ ...compressAny, compressRewritten: true }, { subprocess: optIn })
  await optLayer.handler(makeExec('rtk git status'), resultWith(body), nextReturning(accept()))
  assert.equal(optIn.calls.length, 1, 'compressRewritten: true opts back into re-compressing')
})

test('file-reading tools are skipped by default and only compressed when compressFileTools is explicitly true', async () => {
  const subprocess = fakeSubprocess('short')
  const { handler } = makeLayer({ ...compressAny }, { subprocess })
  const fileExec = { ...makeExec('cat src/a.js'), name: 'ops_read' }
  const body = 'console.log(1)\n'.repeat(100)
  await handler(fileExec, resultWith(body), nextReturning(accept()))
  assert.equal(subprocess.calls.length, 0, 'compressTools [*] must not implicitly include file tools')

  const enabled = fakeSubprocess('short')
  const onLayer = makeLayer({ ...compressAny, compressFileTools: true }, { subprocess: enabled })
  // Note: plain source code body below is NOT exact-numbered source, so only compressFileTools gates it.
  await onLayer.handler({ ...fileExec, arguments: { file_path: 'notes.txt' } }, resultWith('plain prose line without numbering\n'.repeat(80)), nextReturning(accept()))
  assert.equal(enabled.calls.length, 1)
})

test('skips JSON, XML, exact numbered source reads, failure outputs and recovery hints by default', async () => {
  const subprocess = fakeSubprocess('short')
  const { handler } = makeLayer({ ...compressAny }, { subprocess })
  const samples = [
    '{"items":[' + Array.from({ length: 80 }, (_, i) => '{"k":' + i + '}').join(',') + ']}',
    '<?xml version="1.0"?><root>' + '<item>a</item>'.repeat(100) + '</root>',
    '    1\tconst a = 1\n' + Array.from({ length: 60 }, (_, i) => `   ${i + 2}\tconst x${i} = ${i}\n`).join(''),
    'stdout line\n[exit code: 1]',
    'Traceback (most recent call last):\n  File "a.py", line 1\nRuntimeError: boom\n'.repeat(30),
    'Summary line\n[+290 hidden: rtk recall a1b2c3d4e5f6]\n'.repeat(20)
  ]
  for (const text of samples) {
    await handler(makeExec('custom_tool_output'), resultWith(text), nextReturning(accept()))
  }
  assert.equal(subprocess.calls.length, 0)

  // Positive control: a normal noisy build log (not failure, no recovery hint) still compresses.
  await handler(makeExec('make'), resultWith('info: compiling module foo\n'.repeat(120)), nextReturning(accept()))
  assert.equal(subprocess.calls.length, 1)
})

test('keeps the original when the pipe output is not shorter', async () => {
  const reply = 'w'.repeat(900)
  const subprocess = fakeSubprocess(reply)
  const { handler } = makeLayer({ ...compressAny }, { subprocess })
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
  const { handler } = makeLayer({ ...compressAny }, { subprocess })
  const decision = await handler(makeExec(), resultWith('t'.repeat(400)), nextReturning(accept()))
  assert.deepEqual(decision, accept())
})

test('a hanging hook times out and keeps the original result', async () => {
  const subprocess = fakeSubprocess('', { hang: true })
  const { handler } = makeLayer({ ...compressAny, compressTimeoutMs: 20 }, { subprocess })
  const decision = await handler(makeExec(), resultWith('h'.repeat(400)), nextReturning(accept()))
  assert.deepEqual(decision, accept())
})

test('non-text blocks survive compression', async () => {
  const reply = 'small compressed output'
  const subprocess = fakeSubprocess(reply)
  const { handler } = makeLayer({ ...compressAny }, { subprocess })
  const image = { type: 'image', data: 'AAAA', mimeType: 'image/png' }
  const textBody = 'info: building component\n'.repeat(30)
  const content = [{ type: 'text', text: textBody }, image]
  const decision = await handler(makeExec('make'), resultWith(textBody), nextReturning(accept(content)))
  assert.equal(decision.content[0].text, reply)
  assert.deepEqual(decision.content[1], image)
})

test('installs a global listener and ignores calls without next', async () => {
  const { handler, options } = makeLayer()
  assert.equal(options.global, true)
  assert.equal(await handler(makeExec(), resultWith('x'), undefined), undefined)
})

test('marker survives compression that shrinks the text below annotateMinBytes (compressRewritten enabled)', async () => {
  const subprocess = fakeSubprocess('tiny summary')
  const { handler } = makeLayer({ ...compressAny, compressThresholdBytes: 10, annotateMinBytes: 500, compressRewritten: true, annotateRewrites: true }, { subprocess })
  const exec = makeExec()
  recordRewrite(exec, { from: 'git status', to: 'rtk git status' })
  const body = 'g'.repeat(600)
  const decision = await handler(exec, resultWith(body), nextReturning(accept()))
  assert.equal(decision.content[0].text, '[rtk] ran: rtk git status' + NL + 'tiny summary')
})

test('pipe metrics track input/output/saved bytes on accepted compression only', async () => {
  const metrics = createMetrics()
  const subprocess = fakeSubprocess('x'.repeat(200))
  const { handler } = makeLayer({ ...compressAny }, { subprocess, metrics })
  await handler(makeExec('make'), resultWith('y'.repeat(1000)), nextReturning(accept()))
  assert.equal(metrics.counters.pipeAttempts, 1)
  assert.equal(metrics.counters.pipeCompressed, 1)
  assert.equal(metrics.counters.pipeInputBytes, 1000)
  assert.equal(metrics.counters.pipeOutputBytes, 200)
  assert.equal(metrics.counters.pipeSavedBytes, 800)
})

// Build a realistic 100-error javac sample (the exact class of output rtk pipe
// mangles into `N matches in 1F:` and drops `symbol: variable`, with no recall hash
// for small batches).
function javacErrors(count) {
  const parts = []
  for (let i = 1; i <= count; i += 1) {
    parts.push(
      `Test.java:${i}: error: cannot find symbol`,
      `        v${i}.compute()`,
      `        ^`,
      `  symbol:   variable v${i}`,
      `  location: class Test`
    )
  }
  parts.push(`${count} errors`)
  return parts.join(NL)
}

test('M1: post-execute skips javac/rustc/gcc/clang errors, Java exceptions and compiler warnings', async () => {
  const samples = [
    ['javac 5 errors (no recall hash in real rtk pipe)', javacErrors(5)],
    ['javac 100 errors', javacErrors(100)],
    ['javac symbol lines only (compiler exit marker stripped by wrapper)', javacErrors(3).split(NL).slice(1, 4).join(NL) + NL + 'error: cannot find symbol' + NL + '  symbol: variable x'],
    ['rustc E0308', [
      'error[E0308]: mismatched types',
      ' --> src/main.rs:12:19',
      '  |',
      '12|     let n: i32 = "x";',
      '  |            ---   ^^^ expected `i32`, found `&str`',
      '  |            |',
      '  |            expected due to this',
      '',
      'error: aborting due to 1 previous error'
    ].join(NL).repeat(20)],
    ['gcc/clang error:', Array.from({ length: 40 }, (_, i) => `src/a.c:${i + 2}:3: error: use of undeclared identifier 'y${i}'\n   ${i + 2} |   y${i}++;\n      |   ^`).join(NL)],
    ['Java NullPointerException + stack frames', [
      'Exception in thread "main" java.lang.NullPointerException: Cannot invoke "String.length()" because "s" is null',
      '\tat com.example.Main.run(Main.java:42)',
      '\tat com.example.Main.main(Main.java:10)'
    ].join(NL)],
    ['compiler warning with code context (clang/rustc warning:)', Array.from({ length: 50 }, (_, i) => `warning: unused variable: \`x${i}\`\n --> src/main.rs:${i}:9\n  |\n${i}|     let x${i} = ${i};`).join(NL)]
  ]

  for (const [label, text] of samples) {
    const sub = fakeSubprocess('tiny compressed\n')
    const { handler } = makeLayer({ compressThresholdBytes: 1, compressMinSavingsBytes: 0, compressMinSavingsPercent: 1 }, { subprocess: sub })
    const result = resultWith(text)
    const out = await handler(makeExec('javac Test.java'), result, nextReturning(accept(result.content)))
    assert.equal(sub.calls.length, 0, `${label}: must NOT send to rtk pipe (pipe would drop symbols / emit garbage)`)
    assert.equal(out.content[0].text, text, `${label}: original diagnostic text must be preserved verbatim`)
  }
})

test('M1: non-zero structured result.value status is protected even without text exit markers', async () => {
  const plainLog = Array.from({ length: 120 }, (_, i) => `request ${i} handled OK bytes=${i * 31}`).join(NL)
  for (const value of [
    { status: 'failed', exitCode: 1, stdout: plainLog, stderr: '' },
    { kind: 'foreground', exitCode: 2, stdout: plainLog, stderr: '' },
    { status: 'completed', timedOut: true, stdout: plainLog, stderr: '' }
  ]) {
    const sub = fakeSubprocess('tiny compressed\n')
    const { handler } = makeLayer({ compressThresholdBytes: 1, compressMinSavingsBytes: 0, compressMinSavingsPercent: 1 }, { subprocess: sub })
    const result = { ...resultWith(plainLog), value }
    const out = await handler(makeExec(), result, nextReturning(accept(result.content)))
    assert.equal(sub.calls.length, 0, `structured failure ${JSON.stringify(value.status ?? value.exitCode)} must not be piped`)
    assert.equal(out.content[0].text, plainLog)
  }
})

test('M1: ordinary application logs (INFO + occasional WARN level lines) still compress via rtk pipe', async () => {
  const log = Array.from({ length: 120 }, (_, i) =>
    i % 15 === 0 ? `WARN slow request path=/api/items/${i} latencyMs=250` : `INFO request handled path=/api/items/${i} bytes=128`
  ).join(NL)
  const sub = fakeSubprocess('compressed summary of requests\n')
  const { handler } = makeLayer({ compressThresholdBytes: 1, compressMinSavingsBytes: 0, compressMinSavingsPercent: 1 }, { subprocess: sub })
  const result = resultWith(log)
  const out = await handler(makeExec(), result, nextReturning(accept(result.content)))
  assert.equal(sub.calls.length, 1, 'ordinary log should still be piped')
  assert.equal(out.content[0].text, 'compressed summary of requests\n')
})

test('L6: numeric tables are not mistaken for numbered source reads, while consecutive source line numbers are', async () => {
  // Numeric 2-column table: numbers 1..20 with purely numeric values
  const table = Array.from({ length: 20 }, (_, i) => `${i + 1}\t${(i * 1.37).toFixed(2)}`).join(NL)
  const sub = fakeSubprocess('table summary\n')
  const { handler } = makeLayer({ compressThresholdBytes: 1, compressMinSavingsBytes: 0, compressMinSavingsPercent: 1 }, { subprocess: sub })
  const rTable = resultWith(table)
  await handler(makeExec(), rTable, nextReturning(accept(rTable.content)))
  assert.equal(sub.calls.length, 1, 'plain numeric table must not be skipped as source code')

  // Non-consecutive line numbers (1, 3, 5, ...) from a grep-style listing
  const nonConsecutive = Array.from({ length: 20 }, (_, i) => `${i * 2 + 1}\treturn value${i}`).join(NL)
  const rNon = resultWith(nonConsecutive)
  await handler(makeExec(), rNon, nextReturning(accept(rNon.content)))
  assert.equal(sub.calls.length, 2, 'non-consecutive numbered list is not exact source')

  // Genuine consecutive source read stays protected
  const source = Array.from({ length: 20 }, (_, i) => `   ${i + 1}\tconst value${i} = compute(${i});`).join(NL)
  const rSrc = resultWith(source)
  await handler(makeExec(), rSrc, nextReturning(accept(rSrc.content)))
  assert.equal(sub.calls.length, 2, 'consecutive line-numbered source must not be piped')
})

test('L6: ops_read_files and ops_inspect_local_file are protected file tools by default', async () => {
  const text = Array.from({ length: 50 }, (_, i) => `row ${i} ${'data '.repeat(20)}`).join(NL)
  for (const name of ['ops_read_files', 'ops_inspect_local_file', 'ops_read', 'ops_read_file']) {
    const sub = fakeSubprocess('tiny\n')
    const { handler } = makeLayer({ compressThresholdBytes: 1, compressMinSavingsBytes: 0, compressMinSavingsPercent: 1 }, { subprocess: sub })
    const exec = { ...makeExec(), name }
    const result = resultWith(text)
    await handler(exec, result, nextReturning(accept(result.content)))
    assert.equal(sub.calls.length, 0, `${name} must not be compressed unless compressFileTools is true`)
  }
})

test('post-execute pipe external abort terminates promptly without counting pipeTimeouts or pipeErrors', async () => {
  const { createMetrics } = await import('../lib/metrics.js')
  const { snapshotMetrics } = await import('../lib/metrics.js')
  const metrics = createMetrics()
  let terminated = 0
  const sub = {
    spawn() {
      return {
        done: new Promise(() => {}),
        terminate() { terminated += 1 }
      }
    }
  }
  const { handler } = makeLayer({ compressThresholdBytes: 1, compressMinSavingsBytes: 0, compressTimeoutMs: 5000 }, { subprocess: sub, metrics })
  const controller = new AbortController()
  const exec = { ...makeExec(), signal: controller.signal }
  const text = Array.from({ length: 80 }, (_, i) => `log line ${i} content payload`).join(NL)
  const result = resultWith(text)
  const pending = handler(exec, result, nextReturning(accept(result.content)))
  setTimeout(() => controller.abort(), 15)
  const started = Date.now()
  const out = await pending
  assert.ok(Date.now() - started < 1500)
  assert.equal(terminated, 1)
  assert.equal(out.content[0].text, text, 'abort keeps original text')
  const snap = snapshotMetrics(metrics)
  assert.equal(snap.counters.pipeTimeouts, 0)
  assert.equal(snap.counters.pipeErrors, 0)
})

test('non-shell tools without command arg compress and infer -f filter', async () => {
  const sub = fakeSubprocess('tiny\n')
  const { handler } = makeLayer({ compressThresholdBytes: 1, compressMinSavingsBytes: 0, compressMinSavingsPercent: 1 }, { subprocess: sub })
  const text = Array.from({ length: 40 }, (_, i) => `src/file${i}.js:${i + 1}: match foo`).join(NL)
  for (const name of ['grep', 'ops_grep', 'glob', 'ops_glob']) {
    const exec = { name, arguments: { pattern: 'foo' } }
    const result = resultWith(text)
    await handler(exec, result, nextReturning(accept(result.content)))
  }
  assert.deepEqual(
    sub.calls.map((c) => c.argv),
    [
      ['rtk', 'pipe', '-f', 'grep'],
      ['rtk', 'pipe', '-f', 'grep'],
      ['rtk', 'pipe', '-f', 'find'],
      ['rtk', 'pipe', '-f', 'find']
    ]
  )
})

test('extended KNOWN_FILE_TOOLS and own tools are skipped by default', async () => {
  const text = Array.from({ length: 50 }, (_, i) => `row ${i} ${'data '.repeat(20)}`).join(NL)
  const protectedNames = [
    'edit', 'apply_patch', 'str_replace_editor',
    'ops_read_pdf', 'ops_read_docx', 'ops_read_table', 'ops_diff', 'ops_edit_file', 'ops_replace', 'ops_write_file', 'ops_stat', 'ops_result',
    'rtk', 'rtk_stats', 'rtk_recall'
  ]
  for (const name of protectedNames) {
    const sub = fakeSubprocess('tiny\n')
    const { handler } = makeLayer({ compressThresholdBytes: 1, compressMinSavingsBytes: 0, compressMinSavingsPercent: 1 }, { subprocess: sub })
    const result = resultWith(text)
    await handler({ name, arguments: { command: 'view' } }, result, nextReturning(accept(result.content)))
    assert.equal(sub.calls.length, 0, `${name} must be skipped by default`)
  }
})

test('compressFileTools:true still skips source-extension args.file_path / args.path / args.paths', async () => {
  const text = 'plain body without line numbers\n'.repeat(60)
  for (const args of [{ file_path: 'src/app.js' }, { path: 'Cargo.lock' }, { paths: ['notes.txt', 'lib/index.ts'] }]) {
    const sub = fakeSubprocess('tiny\n')
    const { handler } = makeLayer({ ...compressAny, compressFileTools: true }, { subprocess: sub })
    const result = resultWith(text)
    await handler({ name: 'ops_read_files', arguments: args }, result, nextReturning(accept(result.content)))
    assert.equal(sub.calls.length, 0, `expected skip for ${JSON.stringify(args)}`)
  }
})

test('inferPipeFilter maps commands, log lines and leaves compound commands unhinted', async () => {
  const { inferPipeFilter } = await import('../lib/post-execute.js')
  assert.equal(inferPipeFilter('ops_grep', '', ''), 'grep')
  assert.equal(inferPipeFilter('glob', '', ''), 'find')
  assert.equal(inferPipeFilter('ops_bash', 'git log --oneline -20', ''), 'git-log')
  assert.equal(inferPipeFilter('ops_bash', 'git status', ''), 'git-status')
  assert.equal(inferPipeFilter('ops_bash', 'git status --short', ''), undefined)
  assert.equal(inferPipeFilter('ops_bash', 'git status -s', ''), undefined)
  assert.equal(inferPipeFilter('ops_bash', 'cargo test --workspace', ''), 'cargo-test')
  assert.equal(inferPipeFilter('ops_bash', 'git log && echo done', ''), undefined)
  const logBody = Array.from({ length: 8 }, (_, i) => `2026-12-25T10:00:0${i}Z INFO worker processed ${i}`).join(NL)
  assert.equal(inferPipeFilter('ops_bash', 'my-app', logBody), 'log')
})

test('runPipe falls back once to plain rtk pipe when -f <filter> exits non-zero without double counting attempts', async () => {
  const { createMetrics, snapshotMetrics } = await import('../lib/metrics.js')
  const metrics = createMetrics()
  const argvs = []
  const sub = {
    spawn(req) {
      argvs.push(req.argv)
      const isFiltered = req.argv.includes('-f')
      return {
        done: Promise.resolve({ exitCode: isFiltered ? 1 : 0 }),
        collected: { stdout: { readFrom: () => ({ text: isFiltered ? '' : 'compressed\n' }) } }
      }
    }
  }
  const { handler } = makeLayer({ compressThresholdBytes: 1, compressMinSavingsBytes: 0, compressMinSavingsPercent: 1 }, { subprocess: sub, metrics })
  const text = Array.from({ length: 40 }, (_, i) => `2026-12-25T10:00:${String(i % 60).padStart(2, '0')}Z INFO batch item ${i}`).join(NL)
  const result = resultWith(text)
  const out = await handler({ name: 'ops_bash', arguments: { command: 'my-server' } }, result, nextReturning(accept(result.content)))
  assert.deepEqual(argvs, [['rtk', 'pipe', '-f', 'log'], ['rtk', 'pipe']])
  assert.equal(out.content[0].text, 'compressed\n')
  const snap = snapshotMetrics(metrics)
  assert.equal(snap.counters.pipeAttempts, 1)
  assert.equal(snap.counters.pipeCompressed, 1)
  assert.equal(snap.counters.pipeErrors, 0)
})

test('runPipe does not retry plain rtk pipe when -f succeeds below the savings floor', async () => {
  const { createMetrics, snapshotMetrics } = await import('../lib/metrics.js')
  const metrics = createMetrics()
  const argvs = []
  const text = Array.from({ length: 8 }, (_, i) => `2026-12-25T10:00:0${i}Z INFO worker processed ${i}`).join(NL)
  const sub = {
    spawn(req) {
      argvs.push(req.argv)
      return {
        done: Promise.resolve({ exitCode: 0 }),
        collected: { stdout: { readFrom: () => ({ text }) } }
      }
    }
  }
  const { handler } = makeLayer(
    { compressThresholdBytes: 1, compressMinSavingsBytes: 0, compressMinSavingsPercent: 50 },
    { subprocess: sub, metrics }
  )
  const result = resultWith(text)
  const out = await handler({ name: 'ops_bash', arguments: { command: 'my-server' } }, result, nextReturning(accept(result.content)))
  assert.deepEqual(argvs, [['rtk', 'pipe', '-f', 'log']])
  assert.equal(out.content[0].text, text)
  const snap = snapshotMetrics(metrics)
  assert.equal(snap.counters.pipeAttempts, 1)
  assert.equal(snap.counters.pipeRejected, 1)
  assert.equal(snap.counters.pipeCompressed, 0)
})
