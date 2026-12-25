import { KNOWN_SHELL_TOOLS, normalizeConfig } from './config.js'

const VALID_MODES = new Set(['auto', 'rewrite', 'off'])

/**
 * Recursively unwrap Cordis `Volatile` config references without taking a
 * runtime dependency on `@deepseek-ai/cosmokit`.
 */
export function unwrapVolatile(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const keys = Object.keys(value)
    if (
      typeof value.get === 'function' &&
      (Object.isFrozen(value) || keys.length <= 1) &&
      (keys.length === 0 || (keys.length === 1 && keys[0] === 'get'))
    ) {
      try {
        return unwrapVolatile(value.get())
      } catch {
        return undefined
      }
    }
  }
  return value
}

/**
 * Unwrap every top-level (and nested volatile-ref) field in raw plugin config.
 */
export function unwrapConfig(raw) {
  const root = unwrapVolatile(raw)
  if (!root || typeof root !== 'object' || Array.isArray(root)) return {}
  const out = {}
  for (const [key, value] of Object.entries(root)) {
    const unwrapped = unwrapVolatile(value)
    if (Array.isArray(unwrapped)) {
      out[key] = unwrapped.map((item) => unwrapVolatile(item))
    } else {
      out[key] = unwrapped
    }
  }
  return out
}

/**
 * Live configuration accessor shared by hooks, pwsh shadow and `/rtk`.
 * Reads through Cordis `.volatile()` references on every call and supports an
 * in-memory runtime `modeOverride` toggled by `/rtk off|auto|rewrite`.
 */
export function createLiveConfig(rawConfig) {
  let modeOverride = null
  let overrideBaseMode = null
  const get = () => {
    const normalized = normalizeConfig(unwrapConfig(rawConfig))
    if (modeOverride !== null && normalized.mode !== overrideBaseMode) {
      modeOverride = null
      overrideBaseMode = null
    }
    if (modeOverride !== null) {
      return { ...normalized, mode: modeOverride }
    }
    return normalized
  }
  return {
    get,
    setModeOverride(mode) {
      if (mode !== null && !VALID_MODES.has(mode)) {
        throw new Error(`invalid mode: expected auto, rewrite, off, or null; got ${JSON.stringify(mode)}`)
      }
      const currentBase = normalizeConfig(unwrapConfig(rawConfig)).mode
      if (mode === null || mode === currentBase) {
        modeOverride = null
        overrideBaseMode = null
      } else {
        modeOverride = mode
        overrideBaseMode = currentBase
      }
    },
    getModeOverride() {
      get()
      return modeOverride
    }
  }
}

function describe(schema, text) {
  return schema && typeof schema.description === 'function' ? schema.description(text) : schema
}

function makeVolatile(schema) {
  return schema && typeof schema.volatile === 'function' ? schema.volatile() : schema
}

function enumSchema(z, values, fallback, desc) {
  const base =
    typeof z.union === 'function' && typeof z.const === 'function'
      ? z.union(values.map((v) => z.const(v))).default(fallback)
      : z.string().default(fallback)
  return describe(base, desc)
}

/**
 * Build the optional Schemastery `Config` schema for DSH Settings UI.
 * Hot-reloadable fields are marked `.volatile()` when supported by `z`.
 * Startup-registration fields (`awareness`, `guidanceFile`,
 * `awarenessMaxChars`, `recallTool`, `slashCommands`) stay non-volatile.
 */
