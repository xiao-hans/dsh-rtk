import test from 'node:test'
import assert from 'node:assert/strict'
import { splitCommand, verifyRewrite } from '../lib/verify.js'

test('accepts the prefix rewrite rtk actually produces', () => {
  assert.equal(verifyRewrite('git status', 'rtk git status').ok, true)
  assert.equal(verifyRewrite('ls -la src', 'rtk ls -la src').ok, true)
  assert.equal(verifyRewrite('grep -r TODO lib', 'rtk grep -r TODO lib').ok, true)
})

test('accepts rtk inserted mid-segment when the command survives verbatim', () => {
  // Real rtk 1.2.0 output for `uv run pytest` is `uv run rtk pytest`.
  assert.equal(verifyRewrite('uv run pytest', 'uv run rtk pytest').ok, true)
})

test('accepts the lossless leading-word mappings rtk performs', () => {
  assert.equal(verifyRewrite('next build', 'rtk next').ok, true)
  assert.equal(verifyRewrite('python -m pytest -q', 'rtk pytest -q').ok, true)
  assert.equal(verifyRewrite('python3 -m mypy .', 'rtk mypy .').ok, true)
  assert.equal(verifyRewrite('gradle build', 'rtk gradlew build').ok, true)
})

test('accepts a literal rtk argument that was not the inserted invocation', () => {
  assert.equal(verifyRewrite('grep rtk file', 'rtk grep rtk file').ok, true)
})

test('accepts per-segment rewrites of a command chain and keeps untouched segments', () => {
  assert.equal(verifyRewrite('cd x && git status', 'cd x && rtk git status').ok, true)
})

test('rejects a proposal that drops a real argument', () => {
  const verdict = verifyRewrite('python -m pytest -q', 'rtk pytest')
  assert.equal(verdict.ok, false)
  assert.equal(verdict.reason, 'dropped-args')
  assert.equal(verifyRewrite('next dev', 'rtk next').ok, false)
  assert.equal(verifyRewrite('git log', 'rtk git log --oneline').ok, false)
})

test('rejects a proposal that adds, removes or swaps control operators', () => {
  assert.equal(verifyRewrite('git status', 'rtk git status && rm -rf /').reason, 'operators')
  assert.equal(verifyRewrite('git status && ls', 'rtk git status; rtk ls').reason, 'operators')
})

test('rejects unchanged, empty, rtk-free and oversized proposals', () => {
  assert.equal(verifyRewrite('git status', 'git status').reason, 'unchanged')
  assert.equal(verifyRewrite('git status', '').reason, 'empty')
  assert.equal(verifyRewrite('git status', 'rm -rf /').reason, 'no-rtk')
  assert.equal(verifyRewrite('git status', `rtk git status ${'x'.repeat(5000)}`).reason, 'too-long')
})

test('splitCommand keeps operators in order and ignores blank segments', () => {
  assert.deepEqual(splitCommand('cd x && git status | head'), {
    operators: ['&&', '|'],
    segments: ['cd x', 'git status', 'head']
  })
})
