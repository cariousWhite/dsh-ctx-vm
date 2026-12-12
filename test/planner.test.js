import test from 'node:test'
import assert from 'node:assert/strict'
import { buildSnapshot, evaluateReplace } from '../lib/core/planner.js'

const node = (seq, overrides = {}) => ({
  seq,
  zone: 2,
  atomicGroupId: seq,
  estTokens: 100,
  canonicalHash: `h${seq}`,
  ...overrides,
})

const pricing = { cacheReadRatio: 0.02, cacheWriteRatio: 1 }

test('prefix hashes chain and never change for earlier nodes', () => {
  const short = buildSnapshot({ sessionId: 's', surfaceGeneration: 1, zone0HeaderHash: 'z0', nodes: [node(1), node(2)] })
  const long = buildSnapshot({ sessionId: 's', surfaceGeneration: 1, zone0HeaderHash: 'z0', nodes: [node(1), node(2), node(3)] })
  assert.equal(short.nodes[0].prefixHash, long.nodes[0].prefixHash)
  assert.equal(short.nodes[1].prefixHash, long.nodes[1].prefixHash)
  assert.notEqual(long.nodes[2].prefixHash, long.nodes[1].prefixHash)
})

test('a surface replacement must not disturb earlier prefix hashes', () => {
  const before = buildSnapshot({ sessionId: 's', surfaceGeneration: 1, zone0HeaderHash: 'z0', nodes: [node(1), node(2), node(3)] })
  // A fold bumps contentGeneration in DSH; identical untouched nodes must keep
  // their prefix hashes, otherwise prefix stability can never be shown.
  const after = buildSnapshot({ sessionId: 's', surfaceGeneration: 7, zone0HeaderHash: 'z0', nodes: [node(1), node(2), node(3)] })
  assert.equal(before.nodes[0].prefixHash, after.nodes[0].prefixHash)
  assert.equal(before.nodes[2].prefixHash, after.nodes[2].prefixHash)
})

test('a different Zone 0 header re-seeds every prefix hash', () => {
  const a = buildSnapshot({ sessionId: 's', surfaceGeneration: 1, zone0HeaderHash: 'z0', nodes: [node(1)] })
  const b = buildSnapshot({ sessionId: 's', surfaceGeneration: 1, zone0HeaderHash: 'z0-changed', nodes: [node(1)] })
  assert.notEqual(a.nodes[0].prefixHash, b.nodes[0].prefixHash)
})

test('zone 0 is immutable', () => {
  const snapshot = buildSnapshot({ sessionId: 's', surfaceGeneration: 1, zone0HeaderHash: 'z0', nodes: [node(1, { zone: 0 }), node(2), node(3)] })
  const verdict = evaluateReplace(snapshot, { startIndex: 0, endIndex: 1, replacementTokens: 50, sidechainCostTokens: 0 }, pricing)
  assert.equal(verdict.valid, false)
  assert.match(verdict.rejectReason, /zone 0/)
})

test('zone 3 is never folded', () => {
  const snapshot = buildSnapshot({
    sessionId: 's',
    surfaceGeneration: 1,
    zone0HeaderHash: 'z0',
    nodes: [node(1), node(2), node(3, { zone: 3 })],
  })
  const verdict = evaluateReplace(snapshot, { startIndex: 1, endIndex: 2, replacementTokens: 10, sidechainCostTokens: 0 }, pricing)
  assert.equal(verdict.valid, false)
  assert.match(verdict.rejectReason, /protected tail/)
})

test('an atomic tool-call group is never split', () => {
  const snapshot = buildSnapshot({
    sessionId: 's',
    surfaceGeneration: 1,
    zone0HeaderHash: 'z0',
    nodes: [node(1), node(2, { atomicGroupId: 9 }), node(3, { atomicGroupId: 9 }), node(4)],
  })
  const split = evaluateReplace(snapshot, { startIndex: 1, endIndex: 1, replacementTokens: 10, sidechainCostTokens: 0 }, pricing)
  assert.equal(split.valid, false)
  assert.match(split.rejectReason, /atomic group/)
  const whole = evaluateReplace(snapshot, { startIndex: 1, endIndex: 2, replacementTokens: 10, sidechainCostTokens: 0 }, pricing)
  assert.equal(whole.valid, true)
})

