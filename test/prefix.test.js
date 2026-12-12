import test from 'node:test'
import assert from 'node:assert/strict'
import { renderZone0, renderZone1, buildZoneSnapshot, tailStart } from '../lib/core/zones.js'
import { sha256Hex } from '../lib/core/hash.js'

const b1 = { id: 'blk_0001', tier: 1, text: 'decision: use SQLite CAS', tokens: 6, startSeq: 1, endSeq: 3 }
const b2 = { id: 'blk_0002', tier: 1, text: 'artifact: src/a.ts:42 MAX_BACKOFF_MS', tokens: 7, startSeq: 4, endSeq: 6 }
const b3 = { id: 'blk_0003', tier: 2, text: 'merged: phases 1-3', tokens: 5, startSeq: 7, endSeq: 9 }

test('zone 0 renders byte-identically for identical input', () => {
  const first = renderZone0('SYSTEM PROMPT', 'note')
  const second = renderZone0('SYSTEM PROMPT', 'note')
  assert.equal(first, second)
  assert.equal(sha256Hex(first), sha256Hex(second))
})

test('zone 0 changes only when its inputs change', () => {
  const base = sha256Hex(renderZone0('SYSTEM', 'note'))
  assert.equal(sha256Hex(renderZone0('SYSTEM', 'note')), base)
  assert.notEqual(sha256Hex(renderZone0('SYSTEM', 'note2')), base)
})

test('zone 1 is append-only: an older render is a byte prefix of a newer one', () => {
  const before = renderZone1([b1, b2])
  const after = renderZone1([b1, b2, b3])
  assert.ok(after.startsWith(before), 'appending a block must not rewrite earlier bytes')
})

test('zone 1 is order-independent and stable', () => {
  assert.equal(renderZone1([b2, b1]), renderZone1([b1, b2]))
  assert.equal(renderZone1([b1, b2]), renderZone1([b1, b2]))
})

test('appending turns leaves the frozen prefix hash untouched', () => {
  const first = buildZoneSnapshot({
    systemText: 'SYSTEM',
    protocolNote: 'note',
    blocks: [b1, b2],
    tailStartSeq: 10,
    headSeq: 12,
    zone2Events: 0,
    zone2Tokens: 100,
    zone3Events: 2,
    zone3Tokens: 200,
  })
  const later = buildZoneSnapshot({
    systemText: 'SYSTEM',
    protocolNote: 'note',
    blocks: [b1, b2],
    tailStartSeq: 20,
    headSeq: 26,
    zone2Events: 6,
    zone2Tokens: 900,
    zone3Events: 6,
    zone3Tokens: 1200,
  })
  assert.equal(first.zone0.hash, later.zone0.hash)
  assert.equal(first.zone1.hash, later.zone1.hash)
  assert.equal(first.prefixHash, later.prefixHash)
  assert.notEqual(first.totalTokens, later.totalTokens)
})

test('folding into zone 1 changes the prefix hash exactly once', () => {
  const before = buildZoneSnapshot({ systemText: 'S', protocolNote: 'n', blocks: [b1], headSeq: 4, zone2Events: 2, zone2Tokens: 50, zone3Events: 1, zone3Tokens: 20 })
  const after = buildZoneSnapshot({ systemText: 'S', protocolNote: 'n', blocks: [b1, b2], headSeq: 4, zone2Events: 2, zone2Tokens: 50, zone3Events: 1, zone3Tokens: 20 })
  assert.notEqual(before.prefixHash, after.prefixHash)
  assert.ok(after.zone1.text.startsWith(before.zone1.text))
})

test('the tail boundary protects the newest turns', () => {
  assert.equal(tailStart([0, 10, 20, 30], 2), 20)
  assert.equal(tailStart([0], 2), 0)
  assert.equal(tailStart([], 2), undefined)
})
