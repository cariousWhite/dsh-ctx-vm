/**
 * CADOC gate: decide whether folding a consumed region is actually cheaper.
 *
 * Model. Folding rewrites the derivation of a *consumed* region, so everything
 * after it must be re-read by the provider on the next request (`L_suffix`
 * tokens at the fresh-input price `r_u`), while the savings (`Δ_saved`) apply
 * to every remaining turn (`T_rem`), billed at the cache-read price `r_c`.
 *
 *     T_rem · Δ_saved · r_c  >  L_suffix · (r_u − r_c) + C_fold · r_u
 *
 * Dividing by `r_u` keeps the decision in one dimensionless knob,
 * `alpha = r_c / r_u`: DeepSeek ≈ 0.02 (50:1), OpenAI/Anthropic ≈ 0.10 (10:1).
 * The gate therefore arms far larger batches on DeepSeek by construction.
 */

/** Inputs to one gate evaluation. */
export interface GateInput {
  /** Expected turns after this fold. */
  residualTurns: number
  /** Tokens the fold removes from the resident context. */
  savedTokens: number
  /** Tokens downstream of the fold that must be re-read once. */
  suffixTokens: number
  /** `r_c / r_u`: cache-read price over fresh-input price. */
  cachePriceRatio: number
  /**
   * `r_w / r_u`: cache-*write* price over fresh-input price. DeepSeek ≈ 1.0,
   * Anthropic's 5-minute cache is 1.25× and its 1-hour cache 2.0×, so the
   * rewrite penalty is `(cacheWriteRatio - cachePriceRatio)`, not a hard-coded
   * `1 - alpha`.
   */
  cacheWriteRatio: number
  /** Token-equivalents charged to the fold itself (instruction + summary output). */
  foldCostTokens: number
  /** Current measured context size. */
  totalTokens: number
  /** Anti-rot hard ceiling. */
  rotCeiling: number
  /** Smallest batch worth arming on economic grounds. */
  minBatchTokens: number
}

/** Why the gate reached its verdict. */
export type GateReason = 'economy' | 'rot-ceiling' | 'below-threshold' | 'below-min-batch' | 'nothing-to-fold'

/** Result of one evaluation. */
export interface GateVerdict {
  fire: boolean
  reason: GateReason
  /** Net token-equivalents (in fresh-input units) when firing. */
  netBenefit: number
  /** Break-even batch size for the current price ratio. */
  breakEvenTokens: number
}

/**
 * How many more times the folded prefix is expected to be reused.
 *
 * A configured value wins. `0` means auto: a session that has already run N
 * requests has outlived N rounds of doubt, so half of the observed run is a
 * conservative horizon. Measuring the gap between folds instead would feed the
 * fold rate back into its own input and oscillate; a cumulative request count
 * cannot, and it costs no storage.
 */
export function effectiveResidualTurns(configured: number, requests: number): number {
  if (configured > 0) return configured
  return Math.max(12, Math.min(32, Math.round(requests * 0.5)))
}

/**
 * Net benefit of folding, in fresh-input-token equivalents.
 * Positive means the fold pays for itself.
 */
export function netBenefit(input: Omit<GateInput, 'totalTokens' | 'rotCeiling' | 'minBatchTokens'>): number {
  const earning = input.residualTurns * input.savedTokens * input.cachePriceRatio
  const costing = input.suffixTokens * Math.max(0, input.cacheWriteRatio - input.cachePriceRatio) + input.foldCostTokens
  return earning - costing
}

/** Smallest `savedTokens` that pays for itself at the current ratio. */
export function breakEvenTokens(
  input: Pick<GateInput, 'residualTurns' | 'suffixTokens' | 'cachePriceRatio' | 'cacheWriteRatio' | 'foldCostTokens'>,
): number {
  const earningPerToken = input.residualTurns * input.cachePriceRatio
  if (earningPerToken <= 0) return Number.POSITIVE_INFINITY
  return Math.ceil(
    (input.suffixTokens * Math.max(0, input.cacheWriteRatio - input.cachePriceRatio) + input.foldCostTokens) / earningPerToken,
  )
}

/**
 * Evaluate both conditions: economic net gain, and the absolute anti-rot red line.
 *
 * The red line only makes sense when one fold actually restores headroom. In a
 * session far past the ceiling (e.g. 578k tokens against a 140k cap) folding a
 * 40k window cannot bring it back under, and the only thing the forced fold
 * achieves is invalidating every cached token after it — measured at ~530k
 * tokens of full-price re-read for ~40k of savings. So the forced branch only
 * fires when the projected post-fold size lands at or below the ceiling; when it
 * cannot, the ordinary economy test decides.
 */
/**
 * True when the static prompt base is large enough that folding can barely move
 * the number the gate compares.
 *
 * Tool schemas, the skills catalog and the system prompt ride in every request
 * and no fold can remove one of them, so in that regime a persistent "over the
 * ceiling" reading is structural rather than a plugin failure. It is reported,
 * never compensated: folding the base out of the comparison would let the real
 * prompt drift past a 128k window before the gate noticed.
 */
export function baseHeavy(overheadTokens: number, ceiling: number): boolean {
  return ceiling > 0 && overheadTokens >= ceiling * 0.7
}

export function evaluateGate(input: GateInput): GateVerdict {
  const breakEven = breakEvenTokens(input)
  if (input.savedTokens <= 0) {
    return { fire: false, reason: 'nothing-to-fold', netBenefit: 0, breakEvenTokens: breakEven }
  }
  const benefit = netBenefit(input)
  if (input.totalTokens > input.rotCeiling) {
    const projected = input.totalTokens - input.savedTokens
    // A rot-triggered fold must still be worth its cache invalidation: without a
    // batch floor every 1–2 turns of growth re-fires the fold and each one pays a
    // full-price suffix re-read for a few thousand tokens of relief.
    const batchFloor = Math.min(input.minBatchTokens, Math.floor(input.rotCeiling * 0.25))
    const severelyOver = input.totalTokens > input.rotCeiling * 1.25
    if (projected <= input.rotCeiling && (input.savedTokens >= batchFloor || severelyOver)) {
      return { fire: true, reason: 'rot-ceiling', netBenefit: benefit, breakEvenTokens: breakEven }
    }
    // Far past the ceiling, restoring headroom matters more than net benefit: a
    // fold that shrinks by more than it invalidates is allowed through even when
    // the amortised benefit is still negative (saved >= suffix already blocks the
    // "bite 40k off a 578k prefix" accident).
    if (severelyOver && input.savedTokens >= Math.max(input.suffixTokens, batchFloor)) {
      return { fire: true, reason: 'rot-ceiling', netBenefit: benefit, breakEvenTokens: breakEven }
    }
    // A fold that cannot restore headroom buys nothing but cache invalidation.
    if (benefit > 0) return { fire: true, reason: 'economy', netBenefit: benefit, breakEvenTokens: breakEven }
    return { fire: false, reason: 'below-threshold', netBenefit: benefit, breakEvenTokens: breakEven }
  }
  if (input.savedTokens < input.minBatchTokens) {
    return { fire: false, reason: 'below-min-batch', netBenefit: benefit, breakEvenTokens: breakEven }
  }
  if (benefit <= 0) {
    return { fire: false, reason: 'below-threshold', netBenefit: benefit, breakEvenTokens: breakEven }
  }
  return { fire: true, reason: 'economy', netBenefit: benefit, breakEvenTokens: breakEven }
}