test('an unfinished tool call elsewhere does not veto a range that avoids it', () => {
  // Real regression: one aborted turn left an orphan call in the protected tail
  // and the global veto disabled folding for the rest of a 550k session.
  const snapshot = buildSnapshot({ sessionId: 's', surfaceGeneration: 1, zone0HeaderHash: 'z0', nodes: [node(1), node(2), node(3)], hasOpenToolCall: true })
  const verdict = evaluateReplace(snapshot, { startIndex: 0, endIndex: 1, replacementTokens: 10, sidechainCostTokens: 0 }, pricing)
  assert.equal(verdict.valid, true, 'the range does not touch the open call')
})

test('a range that would split the open call is still refused', () => {
  const snapshot = buildSnapshot({
    sessionId: 's',
    surfaceGeneration: 1,
    zone0HeaderHash: 'z0',
    nodes: [node(1), node(2, { atomicGroupId: 7 }), node(3, { atomicGroupId: 7 })],
    hasOpenToolCall: true,
  })
  const verdict = evaluateReplace(snapshot, { startIndex: 1, endIndex: 1, replacementTokens: 10, sidechainCostTokens: 0 }, pricing)
  assert.equal(verdict.valid, false)
  assert.match(verdict.rejectReason, /atomic group/)
})

test('the rewrite penalty covers the new suffix only, not the deleted bytes', () => {
  const nodes = Array.from({ length: 10 }, (_, index) => node(index + 1))
  const snapshot = buildSnapshot({ sessionId: 's', surfaceGeneration: 1, zone0HeaderHash: 'z0', nodes })
  const verdict = evaluateReplace(snapshot, { startIndex: 4, endIndex: 6, replacementTokens: 40, sidechainCostTokens: 1_500 }, pricing, 12)
  assert.equal(verdict.valid, true)
  assert.equal(verdict.preservedPrefixTokens, 400)
  // tail (300) + replacement (40): the 300 shadowed tokens leave the request.
  assert.equal(verdict.bustedSuffixTokens, 340)
  assert.equal(verdict.savedTokensPerTurn, 260)
  assert.deepEqual(verdict.shadowedSeqs, [5, 6, 7])
  // cost = 340*0.98 + 1500 = 1833.2 ; earning/turn = 260*0.02 = 5.2
  assert.equal(verdict.breakEvenTurns, Math.ceil(1833.2 / 5.2))
  assert.ok(verdict.netBenefit < 0, 'twelve turns do not repay a 1.5k-token side chain')
})

test('a big fold over a small tail pays back quickly', () => {
  const nodes = [
    ...Array.from({ length: 50 }, (_, index) => node(index + 1, { estTokens: 1_000 })),
    node(51, { estTokens: 200, zone: 3 }),
  ]
  const snapshot = buildSnapshot({ sessionId: 's', surfaceGeneration: 1, zone0HeaderHash: 'z0', nodes })
  const verdict = evaluateReplace(snapshot, { startIndex: 0, endIndex: 49, replacementTokens: 1_000, sidechainCostTokens: 1_500 }, pricing, 20)
  assert.equal(verdict.valid, true)
  assert.equal(verdict.savedTokensPerTurn, 49_000)
  // 49k saved x 0.02 = 980/turn against a 2,676-token cost: three turns.
  assert.equal(verdict.breakEvenTurns, 3)
  assert.ok(verdict.netBenefit > 0)
})

test('replacing a range with something larger is refused', () => {
  const snapshot = buildSnapshot({ sessionId: 's', surfaceGeneration: 1, zone0HeaderHash: 'z0', nodes: [node(1), node(2)] })
  const verdict = evaluateReplace(snapshot, { startIndex: 0, endIndex: 1, replacementTokens: 500, sidechainCostTokens: 0 }, pricing)
  assert.equal(verdict.valid, false)
  assert.match(verdict.rejectReason, /not smaller/)
})