export function buildConfigSchema(z) {
  if (!z || typeof z.object !== 'function') return undefined
  return z.object({
    mode: makeVolatile(
      enumSchema(z, ['auto', 'rewrite', 'off'], 'auto', 'auto: rewrite + compress; rewrite: rewrite + markers only; off: disable rewriting and shadowing')
    ),
    shellTools: makeVolatile(
      describe(z.array(z.string()).default([]), `Additional shell tool names to rewrite (built-in: ${KNOWN_SHELL_TOOLS.join(', ')})`)
    ),
    excludeTools: makeVolatile(
      describe(z.array(z.string()).default([]), 'Shell tool names excluded from rewriting (including "pwsh" to disable shadowing)')
    ),
    timeoutMs: makeVolatile(
      describe(z.number().default(4000), 'Timeout in ms for each `rtk rewrite` probe')
    ),
    maxCommandChars: makeVolatile(
      describe(z.number().default(16384), 'Skip rewriting commands longer than this many characters')
    ),
    askPolicy: makeVolatile(
      enumSchema(z, ['allow', 'block'], 'allow', 'Handling for `rtk rewrite` exit code 3 (ask)')
    ),
    dbRedirect: makeVolatile(
      describe(z.boolean().default(false), 'Inject writable RTK_DB_PATH prelude on rewritten shell commands')
    ),
    semanticGuard: makeVolatile(
      describe(z.boolean().default(true), 'Verify rewritten commands still run the caller command before executing')
    ),
    annotateRewrites: makeVolatile(
      describe(z.boolean().default(true), 'Prepend `[rtk] ran:` / `[rtk] fell back:` markers on large results')
    ),
    annotateMinBytes: makeVolatile(
      describe(z.number().default(500), 'Minimum original UTF-8 byte length before adding a rewrite marker')
    ),
    compress: makeVolatile(
      describe(z.boolean().default(true), 'Run second-pass `rtk pipe` compression on eligible outputs in auto mode')
    ),
    compressTools: makeVolatile(
      describe(z.array(z.string()).default(['*']), 'Tool names eligible for `rtk pipe` compression (`*` for all non-file tools)')
    ),
    compressExcludeTools: makeVolatile(
      describe(z.array(z.string()).default([]), 'Tool names excluded from `rtk pipe` compression')
    ),
    compressFileTools: makeVolatile(
      describe(z.boolean().default(false), 'Allow `rtk pipe` compression on known file-reading tools (still skips numbered source & lockfiles)')
    ),
    compressRewritten: makeVolatile(
      describe(z.boolean().default(false), 'Allow `rtk pipe` re-compression of outputs already produced by rtk')
    ),
    compressMinSavingsPercent: makeVolatile(
      describe(z.number().default(15), 'Minimum UTF-8 byte savings percentage required to accept `rtk pipe` output')
    ),
    compressMinSavingsBytes: makeVolatile(
      describe(z.number().default(256), 'Minimum UTF-8 bytes saved required to accept `rtk pipe` output')
    ),
    compressThresholdBytes: makeVolatile(
      describe(z.number().default(2048), 'Minimum UTF-8 bytes before attempting `rtk pipe` compression')
    ),
    compressMaxBytes: makeVolatile(
      describe(z.number().default(2097152), 'Maximum UTF-8 bytes allowed as `rtk pipe` input')
    ),
    compressTimeoutMs: makeVolatile(
      describe(z.number().default(4000), 'Timeout in ms for each `rtk pipe` invocation')
    ),
    hookAudit: makeVolatile(
      describe(z.boolean().default(false), 'Pass RTK_HOOK_AUDIT=1 to `rtk rewrite` probes for `rtk hook-audit`')
    ),
    slashCommands: describe(z.boolean().default(true), 'Register the `/rtk` slash command when `dsh-commands` is available (restart to apply)'),
    awareness: enumSchema(z, ['auto', 'builtin', 'off'], 'auto', 'System-prompt RTK awareness source (restart to apply)'),
    guidanceFile: describe(z.string().default(''), 'Explicit path to an RTK.md guidance file (restart to apply)'),
    awarenessMaxChars: describe(z.number().default(4000), 'Maximum characters injected from RTK.md (restart to apply)'),
    recallTool: describe(z.boolean().default(true), 'Register the read-only `rtk_recall` tool (restart to apply)')
  })
}
