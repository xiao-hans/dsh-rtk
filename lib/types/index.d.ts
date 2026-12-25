import type { Context } from '@deepseek-ai/cordis'

export declare const name: 'dsh-rtk'
export declare const inject: string[]

export type PluginMode = 'auto' | 'rewrite' | 'off'
export type AwarenessMode = 'auto' | 'builtin' | 'off'
export type AskPolicy = 'allow' | 'block'

export interface PluginConfig {
  mode?: PluginMode
  shellTools?: string[]
  excludeTools?: string[]
  timeoutMs?: number
  maxCommandChars?: number
  askPolicy?: AskPolicy
  dbRedirect?: boolean
  awareness?: AwarenessMode
  guidanceFile?: string
  awarenessMaxChars?: number
  semanticGuard?: boolean
  annotateRewrites?: boolean
  annotateMinBytes?: number
  compress?: boolean
  compressTools?: string[]
  compressExcludeTools?: string[]
  compressFileTools?: boolean
  compressRewritten?: boolean
  compressMinSavingsPercent?: number
  compressMinSavingsBytes?: number
  compressThresholdBytes?: number
  compressMaxBytes?: number
  compressTimeoutMs?: number
  recallTool?: boolean
  hookAudit?: boolean
  slashCommands?: boolean
}

export interface NormalizedConfig {
  mode: PluginMode
  shellTools: string[]
  excludeTools: string[]
  timeoutMs: number
  maxCommandChars: number
  askPolicy: AskPolicy
  dbRedirect: boolean
  awareness: AwarenessMode
  guidanceFile: string
  awarenessMaxChars: number
  semanticGuard: boolean
  annotateRewrites: boolean
  annotateMinBytes: number
  compress: boolean
  compressTools: string[]
  compressExcludeTools: string[]
  compressFileTools: boolean
  compressRewritten: boolean
  compressMinSavingsPercent: number
  compressMinSavingsBytes: number
  compressThresholdBytes: number
  compressMaxBytes: number
  compressTimeoutMs: number
  recallTool: boolean
  hookAudit: boolean
  slashCommands: boolean
}

export declare const Config: unknown
export declare function buildConfigSchema(z: unknown): unknown
export declare function normalizeConfig(config?: PluginConfig | null): NormalizedConfig
export declare const KNOWN_SHELL_TOOLS: string[]
export declare const KNOWN_FILE_TOOLS: string[]
export declare const AWARENESS_TEXT: string

export declare function apply(ctx: Context, config?: PluginConfig): void

export interface MetricsSnapshot {
  scope: 'plugin-instance'
  counters: Record<string, number>
  probeDurationMs: { samples: number; avg: number; p95: number }
  pipeDurationMs: { samples: number; avg: number; p95: number }
  pipe: {
    attempts: number
    compressed: number
    rejected: number
    timeouts: number
    errors: number
    inputBytes: number
    outputBytes: number
    savedBytes: number
    savedPercent: number
  }
}
