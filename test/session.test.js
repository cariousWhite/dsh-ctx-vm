import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Session } from '@deepseek-ai/dsh-session'
import { Config } from '../lib/config.js'
import { StoreRegistry } from '../lib/core/store.js'
import { Logger } from '../lib/log.js'
import { TrackerRegistry } from '../lib/state.js'
import { foldOnce } from '../lib/seams/fold-runner.js'
import { projectSession } from '../lib/core/project.js'

const log = new Logger('silent')

// A real DSH session: real SurfaceManager, real event validation, real
// deriveMessages(). Nothing here is a hand-written stub of a DSH contract.
const add = (session, type, data) => session.append(type, data, { surfaceOp: 'append' })

const system = (session, text) =>
  add(session, 'system/message', { turn: 0, step: 0, message: { id: `sys${session.seq}`, role: 'system', content: [{ type: 'text', text }], source: { kind: 'system-prompt' } } })
const user = (session, text) => add(session, 'user/message', { id: `m${session.seq}`, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })
const assistant = (session, turn, blocks) =>
  add(session, 'assistant/message', {
    turn,
    step: 1,
    message: { id: `a${session.seq}`, role: 'assistant', content: blocks, source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' } },
    stream: [],
  })
const toolResult = (session, turn, callId, text) =>
  add(session, 'tool/result', {
    turn,
    step: 1,
    message: { id: `t${session.seq}`, role: 'tool', toolCallId: callId, source: { kind: 'tool', callId }, content: [{ type: 'text', text }] },
  })

function conversation(payload) {
  const session = Session.create('sess-real')
  system(session, 'You are an agent.')
  user(session, 'q1')
  assistant(session, 1, [{ type: 'tool-call', id: 'c1', name: 'bash', arguments: '{"command":"build"}' }])
  toolResult(session, 1, 'c1', payload)
  assistant(session, 1, [{ type: 'text', text: 'done' }])
  user(session, 'q2')
  assistant(session, 2, [{ type: 'text', text: 'a2' }])
  user(session, 'q3')
  assistant(session, 3, [{ type: 'text', text: 'a3' }])
  user(session, 'the live question')
  return session
}

function harness(overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ctxvm-session-'))
  const registry = new StoreRegistry(dir)
  const config = Config({ dbDir: dir, zone: { tailTurns: 2, retainTokens: 0 }, ...overrides })
  const trackers = new TrackerRegistry()
  return {
    deps: { config, registry, trackers, log },
    registry,
    trackers,
    cleanup: () => {
      registry.closeAll()
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    },
  }
}

/** Count tool calls vs results in the derived history. */
function pairingBalanced(messages) {
  let open = 0
  for (const message of messages) {
    if (message.role === 'assistant') {
      const content = Array.isArray(message.content) ? message.content : []
      open += content.filter((block) => block?.type === 'tool-call').length
    } else if (message.role === 'tool') {
      open -= 1
      if (open < 0) return false
    }
  }
  return open === 0
}

test('a fold on a real session collapses the surface and keeps deriveMessages valid', () => {
  const h = harness({ fold: { apply: true }, cadoc: { minBatchTokens: 1_000, foldCostTokens: 0 } })
  const session = conversation('line of output\n'.repeat(400))
  try {
    h.trackers.get('sess-real').observe(0, 'assistant/message', 'x', { inputTokens: 900, cacheReadTokens: 100, outputTokens: 40 }, 128_000)

    const before = session.deriveMessages()
    assert.ok(before.length > 0)
    assert.equal(pairingBalanced(before), true, 'the fixture itself must be well formed')

    const plan = foldOnce(h.deps, session)
    assert.ok(plan !== undefined, 'a 6 KB tool result must be worth folding once the floor and the fold cost are lowered')

    const after = session.deriveMessages()
    assert.ok(after.length < before.length, 'the fold removes messages from the derived history')
    // One checkpoint replaces the range. The receipt is a log-only command pair,
    // so it never enters the model's derived history.
    assert.equal(after.length, before.length - plan.nodeCount + 1, 'exactly one checkpoint replaces the range')
    assert.equal(pairingBalanced(after), true, 'no tool call may be orphaned by the fold')

    const checkpoint = after.find((message) => message.source?.kind === 'ctxvm-checkpoint')
    assert.ok(checkpoint !== undefined, 'the checkpoint is part of the model-visible history')
    assert.equal(checkpoint.role, 'user')
    assert.match(checkpoint.content[0].text, /folded \d+ messages/)
  } finally {
    h.cleanup()
  }
})

test('the checkpoint carries its block id and the archive can expand it back', () => {
  const h = harness({ fold: { apply: true }, cadoc: { minBatchTokens: 1_000, foldCostTokens: 0 } })
  const session = conversation('line of output\n'.repeat(400))
  try {
    h.trackers.get('sess-real').observe(0, 'assistant/message', 'x', { inputTokens: 900, cacheReadTokens: 100, outputTokens: 40 }, 128_000)
    const plan = foldOnce(h.deps, session)
    assert.ok(plan !== undefined)

    const store = h.registry.get('sess-real')
    const blocks = store.listBlocks(1)
    assert.equal(blocks.length, 1)
    assert.deepEqual(store.expandBlock(blocks[0].id).seqs, plan.shadowedSeqs, 'lineage covers every folded sequence')

    // The receipt is appended behind the checkpoint, so pick by kind.
    const events = (() => {
      const value = session.snapshotEvents?.()
      if (Array.isArray(value)) return value
      return []
    })()
    const checkpoint = events.findLast((event) => event.data?.source?.kind === 'ctxvm-checkpoint')
    assert.equal(checkpoint.data.source.blockId, blocks[0].id)

    const projection = projectSession(session, { tailTurns: 2 })
    const node = projection.snapshot.nodes.find((candidate) => candidate.seq === checkpoint.seq)
    assert.equal(node?.zone, 1, 'the checkpoint is a Zone 1 ledger node after the fold')
    assert.equal(node?.blockId, blocks[0].id, 'the projection reads the block id back')
  } finally {
    h.cleanup()
  }
})

test('the whole log replays through the strict restore path after a fold', () => {
  // DSH's live `append` only runs the light validator. The strict checks
  // (`assertMessageEventShape`, envelope continuity, dense `sourceEventSeqs`)
  // only run when a log is replayed by `Session.create(id, seed)` — which is
  // exactly what a restart or a `subagent_fork` does. If our checkpoint could
  // not survive that, the session would be unreadable after a restart.
  const h = harness({ fold: { apply: true }, cadoc: { minBatchTokens: 1_000, foldCostTokens: 0 } })
  const session = conversation('line of output\n'.repeat(400))
  try {
    h.trackers.get('sess-real').observe(0, 'assistant/message', 'x', { inputTokens: 900, cacheReadTokens: 100, outputTokens: 40 }, 128_000)
    assert.ok(foldOnce(h.deps, session) !== undefined)

    const raw = JSON.parse(JSON.stringify(session.snapshotEvents()))
    const reloaded = Session.create('sess-reloaded', raw)

    assert.deepEqual(reloaded.deriveMessages(), session.deriveMessages(), 'a restart reproduces the exact same history')
    assert.equal(session.surface.contentGeneration, 1, 'one replacement landed')
    assert.equal(session.surface.replaceGeneration, 1)
    assert.equal(reloaded.surface.nodes.length, session.surface.nodes.length)
    assert.equal(pairingBalanced(reloaded.deriveMessages()), true)
  } finally {
    h.cleanup()
  }
})

test('a second idle after a fold cannot re-trigger the anti-rot ceiling', () => {
  const h = harness({ fold: { apply: true }, cadoc: { minBatchTokens: 1_000, foldCostTokens: 0 } })
  const session = conversation('line of output\n'.repeat(400))
  try {
    const tracker = h.trackers.get('sess-real')
    tracker.observe(0, 'assistant/message', 'x', { inputTokens: 900, cacheReadTokens: 100, outputTokens: 40 }, 128_000)
    assert.ok(foldOnce(h.deps, session) !== undefined)

    // The next turns only add short messages, and the real prompt stays tiny.
    user(session, 'small 1')
    assistant(session, 4, [{ type: 'text', text: 'ok 1' }])
    user(session, 'small 2')
    assistant(session, 5, [{ type: 'text', text: 'ok 2' }])
    user(session, 'small 3')
    assistant(session, 6, [{ type: 'text', text: 'ok 3' }])
    user(session, 'small 4')
    tracker.observe(100, 'assistant/message', 'x', { inputTokens: 800, cacheReadTokens: 200, outputTokens: 10 }, 128_000)

    // Push the observed-event total far past the ceiling: only the stale total
    // could force a fold here, and that is the self-lock regression.
    for (let index = 0; index < 400; index++) tracker.observe(200 + index, 'user/message', 'x'.repeat(800))

    const second = foldOnce(h.deps, session)
    const stats = h.registry.get('sess-real').stats()
    assert.equal(second, undefined, 'the stale sample total must not force a second fold')
    assert.equal(stats['folds_applied'], 1, 'exactly one fold happened in this session')
    assert.ok(
      (stats['folds_declined'] ?? 0) + (stats['folds_skipped_invalid'] ?? 0) >= 1,
      'the second attempt is rejected on economics, not forced by the ceiling',
    )
    session.deriveMessages()
  } finally {
    h.cleanup()
  }
})
