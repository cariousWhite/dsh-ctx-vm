import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Config } from '../lib/config.js'
import { StoreRegistry } from '../lib/core/store.js'
import { Logger } from '../lib/log.js'
import { TrackerRegistry } from '../lib/state.js'
import { archiveEvent, foldOnce, foldOnceAsync } from '../lib/seams/fold-runner.js'

const log = new Logger('silent')

const append = (seq, type, data) => ({ type, seq, time: 0, data, surfaceOp: 'append' })
const system = (seq, text) =>
  append(seq, 'system/message', { turn: 0, step: 0, message: { role: 'system', content: [{ type: 'text', text }], source: { kind: 'system-prompt' } } })
const user = (seq, text) => append(seq, 'user/message', { id: `m${seq}`, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })
const assistant = (seq, turn, blocks) => append(seq, 'assistant/message', { turn, step: 1, message: { role: 'assistant', content: blocks }, stream: [] })
const toolResult = (seq, turn, callId, text) =>
  append(seq, 'tool/result', { turn, step: 1, message: { role: 'tool', toolCallId: callId, source: { kind: 'tool', callId }, content: [{ type: 'text', text }] } })

/** Session stub that folds appends exactly like the real store. */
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
    append(type, data, meta) {
      const seq = all.length
      const event = { type, seq, time: 0, data, ...meta }
      all.push(event)
      return event
    },
  }
}

