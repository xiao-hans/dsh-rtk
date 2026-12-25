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
  assert.equal(verifyRewrite('npx tsc --noEmit', 'rtk tsc --noEmit').ok, true)
  assert.equal(verifyRewrite('npx eslint src/', 'rtk lint src/').ok, true)
  assert.equal(verifyRewrite('npx vitest run', 'rtk vitest').ok, true)
  assert.equal(verifyRewrite('npx vitest run tests/', 'rtk vitest tests/').ok, true)
  assert.equal(verifyRewrite('npx playwright test', 'rtk playwright test').ok, true)
  assert.equal(verifyRewrite('npx prisma generate', 'rtk prisma generate').ok, true)
  assert.equal(verifyRewrite('npx prettier --check .', 'rtk prettier --check .').ok, true)
  assert.equal(verifyRewrite('npx jest', 'rtk jest').ok, true)
  assert.equal(verifyRewrite('eslint src/', 'rtk lint src/').ok, true)
  assert.equal(verifyRewrite('vitest run', 'rtk vitest').ok, true)
  assert.equal(verifyRewrite('jest run tests/', 'rtk jest tests/').ok, true)
  assert.equal(verifyRewrite('pnpm exec tsc --noEmit', 'rtk tsc --noEmit').ok, true)
  assert.equal(verifyRewrite('pnpm dlx prisma generate', 'rtk prisma generate').ok, true)
  assert.equal(verifyRewrite('cat package.json', 'rtk read package.json').ok, true)
  assert.equal(verifyRewrite('head -n 20 README.md', 'rtk read README.md --head-lines 20').ok, true)
  assert.equal(verifyRewrite('head -n20 README.md', 'rtk read README.md --head-lines 20').ok, true)
  assert.equal(verifyRewrite('head -20 README.md', 'rtk read README.md --head-lines 20').ok, true)
  assert.equal(verifyRewrite('head README.md', 'rtk read README.md --head-lines 10').ok, true)
  assert.equal(verifyRewrite('tail -n 20 README.md', 'rtk read README.md --tail-lines 20').ok, true)
  assert.equal(verifyRewrite('tail -20 README.md', 'rtk read README.md --tail-lines 20').ok, true)
  assert.equal(verifyRewrite('head --lines 3 package.json', 'rtk read package.json --head-lines 3').ok, true)
  assert.equal(verifyRewrite('head --lines=3 package.json', 'rtk read package.json --head-lines 3').ok, true)
  assert.equal(verifyRewrite('tail --lines 3 package.json', 'rtk read package.json --tail-lines 3').ok, true)
  assert.equal(verifyRewrite('tail --lines=3 package.json', 'rtk read package.json --tail-lines 3').ok, true)
})

test('rejects mismatched head/tail rewrites and dropped file arguments', () => {
  assert.equal(verifyRewrite('head -n 20 a.txt b.txt', 'rtk read a.txt --head-lines 20').ok, false)
  assert.equal(verifyRewrite('head -n 20 a.txt', 'rtk read a.txt --head-lines 10').ok, false)
  assert.equal(verifyRewrite('head -n 20 a.txt', 'rtk read a.txt --tail-lines 20').ok, false)
  assert.equal(verifyRewrite('head --lines 3 a.txt b.txt', 'rtk read a.txt --head-lines 3').ok, false)
  assert.equal(verifyRewrite('head --lines 3 -v a.txt', 'rtk read a.txt --head-lines 3').ok, false)
  assert.equal(verifyRewrite('head --lines=3 a.txt', 'rtk read a.txt --head-lines 10').ok, false)
  assert.equal(verifyRewrite('tail --lines 3 a.txt', 'rtk read a.txt --head-lines 3').ok, false)
  assert.equal(verifyRewrite('cat a.txt b.txt', 'rtk read a.txt').ok, false)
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
