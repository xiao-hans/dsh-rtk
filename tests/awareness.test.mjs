import test from 'node:test'
import assert from 'node:assert/strict'
import { AWARENESS_TEXT } from '../lib/config.js'
import { adaptGuidance, buildAwarenessText, guidanceFiles, readGuidance } from '../lib/awareness.js'

const OFFICIAL = [
  '# Command output',
  '',
  'A hook rewrites each shell command to `rtk <cmd>`. Re-run as `rtk proxy <cmd>` when garbled.',
  'The hook keeps exit codes unchanged.',
  '- `rtk gain` - token savings, overall and per command.'
].join('\n')

const noFiles = () => {
  throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
}

test('auto falls back to the built-in summary when no guidance file is readable', () => {
  const text = buildAwarenessText({ config: {}, cwd: 'C:/nowhere', home: 'C:/nohome', env: {}, readFile: noFiles })
  assert.equal(text, AWARENESS_TEXT)
})

test('auto injects the official RTK.md, adapted to DSH wording', () => {
  const text = buildAwarenessText({
    config: {},
    cwd: 'C:/proj',
    home: 'C:/home',
    env: {},
    readFile: (file) => {
      if (file.endsWith('RTK.md')) return OFFICIAL
      throw new Error('ENOENT')
    }
  })
  assert.match(text, /The DSH pre-execute layer rewrites each shell command/)
  assert.match(text, /the DSH rewrite layer keeps exit codes unchanged/)
  assert.match(text, /the `rtk` tool/)
  assert.doesNotMatch(text, /rtk proxy/)
  assert.doesNotMatch(text, /Claude Code/)
  assert.match(text, /`rtk_stats` reports savings/)
})

test('off registers nothing; builtin never touches the disk', () => {
  assert.equal(buildAwarenessText({ config: { awareness: 'off' } }), null)
  const text = buildAwarenessText({
    config: { awareness: 'builtin' },
    readFile() {
      throw new Error('the builtin mode must not read files')
    }
  })
  assert.equal(text, AWARENESS_TEXT)
})

test('guidance files are probed most-specific first', () => {
  const files = guidanceFiles({
    cwd: 'C:/proj',
    home: 'C:/home',
    env: { APPDATA: 'C:/appdata' },
    override: 'D:/custom/RTK.md'
  })
  assert.equal(files[0], 'D:/custom/RTK.md')
  assert.ok(files[1].endsWith('RTK.md') && files[1].includes('proj'))
  assert.equal(new Set(files).size, files.length)
})

test('readGuidance skips unreadable files and caps very long guidance', () => {
  const files = ['missing.md', 'long.md']
  const found = readGuidance(files, {
    readFile: (file) => {
      if (file === 'missing.md') throw new Error('EACCES')
      return 'x'.repeat(50)
    },
    maxChars: 10
  })
  assert.ok(found)
  assert.equal(found.source, 'long.md')
  assert.match(found.text, /^x{10}\n\[guidance truncated\]$/)
})

test('adaptGuidance leaves legitimate upstream references intact', () => {
  const adapted = adaptGuidance('Use `rtk gain` and RTK_DISABLED=1. `rtk proxy <cmd>` is gone.')
  assert.match(adapted, /`rtk gain`/)
  assert.match(adapted, /RTK_DISABLED=1/)
  assert.doesNotMatch(adapted, /rtk proxy/)
})
