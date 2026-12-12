import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CtxStore } from '../lib/core/store.js'
import { commitMerge, planMerge, surfaceIndexOf } from '../lib/core/merge.js'

function withStore(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'ctxvm-merge-'))
  const store = new CtxStore({ dir, sessionId: 's1' })
  try {
    return fn(store)
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
}

/** Projection where the given blocks occupy consecutive surface indices. */
function projectionWith(blockIds, { gapAfter } = {}) {
  const nodes = [{ seq: 0, zone: 0, atomicGroupId: 0, estTokens: 10, canonicalHash: 'z0', prefixHash: 'p0' }]
  blockIds.forEach((id, index) => {
    nodes.push({
      seq: 100 + index * 10,
      zone: 1,
      atomicGroupId: 100 + index,
      estTokens: 100,
      canonicalHash: id,
      prefixHash: `p${index}`,
      blockId: id,
      coveredRange: { startSeq: index + 1, endSeq: index + 1 },
    })
    if (gapAfter === index) nodes.push({ seq: 500, zone: 2, atomicGroupId: 500, estTokens: 50, canonicalHash: 'gap', prefixHash: 'pg' })
  })
  return { snapshot: { sessionId: 's1', surfaceGeneration: 0, zone0HeaderHash: 'z', nodes, liveSeqSet: new Set(), hasOpenToolCall: false }, zone0Text: '', tailNodes: 0 }
}

function freezeBlocks(store, count) {
  const ids = []
  for (let index = 0; index < count; index++) {
    const block = store.putBlock({ tier: 1, text: `phase ${index}: ${'detail '.repeat(20)}`, members: [{ kind: 'seq', value: String(index + 1) }] })
    ids.push(block.id)
  }
  return ids
}

const shrink = (bodies) => bodies.map((body, index) => `${index + 1}. ${body.split(':')[0]}`).join('\n')

test('adjacent T1 blocks merge into one T2 with full lineage', () => {
  withStore((store) => {
    const ids = freezeBlocks(store, 3)
    const projection = projectionWith(ids)
    const plan = planMerge(store, projection, { minBlocks: 2, maxTokens: 10_000, compress: shrink })

    assert.ok(plan !== undefined)
    assert.deepEqual(plan.sourceIds, ids)
    assert.ok(plan.tokens < plan.sourceTokens, 'a merge must shrink, never grow')

    const merged = commitMerge(store, plan)
    assert.ok(merged !== undefined)
    assert.deepEqual(store.listBlocks().map((block) => block.id), [merged])
    assert.equal(store.getBlock(merged)?.tier, 2)
    assert.deepEqual(store.expandBlock(merged).seqs, [1, 2, 3], 'lineage survives the merge')
  })
})

test('merging is refused without a compressor that actually shrinks', () => {
  withStore((store) => {
    const ids = freezeBlocks(store, 3)
    const projection = projectionWith(ids)
    assert.equal(planMerge(store, projection, { minBlocks: 2, maxTokens: 10_000 }), undefined, 'no compressor, no merge')
    const grow = (bodies) => bodies.map((body) => `### part\n${body}`).join('\n\n')
    assert.equal(planMerge(store, projection, { minBlocks: 2, maxTokens: 10_000, compress: grow }), undefined, 'a growing body is not a merge')
  })
})

test('a gap in the surface splits the runs, and a later run can still qualify', () => {
  withStore((store) => {
    const ids = freezeBlocks(store, 3)
    const projection = projectionWith(ids, { gapAfter: 0 })
    const plan = planMerge(store, projection, { minBlocks: 2, maxTokens: 10_000, compress: shrink })
    assert.ok(plan !== undefined, 'blocks 2 and 3 remain adjacent after the gap')
    assert.deepEqual(plan.sourceIds, ids.slice(1))
  })
})

test('surface position is resolved through the checkpoint block id', () => {
  withStore((store) => {
    const ids = freezeBlocks(store, 2)
    const projection = projectionWith(ids)
    const blocks = store.listBlocks(1)
    assert.equal(surfaceIndexOf(projection, blocks[0]), 1)
    assert.equal(surfaceIndexOf(projection, blocks[1]), 2)
  })
})