function harness(events, overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ctxvm-runner-'))
  const registry = new StoreRegistry(dir)
  const config = Config({ dbDir: dir, fold: { apply: true }, zone: { tailTurns: 2, retainTokens: 0 }, ...overrides })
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

function withRouting(session) {
  return {
    id: session.id,
    surface: session.surface,
    eventAt: (seq) => session.eventAt(seq),
    append: (...args) => session.append(...args),
    requestContext: () => ({ provider: 'deepseek', model: 'deepseek-chat', contextWindow: 128000 }),
  }
}

function bigScenario(big = true) {
  const payload = big ? 'line of output\n'.repeat(400) : 'ok\n'
  return [
    system(0, 'sys'),
    user(1, 'q1'),
    assistant(2, 1, [{ type: 'tool-call', id: 'c1', name: 'bash', arguments: '{"command":"build"}' }]),
    toolResult(3, 1, 'c1', payload),
    assistant(4, 1, [{ type: 'text', text: 'done' }]),
    user(5, 'q2'),
    assistant(6, 2, [{ type: 'text', text: 'a2' }]),
    user(7, 'q3'),
    assistant(8, 3, [{ type: 'text', text: 'a3' }]),
    user(9, 'the live question'),
  ]
}

test('a small batch is declined by the economy gate instead of being folded every turn', () => {
  const h = harness(bigScenario(false))
  try {
    h.trackers.get('s1').observe(0, 'assistant/message', 'x', { inputTokens: 10, cacheReadTokens: 90, outputTokens: 5 }, 128_000)
    const plan = foldOnce(h.deps, h.session)
    assert.equal(plan, undefined, 'a few short messages cannot pay for an index')
    assert.equal(h.session.all.length, bigScenario(false).length, 'nothing was appended')
    const stats = h.registry.get('s1').stats()
    assert.ok((stats['folds_declined'] ?? 0) + (stats['folds_skipped_invalid'] ?? 0) >= 1)
  } finally {
    h.cleanup()
  }
})

test('a large batch is folded, frozen as a T1 block and cited by its checkpoint', () => {
  // The production default hoards 20k-token batches (DeepSeek 50:1); this test
  // lowers the floor so a 1.6k-token result is enough to exercise the path.
  const h = harness(bigScenario(), { cadoc: { minBatchTokens: 1_000, foldCostTokens: 0 } })
  try {
    h.trackers.get('s1').observe(0, 'assistant/message', 'x', { inputTokens: 100, cacheReadTokens: 900, outputTokens: 50 }, 128_000)
    const plan = foldOnce(h.deps, h.session)
    assert.ok(plan !== undefined, 'a 8 KB tool result must be worth folding once the floor and the fold cost are lowered')

    const store = h.registry.get('s1')
    assert.equal(store.countObjects(), plan.nodeCount, 'every folded event is archived')

    const blocks = store.listBlocks(1)
    assert.equal(blocks.length, 1, 'the fold is frozen as a T1 block')
    const block = blocks[0]
    assert.equal(block.startSeq, plan.startSeq)
    assert.deepEqual(store.expandBlock(block.id).seqs, plan.shadowedSeqs)

    // The receipt is appended after the checkpoint, so the checkpoint is no
    // longer the last event; find it by what it is, not by where it sits.
    const checkpoint = h.session.all.findLast((event) => event.data?.source?.kind === 'ctxvm-checkpoint')
    assert.equal(checkpoint.type, 'user/message')
    assert.equal(checkpoint.data.source.kind, 'ctxvm-checkpoint')
    assert.equal(checkpoint.data.source.blockId, block.id, 'the checkpoint names its block')
    assert.deepEqual(checkpoint.sourceEventSeqs, plan.shadowedSeqs)
    assert.equal(checkpoint.surfaceOp.op, 'replace')
  } finally {
    h.cleanup()
  }
})

test('archiving is lossless: tool-call arguments survive even when the message has text', () => {
  const h = harness([system(0, 'sys')])
  try {
    const store = h.registry.get('s1')
    const payload = 'x'.repeat(4_000)
    const event = assistant(1, 1, [
      { type: 'text', text: 'writing the file now' },
      { type: 'tool-call', id: 'c1', name: 'write', arguments: JSON.stringify({ path: 'a.ts', content: payload }) },
      { type: 'reasoning', text: 'because the user asked' },
    ])
    const handle = archiveEvent(store, event)
    const body = store.getObjectBodyByPrefix(handle.slice(4)).body.toString('utf8')
    assert.ok(body.includes(payload), 'the 4 KB argument must be archived')
    assert.ok(body.includes('because the user asked'), 'reasoning must be archived')
    assert.ok(body.includes('writing the file now'))
  } finally {
    h.cleanup()
  }
})

test('an existing object card is reused instead of being nested again', () => {
  const h = harness([system(0, 'sys')])
  try {
    const store = h.registry.get('s1')
    const original = store.putObject({ kind: 'tool:bash', media: 'text/plain', body: Buffer.from('real output'), text: 'real output' })
    const card = `[ctx-vm] archived bash — 11 bytes / 1 lines, handle obj:${original.hash.slice(0, 16)}\nhead:\n  1 | real output`
    const handle = archiveEvent(store, toolResult(1, 1, 'c1', card))
    assert.equal(handle, `obj:${original.hash.slice(0, 16)}`, 'the card handle is reused')
    assert.equal(store.countObjects(), 1, 'no nested object was created')
  } finally {
    h.cleanup()
  }
})

/**
 * A fold whose prose carries a procedure stated in the *middle* of a long
 * message. This is the shape that broke: the deterministic directory keeps only
 * the first 80 and last 120 characters, so a summary fed that directory cannot
 * know how the project is released.
 */
function proseScenario() {
  const filler = 'the build is deterministic and the digests are stable\n'.repeat(30)
  const procedure = [
    'Release is automated.',
    filler,
    'A v* tag publishes through .github/workflows/publish.yml with OIDC.',
    'Never run npm publish locally: the account has 2FA and it fails with EOTP.',
    filler,
    'That is the whole procedure.',
  ].join('\n')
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

test('a fold carrying prose asks the model for a summary, and the model reads the real text', async () => {
  const h = harness(proseScenario(), { fold: { apply: true, maxIndexTokens: 10, minMessages: 2 }, cadoc: { minBatchTokens: 100, residualTurns: 5_000 } })
  let seen = ''
  const llm = {
    async *stream(options) {
      seen = options.messages[0].content[0].text
      yield { type: 'text-delta', text: '## Procedures & Commands\n- `v*` tag → .github/workflows/publish.yml\n- never `npm publish` locally (2FA)' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  try {
    const session = h.session
    session.requestContext = () => ({ provider: 'deepseek', model: 'deepseek-chat', contextWindow: 128000 })
    const plan = await foldOnceAsync({ ...h.deps, llm }, session)
    assert.ok(plan !== undefined, `stats=${JSON.stringify(h.registry.get('s1').stats())}`)
    assert.equal(plan.summarised, true)
    assert.match(plan.text, /## Procedures & Commands/)
    // The regression in one line: the procedure must reach the model, and it
    // sits ~1.5k characters into the message, far past any positional excerpt.
    assert.match(seen, /publish\.yml/, 'the transcript handed to the model carries the workflow file')
    assert.match(seen, /EOTP/, 'the prohibition reaches the model too')
    const stats = h.registry.get('s1').stats()
    assert.equal(stats['folds_summarised'], 1)
    assert.equal(stats['folds_summary_too_expensive'] ?? 0, 0, 'cost never vetoes a summary now')
  } finally {
    h.cleanup()
  }
})

test('a failed summary falls back to the directory and says so in the checkpoint', async () => {
  const h = harness(proseScenario(), { fold: { apply: true, maxIndexTokens: 10, minMessages: 2 }, cadoc: { minBatchTokens: 100, residualTurns: 5_000 } })
  const llm = {
    async *stream() {
      yield { type: 'finish', reason: { kind: 'error' } }
    },
  }
  try {
    const session = h.session
    session.requestContext = () => ({ provider: 'deepseek', model: 'deepseek-chat', contextWindow: 128000 })
    const plan = await foldOnceAsync({ ...h.deps, llm }, session)
    assert.ok(plan !== undefined, `stats=${JSON.stringify(h.registry.get('s1').stats())}`)
    assert.equal(plan.summarised, false)
    assert.match(plan.text, /- t\d+:/)
    // A truncated view must announce itself, or the next turn concludes that no
    // procedure was ever established.
    assert.match(plan.text, /summary: unavailable \(error\)/)
    assert.match(plan.text, /ctx_recall\(\{ id: "blk_[0-9a-f]{16}" \}\)/)
    assert.equal(h.registry.get('s1').stats()['folds_summary_fallback'], 1)
  } finally {
    h.cleanup()
  }
})

test('a fold of tool output alone never pays for a summary', async () => {
  // The directory plus the object cards already cover this losslessly.
  const h = harness(bigScenario(true), { fold: { apply: true, maxIndexTokens: 10, minMessages: 2 }, cadoc: { minBatchTokens: 100, residualTurns: 5_000 } })
  let called = false
  const llm = {
    async *stream() {
      called = true
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  try {
    const session = h.session
    session.requestContext = () => ({ provider: 'deepseek', model: 'deepseek-chat', contextWindow: 128000 })
    const plan = await foldOnceAsync({ ...h.deps, llm }, session)
    assert.ok(plan !== undefined, `stats=${JSON.stringify(h.registry.get('s1').stats())}`)
    assert.equal(called, false, 'no request is made for a fold with under 2 KB of prose')
    assert.equal(h.registry.get('s1').stats()['folds_summary_skipped_small'], 1)
  } finally {
    h.cleanup()
  }
})

test('a long observed history alone never trips the anti-rot ceiling', () => {
  // Regression: `sampleTokens` counts every event ever seen and never shrinks.
  // Adding it to the last prompt length used to cross the ceiling at half the
  // real size and force a fold on every idle — the exact self-lock that destroys
  // the prompt cache. Here the range is worth ~500 tokens, far below the 20k
  // batch floor, so only the stale ceiling could have forced it.
  const payload = 'x'.repeat(2_000)
  const scenarios = bigScenario(true)
  scenarios[3] = toolResult(3, 1, 'c1', payload)
  const h = harness(scenarios)
  try {
    const tracker = h.trackers.get('s1')
    for (let index = 0; index < 400; index++) tracker.observe(1_000 + index, 'user/message', 'x'.repeat(800))
    tracker.observe(2_000, 'assistant/message', 'x', { inputTokens: 800, cacheReadTokens: 200, outputTokens: 10 }, 128_000)

    const plan = foldOnce(h.deps, h.session)
    const stats = h.registry.get('s1').stats()
    assert.equal(plan, undefined, 'the stale sample total must not force a fold')
    assert.equal(stats['folds_applied'] ?? 0, 0)
    assert.ok((stats['folds_declined'] ?? 0) >= 1, 'it is declined on economics, not pushed by the ceiling')
  } finally {
    h.cleanup()
  }
})

test('a message that merely mentions an object handle is archived in full', () => {
  const h = harness([system(0, 'sys')])
  try {
    const store = h.registry.get('s1')
    const original = store.putObject({ kind: 'tool:bash', media: 'text/plain', body: Buffer.from('payload'), text: 'payload' })
    const handle = `obj:${original.hash.slice(0, 16)}`

    const archived = archiveEvent(store, user(1, `what is inside ${handle} exactly?`))
    assert.notEqual(archived, handle, 'a mention is not the object itself')
    const body = store.getObjectBodyByPrefix(archived.slice(4)).body.toString('utf8')
    assert.ok(body.includes(handle), 'the whole message, including the mention, is preserved')
  } finally {
    h.cleanup()
  }
})

test('an orphaned tool call in the tail does not disable folding', () => {
  // The orphan sits in the protected tail; Zone 2 is still foldable and must not
  // be blocked by it (this exact case disabled folding on a real 550k session).
  const h = harness(
    [
      system(0, 'sys'),
      user(1, 'q1'),
      assistant(2, 1, [{ type: 'tool-call', id: 'c1', name: 'read', arguments: '{}' }]),
      user(3, 'q2'),
      assistant(4, 2, [{ type: 'text', text: 'a2' }]),
      user(5, 'q3'),
      assistant(6, 3, [{ type: 'text', text: 'a3' }]),
      user(7, 'live'),
    ],
    { fold: { apply: true, minMessages: 2 } },
  )
  try {
    // The tool result never arrived, so the surface reports an open call.
    foldOnce(h.deps, h.session)
    const stats = h.registry.get('s1').stats()
    assert.equal(stats['folds_skipped_open_call'] ?? 0, 0, 'the global veto is gone; only the atomic-group check remains')
  } finally {
    h.cleanup()
  }
})
