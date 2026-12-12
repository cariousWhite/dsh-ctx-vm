/**
 * Second round of red-team regressions: the gate must not oscillate on a 128k
 * window, and a consolidated fold must persist the block its checkpoint cites.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Config } from '../lib/config.js'
import { StoreRegistry } from '../lib/core/store.js'
import { evaluateGate } from '../lib/core/gate.js'
import { Logger } from '../lib/log.js'
import { TrackerRegistry } from '../lib/state.js'
import { foldOnce } from '../lib/seams/fold-runner.js'

const log = new Logger('silent')

function buildSession(extraTurns = 0) {
  let seq = 0
  const events = []
  const push = (type, data) => events.push({ seq: seq++, type, data })
  push('system/message', { turn: 0, step: 0, message: { role: 'system', content: [{ type: 'text', text: 'sys' }] } })
  for (let turn = 1; turn <= 3 + extraTurns; turn++) {
    push('user/message', { message: { role: 'user', content: [{ type: 'text', text: `q${turn}` }] } })
    push('assistant/message', { turn, step: 1, message: { role: 'assistant', content: [{ type: 'tool-call', id: `c${turn}`, name: 'read', arguments: `{"path":"f${turn}.ts"}` }] } })
    push('tool/result', { turn, step: 1, message: { role: 'tool', toolCallId: `c${turn}`, content: [{ type: 'text', text: `line${turn}\n`.repeat(120) }] } })
    push('assistant/message', { turn, step: 2, message: { role: 'assistant', content: [{ type: 'text', text: `a${turn}` }] } })
  }
  push('user/message', { message: { role: 'user', content: [{ type: 'text', text: 'live' }] } })
  const bySeq = new Map(events.map((event) => [event.seq, event]))
  return {
    id: 'consolidate',
    surface: { nodes: events.map((event) => event.seq) },
    eventAt: (at) => bySeq.get(at),
    append: () => undefined,
    requestContext: () => ({ provider: 'deepseek', model: 'deepseek-chat', contextWindow: 128000 }),
  }
}

test('a 128k window never oscillates and never reaches the hard limit', () => {
  const ceiling = 57_600
  let zone0 = 6_000
  let zone1 = 4_000
  let zone2 = 0
  const zone3 = 17_000
  let lastFold = -10
  let peak = 0
  const gaps = []
  for (let turn = 1; turn <= 40; turn++) {
    zone2 += 3_500
    const total = zone0 + zone1 + zone2 + zone3
    peak = Math.max(peak, total)
    assert.ok(total < 128_000, `turn ${turn}: ${total} reached the hard window`)
    const verdict = evaluateGate({
      residualTurns: 12,
      savedTokens: zone2,
      suffixTokens: zone3 + 1_200,
      cachePriceRatio: 0.02,
      cacheWriteRatio: 1,
      foldCostTokens: 0,
      totalTokens: total,
      rotCeiling: ceiling,
      minBatchTokens: 20_000,
    })
    if (verdict.fire) {
      gaps.push(turn - lastFold)
      lastFold = turn
      zone1 += 1_200
      zone2 = 0
      if (zone1 > Math.floor(ceiling * 0.15)) zone1 = 1_500
    }
  }
  assert.ok(peak < 90_000, `peak ${peak} left too little headroom`)
  assert.ok(gaps.length >= 2, `expected several folds, got ${gaps.length}`)
  for (const gap of gaps.slice(1)) assert.ok(gap >= 4, `fold gap ${gap} oscillates`)
})

test('a consolidated fold persists the block its checkpoint cites', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ctxvm-consolidate-'))
  const registry = new StoreRegistry(dir)
  const trackers = new TrackerRegistry()
  // consolidateTokens: 0 makes the second fold absorb the first checkpoint.
  const config = Config({ dbDir: dir, fold: { apply: true, minMessages: 2, consolidateTokens: 0 }, zone: { tailTurns: 2, retainTokens: 0 } })
  const deps = { config, registry, trackers, log }
  try {
    const first = buildSession(0)
    const plan1 = foldOnce(deps, first, undefined, { force: true })
    assert.ok(plan1 !== undefined, 'the first fold must apply')
    const store = registry.get('consolidate')
    assert.ok(store.getBlock(plan1.blockId) !== undefined, 'the cited block must exist')

    // Second session: the checkpoint sits right after the system prompt, exactly
    // where DSH leaves it after an in-place replacement, so it lands in Zone 1.
    const second = buildSession(2)
    const shifted = new Map()
    const nodes = []
    for (const seq of second.surface.nodes) {
      const event = second.eventAt(seq)
      const nextSeq = seq === 0 ? 0 : seq + 1
      shifted.set(nextSeq, { ...event, seq: nextSeq })
      nodes.push(nextSeq)
    }
    shifted.set(1, {
      seq: 1,
      type: 'user/message',
      surfaceOp: { op: 'replace', start: 1, end: 2 },
      data: { message: { role: 'user', content: [{ type: 'text', text: plan1.text }] }, source: { kind: 'ctxvm-checkpoint', form: 'notice', summary: `folded ${plan1.nodeCount} messages`, blockId: plan1.blockId } },
    })
    nodes.splice(1, 0, 1)
    second.surface = { nodes }
    second.eventAt = (at) => shifted.get(at)
    const plan2 = foldOnce(deps, second, undefined, { force: true })
    assert.ok(plan2 !== undefined, 'the consolidating fold must apply')
    assert.ok(plan2.absorbedBlockIds.includes(plan1.blockId), 'the old checkpoint must be absorbed')
    const block2 = store.getBlock(plan2.blockId)
    assert.ok(block2 !== undefined, 'the consolidating block must be persisted under the cited id')
    assert.ok(block2.text.includes(plan1.blockId), 'the block body must keep the pointer to the earlier block')
  } finally {
    registry.closeAll()
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})
