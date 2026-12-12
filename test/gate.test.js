import test from 'node:test'
import assert from 'node:assert/strict'
import { evaluateGate, breakEvenTokens, netBenefit } from '../lib/core/gate.js'

/** Shared shape; only the price ratio changes between the two cards. */
const base = {
  residualTurns: 12,
  suffixTokens: 2_000,
  cacheWriteRatio: 1,
  foldCostTokens: 1_500,
  totalTokens: 60_000,
  rotCeiling: 140_000,
  minBatchTokens: 20_000,
}

test('DeepSeek 50:1 — a large batch pays for itself', () => {
  const verdict = evaluateGate({ ...base, cachePriceRatio: 0.02, savedTokens: 30_000 })
  assert.equal(verdict.fire, true)
  assert.equal(verdict.reason, 'economy')
  assert.ok(verdict.netBenefit > 0)
})

test('DeepSeek 50:1 — a small batch is refused even when the suffix is tiny', () => {
  const verdict = evaluateGate({ ...base, cachePriceRatio: 0.02, savedTokens: 8_000 })
  assert.equal(verdict.fire, false)
  assert.equal(verdict.reason, 'below-min-batch')
})

test('DeepSeek 50:1 — saving little while rewriting a lot never fires', () => {
  const verdict = evaluateGate({ ...base, cachePriceRatio: 0.02, savedTokens: 21_000, suffixTokens: 200_000 })
  assert.equal(verdict.fire, false)
  assert.equal(verdict.reason, 'below-threshold')
})

test('the same economics fire earlier on a 10:1 provider', () => {
  const deepseek = evaluateGate({ ...base, cachePriceRatio: 0.02, savedTokens: 30_000, suffixTokens: 20_000 })
  const claude = evaluateGate({ ...base, cachePriceRatio: 0.1, savedTokens: 30_000, suffixTokens: 20_000 })
  assert.equal(deepseek.fire, false, 'DeepSeek must hoard a larger batch')
  assert.equal(claude.fire, true)
})

test('the anti-rot ceiling forces a fold that actually restores headroom', () => {
  // 150k against a 140k ceiling, and the fold removes 30k: it lands at 120k.
  const verdict = evaluateGate({
    ...base,
    cachePriceRatio: 0.02,
    savedTokens: 30_000,
    totalTokens: 150_000,
    rotCeiling: 140_000,
    suffixTokens: 400_000,
    minBatchTokens: 20_000,
  })
  assert.equal(verdict.fire, true)
  assert.equal(verdict.reason, 'rot-ceiling', 'the forced branch must beat a hopeless economy')
})

test('a fold that cannot restore headroom is not forced', () => {
  // The real regression: 578k resident against a 140k ceiling. Folding 40k
  // leaves 538k, so the fold buys nothing but ~530k tokens of cache invalidation.
  const verdict = evaluateGate({
    ...base,
    cachePriceRatio: 0.02,
    savedTokens: 40_000,
    totalTokens: 578_000,
    rotCeiling: 140_000,
    suffixTokens: 530_000,
    minBatchTokens: 20_000,
  })
  assert.equal(verdict.fire, false)
  assert.equal(verdict.reason, 'below-threshold', 'the economy gate decides again, and it says no')
  assert.ok(verdict.netBenefit < 0)
})

test('far past the ceiling, a genuinely profitable fold still fires', () => {
  const verdict = evaluateGate({
    ...base,
    cachePriceRatio: 0.02,
    residualTurns: 400,
    savedTokens: 40_000,
    totalTokens: 578_000,
    rotCeiling: 140_000,
    suffixTokens: 5_000,
    minBatchTokens: 20_000,
  })
  assert.equal(verdict.fire, true)
  // Far past the ceiling the fold is forced by the anti-rot guard even though it
  // cannot restore headroom in one step, so the reason is rot-ceiling.
  assert.equal(verdict.reason, 'rot-ceiling')
})

test('nothing to fold is never a fold', () => {
  const verdict = evaluateGate({ ...base, cachePriceRatio: 0.02, savedTokens: 0, totalTokens: 200_000 })
  assert.equal(verdict.fire, false)
  assert.equal(verdict.reason, 'nothing-to-fold')
})

test('break-even scales inversely with the price ratio', () => {
  const common = { residualTurns: 12, suffixTokens: 10_000, cacheWriteRatio: 1, foldCostTokens: 1_500 }
  const deepseek = breakEvenTokens({ ...common, cachePriceRatio: 0.02 })
  const claude = breakEvenTokens({ ...common, cachePriceRatio: 0.1 })
  assert.ok(deepseek > claude, 'the 50:1 card needs a bigger batch to break even')
  const atBreakEven = netBenefit({ ...common, cachePriceRatio: 0.02, savedTokens: deepseek })
  const earningPerToken = common.residualTurns * 0.02
  assert.ok(atBreakEven >= 0, 'break-even must not be a net loss')
  assert.ok(atBreakEven < earningPerToken, 'ceiling rounds up by less than one token of earning')
  assert.ok(netBenefit({ ...common, cachePriceRatio: 0.02, savedTokens: deepseek + 1 }) > 0)
})

test('an expensive cache write (Anthropic 1.25x) raises the bar', () => {
  const cheap = breakEvenTokens({ residualTurns: 12, suffixTokens: 10_000, cachePriceRatio: 0.1, cacheWriteRatio: 1, foldCostTokens: 1_500 })
  const pricey = breakEvenTokens({ residualTurns: 12, suffixTokens: 10_000, cachePriceRatio: 0.1, cacheWriteRatio: 1.25, foldCostTokens: 1_500 })
  assert.ok(pricey > cheap, 'a 1.25x cache write must require a bigger batch')
})
