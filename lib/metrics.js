/**
 * Per-plugin-instance metrics for `rtk_stats` action `plugin`.
 *
 * Privacy & memory invariants:
 * - Local to one plugin `apply()` instance (passed on `services.metrics`).
 *   Never module-global, so two profiles/instances never mix counters.
 * - Stores ONLY integer counters and bounded numeric duration samples.
 *   Command strings and tool output text are never recorded.
 * - Average and P95 are computed over a bounded sliding window of the most
 *   recent samples (`sampleLimit`, default 512), not all history.
 */

export const METRICS_SAMPLE_LIMIT = 512

const COUNTER_KEYS = [
  'probes',
  'proposals',
  'rewritten',
  'noRewrite',
  'denied',
  'askBlocked',
  'semanticFallbacks',
  'timeouts',
  'cancelled',
  'unavailable',
  'errors',
  'pipeAttempts',
  'pipeCompressed',
  'pipeRejected',
  'pipeTimeouts',
  'pipeErrors',
  'pipeInputBytes',
  'pipeOutputBytes',
  'pipeSavedBytes',
  'backgroundSkipped',
  'bypassAfterRewrite',
  'recallCalls',
  'recallHits',
  'recallUnavailable'
]

/**
 * @param {{ sampleLimit?: number }} [options]
 */
export function createMetrics(options = {}) {
  const limit = options.sampleLimit
  const sampleLimit =
    typeof limit === 'number' && Number.isFinite(limit) && limit >= 1 ? Math.floor(limit) : METRICS_SAMPLE_LIMIT
  const counters = {}
  for (const key of COUNTER_KEYS) counters[key] = 0
  return {
    counters,
    samples: { probeMs: [], pipeMs: [] },
    sampleLimit
  }
}

export function bumpMetric(metrics, key, delta = 1) {
  if (!metrics || typeof metrics !== 'object' || !metrics.counters) return
  if (typeof metrics.counters[key] !== 'number') metrics.counters[key] = 0
  metrics.counters[key] += delta
}

export function recordDuration(metrics, bucket, ms) {
  if (!metrics || !metrics.samples || typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return
  const list = metrics.samples[bucket]
  if (!Array.isArray(list)) return
  list.push(ms)
  const limit = metrics.sampleLimit || METRICS_SAMPLE_LIMIT
  if (list.length > limit) list.splice(0, list.length - limit)
}

function summarizeSamples(list) {
  const values = Array.isArray(list) ? list.filter((v) => typeof v === 'number' && Number.isFinite(v)) : []
  if (values.length === 0) return { samples: 0, avg: 0, p95: 0 }
  const avg = values.reduce((sum, v) => sum + v, 0) / values.length
  const sorted = [...values].sort((a, b) => a - b)
  const rank = Math.max(1, Math.ceil(0.95 * sorted.length))
  const p95 = sorted[rank - 1]
  const round = (n) => Math.round(n * 100) / 100
  return { samples: values.length, avg: round(avg), p95: round(p95) }
}

/**
 * JSON-serializable snapshot of this instance's counters and bounded stats.
 */
export function snapshotMetrics(metrics) {
  const source = metrics && metrics.counters ? metrics.counters : {}
  const counters = {}
  for (const key of COUNTER_KEYS) counters[key] = typeof source[key] === 'number' ? source[key] : 0
  const savedPercent =
    counters.pipeInputBytes > 0
      ? Math.round((counters.pipeSavedBytes / counters.pipeInputBytes) * 10000) / 100
      : 0
  return {
    scope: 'plugin-instance',
    counters,
    probeDurationMs: summarizeSamples(metrics?.samples?.probeMs),
    pipeDurationMs: summarizeSamples(metrics?.samples?.pipeMs),
    pipe: {
      attempts: counters.pipeAttempts,
      compressed: counters.pipeCompressed,
      rejected: counters.pipeRejected,
      timeouts: counters.pipeTimeouts,
      errors: counters.pipeErrors,
      inputBytes: counters.pipeInputBytes,
      outputBytes: counters.pipeOutputBytes,
      savedBytes: counters.pipeSavedBytes,
      savedPercent
    }
  }
}

/** Human-readable plain-text report (no commands, no output excerpts). */
export function formatMetricsText(snapshot) {
  const c = snapshot.counters
  const p = snapshot.pipe
  const pd = snapshot.probeDurationMs
  const td = snapshot.pipeDurationMs
  return [
    'dsh-rtk plugin metrics (this plugin instance; local counters only, no commands or output stored)',
    `probes: ${c.probes} (rewritten: ${c.rewritten}, proposals: ${c.proposals}, no rewrite: ${c.noRewrite}, denied: ${c.denied}, ask blocked: ${c.askBlocked})`,
    `fallbacks/failures: semantic guard fallbacks: ${c.semanticFallbacks}, timeouts: ${c.timeouts}, cancelled: ${c.cancelled ?? 0}, unavailable: ${c.unavailable}, errors: ${c.errors}`,
    `probe duration ms (last ${pd.samples} sample window): avg ${pd.avg}, p95 ${pd.p95}`,
    `rtk pipe: attempts ${p.attempts}, compressed ${p.compressed}, rejected ${p.rejected}, timeouts ${p.timeouts}, errors ${p.errors}`,
    `rtk pipe bytes (accepted): input ${p.inputBytes}, output ${p.outputBytes}, saved ${p.savedBytes} (${p.savedPercent}%)`,
    `rtk pipe duration ms (last ${td.samples} sample window): avg ${td.avg}, p95 ${td.p95}`,
    `background skipped: ${c.backgroundSkipped}, bypass after rewrite: ${c.bypassAfterRewrite}, recall: ${c.recallCalls} (hits: ${c.recallHits}, unavailable: ${c.recallUnavailable})`
  ].join('\n')
}
