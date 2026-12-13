import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Config } from '../lib/config.js'
import { StoreRegistry } from '../lib/core/store.js'
import { Logger } from '../lib/log.js'
import { TrackerRegistry } from '../lib/state.js'
import { consumePendingFold, foldOnceAsync, runFoldTool, startSpeculativeFold } from '../lib/seams/fold-runner.js'
import { getPending, hasPending, resetPending, takeSummaryRetry, requestSummaryRetry, setRetryTarget } from '../lib/core/pending.js'

const log = new Logger('silent')

const append = (seq, type, data) => ({ type, seq, time: 0, data, surfaceOp: 'append' })
const system = (seq, text) =>
  append(seq, 'system/message', { turn: 0, step: 0, message: { role: 'system', content: [{ type: 'text', text }], source: { kind: 'system-prompt' } } })
const user = (seq, text) => append(seq, 'user/message', { id: `m${seq}`, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })
const assistant = (seq, turn, blocks) => append(seq, 'assistant/message', { turn, step: 1, message: { role: 'assistant', content: blocks }, stream: [] })

function fakeSession(events) {
  const all = [...events]
  return {
    all,
    id: 's1',
    surface: {
      get nodes() {
        return all.map((event) => event.seq)
      },
      get contentGeneration() {
        return all.filter((event) => typeof event.surfaceOp === 'object').length
      },
    },
    eventAt: (seq) => all.find((event) => event.seq === seq),
    requestHeader: () => ({ tools: [{ name: 'read' }] }),
    requestContext: () => ({ provider: 'deepseek', model: 'deepseek-chat', contextWindow: 128000 }),
    append(type, data, meta) {
      const seq = all.length
      const event = { type, seq, time: 0, data, ...meta }
      all.push(event)
      return event
    },
  }
}

function harness(events, overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ctxvm-spec-'))
  const registry = new StoreRegistry(dir)
  const config = Config({ dbDir: dir, fold: { apply: true, maxIndexTokens: 10, minMessages: 2 }, zone: { tailTurns: 2, retainTokens: 0 }, cadoc: { minBatchTokens: 100, residualTurns: 5_000 }, ...overrides })
  const trackers = new TrackerRegistry()
  const deps = { config, registry, trackers, log }
  return {
    deps,
    registry,
    trackers,
    session: fakeSession(events),
    cleanup: () => {
      registry.closeAll()
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    },
  }
}

/** Four turns of prose, so Zone 2 holds the first two and the tail protects the rest. */
function proseScenario() {
  const filler = 'the digests are stable and the build is deterministic\n'.repeat(30)
  const procedure = ['Release is automated.', filler, 'A v* tag publishes through .github/workflows/publish.yml.', filler, 'Done.'].join('\n')
  return [
    system(0, 'sys'),
    user(1, 'how do we release this?'),
    assistant(2, 1, [{ type: 'text', text: procedure }]),
    user(3, 'ok'),
    assistant(4, 2, [{ type: 'text', text: 'noted' }]),
    user(5, 'carry on'),
    assistant(6, 3, [{ type: 'text', text: 'sure' }]),
    user(7, 'next'),
    assistant(8, 4, [{ type: 'text', text: 'done' }]),
    user(9, 'the live question'),
  ]
}

