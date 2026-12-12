/**
 * Real-usage accounting.
 *
 * The provider reports three disjoint input classes. Everything the plugin
 * bills, predicts or gates must use `totalInput`, never `inputTokens` alone —
 * on DeepSeek the cached share is ~98% of a long prompt, so the naive reading
 * is off by two orders of magnitude.
 */

/** The shape DSH reports on `assistant/message.usage`. */
export interface UsageReport {
  inputTokens?: number
  outputTokens?: number
  totalTokens?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  reasoningTokens?: number
}

/** Accumulated per-session usage. */
export interface UsageTotals {
  requests: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  /** `input + cacheRead + cacheWrite`; what the bill is computed from. */
  totalInput: number
  /** `cacheRead / totalInput`, 0 when nothing was measured yet. */
  cacheHitRate: number
  /** Prompt size of the most recent request, best proxy for live context length. */
  lastPromptTokens: number
  /** Advertised model window, when the route reported one. */
  contextWindow?: number
}

/** Empty accumulator. */
export function emptyTotals(): UsageTotals {
  return {
    requests: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalInput: 0,
    cacheHitRate: 0,
    lastPromptTokens: 0,
  }
}

/** The three disjoint input classes summed. */
export function totalInputOf(usage: UsageReport): number {
  return (usage.inputTokens ?? 0) + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)
}

/** Fold one provider report into the accumulator. Returns a new object. */
export function applyUsage(totals: UsageTotals, usage: UsageReport, contextWindow?: number): UsageTotals {
  const inputTokens = totals.inputTokens + (usage.inputTokens ?? 0)
  const cacheReadTokens = totals.cacheReadTokens + (usage.cacheReadTokens ?? 0)
  const cacheWriteTokens = totals.cacheWriteTokens + (usage.cacheWriteTokens ?? 0)
  const totalInput = inputTokens + cacheReadTokens + cacheWriteTokens
  const promptTokens = totalInputOf(usage)
  return {
    requests: totals.requests + 1,
    inputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    outputTokens: totals.outputTokens + (usage.outputTokens ?? 0),
    totalInput,
    cacheHitRate: totalInput === 0 ? 0 : cacheReadTokens / totalInput,
    lastPromptTokens: promptTokens > 0 ? promptTokens : totals.lastPromptTokens,
    ...(contextWindow === undefined ? (totals.contextWindow === undefined ? {} : { contextWindow: totals.contextWindow }) : { contextWindow }),
  }
}

/** Hard anti-rot ceiling: `min(window * ratio, absolute cap)`. */
export function rotCeiling(contextWindow: number | undefined, ratio: number, absoluteCap: number): number {
  if (contextWindow === undefined || contextWindow <= 0) return absoluteCap
  return Math.min(Math.floor(contextWindow * ratio), absoluteCap)
}
