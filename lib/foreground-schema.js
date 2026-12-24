/**
 * Output schema shared by the tools that run a foreground command through
 * RTK (`rtk`, `rtk_stats`, `rtk_recall`, and the non-native pwsh fallback).
 * The native-wrapped pwsh shadow uses stock pwsh's own `output` instead.
 * Shape matches `canonicalResult()` in
 * lib/pwsh-tool.js and the raw JSON Schema subset enforced by
 * `ctx.tools.register` (see tests/schema.test.mjs).
 */
export const FOREGROUND_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['kind', 'exitCode', 'signal', 'timedOut', 'aborted', 'timeoutMs', 'stdout', 'stderr'],
  properties: {
    kind: { type: 'string', const: 'foreground' },
    exitCode: { oneOf: [{ type: 'integer' }, { type: 'null' }] },
    signal: { oneOf: [{ type: 'string' }, { type: 'null' }] },
    timedOut: { type: 'boolean' },
    aborted: { type: 'boolean' },
    timeoutMs: { type: 'number' },
    stdout: {
      type: 'object',
      additionalProperties: false,
      required: ['text', 'truncated'],
      properties: {
        text: { type: 'string' },
        truncated: { type: 'boolean' },
        spillPath: { type: 'string' }
      }
    },
    stderr: {
      type: 'object',
      additionalProperties: false,
      required: ['text', 'truncated'],
      properties: {
        text: { type: 'string' },
        truncated: { type: 'boolean' },
        spillPath: { type: 'string' }
      }
    },
    sandbox: {
      type: 'object',
      additionalProperties: false,
      required: ['mode', 'denied'],
      properties: {
        mode: { type: 'string' },
        denied: { type: 'boolean' },
        enforcement: { type: 'string' },
        runnerFailed: { type: 'boolean' }
      }
    }
  }
}