function summarisingLlm(seen = { calls: 0 }) {
  return {
    seen,
    async *stream() {
      seen.calls += 1
      yield { type: 'text-delta', text: '## Procedures & Commands\n- `v*` tag → .github/workflows/publish.yml' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
}

test('a briefing is prepared mid-turn and lands at the turn boundary with no second call', async () => {
  resetPending()
  const llm = summarisingLlm()
  const h = harness(proseScenario())
  try {
    await startSpeculativeFold({ ...h.deps, llm }, h.session)
    assert.equal(llm.seen.calls, 1, 'the model is asked exactly once, during the turn')
    assert.equal(hasPending('s1'), true, 'the answer waits as a pending plan')
    assert.equal(h.session.all.length, proseScenario().length, 'nothing was written to the surface yet')
    assert.equal(getPending('s1')?.state, 'ready')

    // The turn keeps going: more messages land after the pinned range.
    h.session.append('user/message', { id: 'm9', role: 'user', content: [{ type: 'text', text: 'more work' }], source: { kind: 'user' } })
    h.session.append('assistant/message', { turn: 5, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] }, stream: [] })

    const plan = await consumePendingFold(h.deps, h.session, undefined)
    assert.ok(plan !== undefined, `stats=${JSON.stringify(h.registry.get('s1').stats())}`)
    assert.equal(plan.summarised, true)
    assert.equal(llm.seen.calls, 1, 'committing costs no model call')
    const stats = h.registry.get('s1').stats()
    assert.equal(stats['fold_speculation_committed'], 1)
    assert.equal(stats['fold_speculation_started'], 1)
    assert.ok((stats['fold_sidecar_tokens_est'] ?? 0) > 0, 'the spend is booked when the answer arrives')
    assert.equal(hasPending('s1'), false)
  } finally {
    resetPending()
    h.cleanup()
  }
})

test('no briefing is started when the gate would decline the fold', async () => {
  resetPending()
  const llm = summarisingLlm()
  // A huge residual expectation with a tiny batch: the fold itself is not worth it.
  const h = harness(proseScenario(), { cadoc: { minBatchTokens: 10_000_000, residualTurns: 1 } })
  try {
    await startSpeculativeFold({ ...h.deps, llm }, h.session)
    assert.equal(llm.seen.calls, 0, 'the gate is consulted before any money is spent')
    assert.equal(hasPending('s1'), false)
  } finally {
    resetPending()
    h.cleanup()
  }
})

test('a failed briefing falls back to a directory checkpoint and offers a retry', async () => {
  resetPending()
  const llm = {
    async *stream() {
      yield { type: 'finish', reason: { kind: 'timeout' } }
    },
  }
  const h = harness(proseScenario())
  try {
    await startSpeculativeFold({ ...h.deps, llm }, h.session)
    assert.equal(getPending('s1')?.state, 'failed')

    const consumed = await consumePendingFold(h.deps, h.session, undefined)
    assert.equal(consumed, undefined, 'a failed briefing is not committed by the pending path')

    const plan = await foldOnceAsync({ ...h.deps, llm }, h.session)
    assert.ok(plan !== undefined)
    assert.equal(plan.summarised, false)
    assert.match(plan.text, /summary: unavailable \(timeout\)/)
    assert.match(plan.summaryLabel, /摘要失败/)
    assert.match(plan.summaryLabel, /timeout/)
    // The notice is the only thing a user sees, so it must say what happened:
    // which fold this was and what it did to the prompt.
    const checkpoint = h.session.all.findLast((event) => event.data?.source?.kind === 'ctxvm-checkpoint')
    assert.match(checkpoint.data.source.summary, /折页 #1/)
    assert.match(checkpoint.data.source.summary, /条消息/)
    assert.match(checkpoint.data.source.summary, /-\d+%/)
  } finally {
    resetPending()
    h.cleanup()
  }
})

test('a briefing cut off by the output cap is kept, not thrown away', async () => {
  resetPending()
  const llm = {
    async *stream() {
      yield { type: 'text-delta', text: '## Procedures\n- `v*` tag publishes through .github/workflows/publish.yml, and the resumed text keeps every command it managed to write before the cap hit it' }
      yield { type: 'finish', reason: { kind: 'max-tokens' } }
    },
  }
  const h = harness(proseScenario())
  try {
    await startSpeculativeFold({ ...h.deps, llm }, h.session)
    const entry = getPending('s1')
    assert.equal(entry?.state, 'ready', 'a truncated answer is still an answer')
    assert.equal(entry?.truncated, true)
    const plan = await consumePendingFold(h.deps, h.session, undefined)
    assert.equal(plan?.summarised, true)
    assert.match(String(plan?.summaryLabel), /截断/)
  } finally {
    resetPending()
    h.cleanup()
  }
})

test('the retry queue only accepts sessions that have something to fix', () => {
  resetPending()
  assert.equal(requestSummaryRetry('s1'), false, 'nothing to retry without a target')
  setRetryTarget('s1', { blockId: 'blk_0000000000000000', draft: { entries: [] } })
  assert.equal(requestSummaryRetry('s1'), true)
  assert.equal(takeSummaryRetry('s1'), true)
  assert.equal(takeSummaryRetry('s1'), false, 'the queue drains once')
  resetPending()
})

test('ctx_fold dry-run reports the plan without touching anything', async () => {
  resetPending()
  const h = harness(proseScenario())
  try {
    const before = h.session.all.length
    const outcome = await runFoldTool({ ...h.deps, llm: summarisingLlm() }, h.session, { dryRun: true })
    assert.equal(outcome.queued, false)
    assert.match(outcome.text, /区间 seq \d+\.\.\d+/)
    assert.match(outcome.text, /dry-run/)
    assert.equal(h.session.all.length, before, 'no surface write')
    assert.equal(hasPending('s1'), false, 'nothing queued')
    assert.equal(h.registry.get('s1').stats()['folds_applied'] ?? 0, 0)
  } finally {
    resetPending()
    h.cleanup()
  }
})

test('ctx_fold queues a real fold and the turn end commits it', async () => {
  resetPending()
  const llm = summarisingLlm()
  const h = harness(proseScenario())
  try {
    const outcome = await runFoldTool({ ...h.deps, llm }, h.session, {})
    assert.equal(outcome.queued, true)
    assert.match(outcome.text, /已排队/)
    assert.equal(getPending('s1')?.state, 'ready')
    // Nothing is written until the turn ends: the tool must not fold mid-turn.
    assert.equal(h.registry.get('s1').stats()['folds_applied'] ?? 0, 0)

    const plan = await consumePendingFold(h.deps, h.session, undefined)
    assert.ok(plan !== undefined)
    assert.equal(h.registry.get('s1').stats()['folds_applied'], 1)
    const committed = h.session.all.findLast((event) => event.data?.source?.kind === 'ctxvm-checkpoint')
    assert.match(committed.data.source.summary, /折页 #1/)
    // The receipt is the `/backup` shape: a `command/run` + `command/done` pair
    // the client pairs by commandId into one visible line. Both are log-only, so
    // they must never carry a surfaceOp — that marker is what made an earlier
    // attempt either invisible or an "上下文注入" panel.
    const done = h.session.all.at(-1)
    const run = h.session.all.at(-2)
    assert.equal(done.type, 'command/done')
    assert.equal(run.type, 'command/run')
    assert.equal(run.data.commandId, done.data.commandId)
    assert.equal(run.data.name, 'ctx-fold')
    assert.equal(done.surfaceOp, undefined)
    // One narrow row: fold index, message count, prompt change, and how the
    // briefing went — in that order, with no prose and no block handle.
    assert.match(done.data.text, /^折页 #1 · \d+ 条 · \S+→\S+ \(-\d+%\) · AI 摘要$/)
    assert.doesNotMatch(done.data.text, /blk_/)
    // The checkpoint keeps the full description for the dock and for status.
    assert.match(committed.data.source.summary, /折页 #1: \d+ 条消息, 上下文/)
  } finally {
    resetPending()
    h.cleanup()
  }
})

test('force skips the economic gate that would otherwise reject the fold', async () => {
  resetPending()
  // A gate that never fires: the batch floor is unreachable.
  const h = harness(proseScenario(), { cadoc: { minBatchTokens: 10_000_000, residualTurns: 1 } })
  try {
    const refused = await runFoldTool({ ...h.deps, llm: summarisingLlm() }, h.session, { dryRun: true })
    assert.equal(refused.queued, false)
    assert.match(refused.text, /折页不可执行/)
    assert.match(refused.text, /force=true/)

    const forced = await runFoldTool({ ...h.deps, llm: summarisingLlm() }, h.session, { force: true })
    assert.equal(forced.queued, true)
    assert.equal(getPending('s1')?.state, 'ready')
  } finally {
    resetPending()
    h.cleanup()
  }
})

test('a forced fold survives the last-chance check that would drop an automatic one', async () => {
  resetPending()
  // Same unreachable gate: the pending has to carry "a human asked for this"
  // through to the commit, or the tool looks broken for no stated reason.
  const h = harness(proseScenario(), { cadoc: { minBatchTokens: 10_000_000, residualTurns: 1 } })
  try {
    const queued = await runFoldTool({ ...h.deps, llm: summarisingLlm() }, h.session, { force: true })
    assert.equal(queued.queued, true)
    assert.equal(getPending('s1')?.forced, true)
    const plan = await consumePendingFold(h.deps, h.session, undefined)
    assert.ok(plan !== undefined, 'the forced fold commits')
    assert.equal(h.registry.get('s1').stats()['folds_applied'], 1)
    assert.equal(h.registry.get('s1').stats()['fold_speculation_discarded'] ?? 0, 0)
  } finally {
    resetPending()
    h.cleanup()
  }
})
