import test from 'node:test'
import assert from 'node:assert/strict'
import { foldSurface } from '@deepseek-ai/dsh-session'
import { projectSession } from '../lib/core/project.js'
import { captureBaseline, commitFold, materializeFold, planDeterministicFold, planFoldDraft, renderFoldIndex } from '../lib/core/fold.js'

const append = (seq, type, data) => ({ type, seq, time: 0, data, surfaceOp: 'append' })
const system = (seq, text) =>
  append(seq, 'system/message', { turn: 0, step: 0, message: { role: 'system', content: [{ type: 'text', text }], source: { kind: 'system-prompt' } } })
const user = (seq, text) => append(seq, 'user/message', { id: `m${seq}`, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })
const assistant = (seq, turn, blocks) => append(seq, 'assistant/message', { turn, step: 1, message: { role: 'assistant', content: blocks }, stream: [] })
const toolResult = (seq, turn, callId, text) =>
  append(seq, 'tool/result', { turn, step: 1, message: { role: 'tool', toolCallId: callId, source: { kind: 'tool', callId }, content: [{ type: 'text', text }] } })

function surfaceOf(events) {
  const folded = foldSurface(events)
  const bySeq = new Map(events.map((event) => [event.seq, event]))
  return {
    surface: { nodes: folded.nodes, contentGeneration: folded.replacements.length },
    eventAt: (seq) => bySeq.get(seq),
    requestHeader: () => ({ tools: [{ name: 'read' }] }),
  }
}

/** A minimal session that records appends and folds them like the real store. */
function fakeSession(events) {
  const all = [...events]
  const appended = []
  return {
    appended,
    all,
    surface: {
      get nodes() {
        return foldSurface(all).nodes
      },
      get contentGeneration() {
        return foldSurface(all).replacements.length
      },
    },
    append(type, data, meta) {
      const seq = all.length
      const event = { type, seq, time: 0, data, ...meta }
      all.push(event)
      appended.push(event)
      return event
    },
  }
}

function scenario() {
  const big = 'x'.repeat(4_000)
  return [
    system(0, 'You are an agent.'),
    user(1, 'q1'),
    assistant(2, 1, [{ type: 'tool-call', id: 'c1', name: 'read', arguments: '{"path":"a.ts"}' }]),
    toolResult(3, 1, 'c1', big),
    assistant(4, 1, [{ type: 'text', text: 'done with q1' }]),
    user(5, 'q2'),
    assistant(6, 2, [{ type: 'text', text: 'answer 2' }]),
    user(7, 'q3'),
  ]
}

const archive = (event, text) => `obj:${Buffer.from(text ?? JSON.stringify(event.data ?? '')).toString('hex').slice(0, 16)}`

test('the plan covers a contiguous Zone 2 prefix and carries an index line per event', () => {
  const events = scenario()
  const projection = projectSession(surfaceOf(events), { tailTurns: 1 })
  const plan = planDeterministicFold(surfaceOf(events), projection, { maxTokens: 400, minNodes: 2, archive })

  assert.ok(plan !== undefined)
  assert.deepEqual(plan.shadowedSeqs, [1, 2, 3, 4], 'the fold stops at the protected tail')
  assert.equal(plan.startSeq, 1)
  assert.equal(plan.endSeq, 4)
  assert.equal(plan.nodeCount, 4)
  assert.match(plan.text, /folded 4 messages/)
  assert.match(plan.text, /obj:[0-9a-f]{16}/)
  assert.match(plan.text, /ctx_recall/)
  // A 4 KB result must not survive in the index.
  assert.ok(plan.tokens < 200)
})

test('the rendered index is deterministic', () => {
  const entries = [
    { seq: 1, label: 'user: "hello"', handle: 'obj:aaaaaaaaaaaaaaaa', bytes: 5 },
    { seq: 2, label: 'assistant: "hi"', handle: 'obj:bbbbbbbbbbbbbbbb', bytes: 2 },
  ]
  assert.equal(renderFoldIndex(entries, 1, 2), renderFoldIndex(entries, 1, 2))
  assert.ok(renderFoldIndex(entries, 1, 2).startsWith('[ctx-vm] folded 2 messages'))
})

test('committing produces one replacement that the real fold collapses in place', () => {
  const events = scenario()
  const projection = projectSession(surfaceOf(events), { tailTurns: 1 })
  const plan = planDeterministicFold(surfaceOf(events), projection, { maxTokens: 400, minNodes: 2, archive })
  const session = fakeSession(events)
  const baseline = captureBaseline(session)

  const result = commitFold(session, plan, baseline)
  assert.equal(result.applied, true)
  assert.equal(session.appended.length, 1)

  const folded = foldSurface(session.all)
  assert.deepEqual(folded.nodes, [0, 8, 5, 6, 7], 'the four folded nodes collapse into the checkpoint at their position')
  assert.deepEqual(folded.replacements[0].shadowedSeqs, [1, 2, 3, 4])

  const after = projectSession(
    { surface: { nodes: folded.nodes, contentGeneration: folded.replacements.length }, eventAt: (seq) => session.all[seq], requestHeader: () => ({ tools: [{ name: 'read' }] }) },
    { tailTurns: 1 },
  )
  assert.equal(after.snapshot.nodes.find((node) => node.seq === 8)?.zone, 1, 'the checkpoint becomes a ledger node')
  assert.deepEqual(after.snapshot.nodes.find((node) => node.seq === 8)?.coveredRange, { startSeq: 1, endSeq: 4 })
})

test('a commit tolerates an appended tail but refuses a rewritten range', () => {
  const events = scenario()
  const projection = projectSession(surfaceOf(events), { tailTurns: 1 })
  const plan = planDeterministicFold(surfaceOf(events), projection, { maxTokens: 400, minNodes: 2, archive })

  const aborted = fakeSession(events)
  assert.deepEqual(commitFold(aborted, plan, captureBaseline(aborted), { aborted: true }), { applied: false, reason: 'aborted' })

  // A speculative fold is planned mid-turn and committed at the turn boundary,
  // so the surface is always longer by then. That must not refuse the commit.
  const grown = fakeSession(events)
  const baseline = captureBaseline(grown)
  grown.all.push(user(grown.all.length, 'a new question landed first'))
  assert.deepEqual(commitFold(grown, plan, baseline), { applied: true })

  // Rewriting a message *inside* the range is a different matter: the slice the
  // plan was priced against no longer exists.
  const replaced = fakeSession(events)
  const replacedBaseline = captureBaseline(replaced)
  const inside = plan.shadowedSeqs[0]
  replaced.all.push({
    type: 'user/message',
    seq: replaced.all.length,
    time: 0,
    data: { id: 'x', role: 'user', content: [{ type: 'text', text: 'other fold' }], source: { kind: 'ctxvm-checkpoint' } },
    surfaceOp: { op: 'replace', startSeq: inside, endSeq: inside },
    sourceEventSeqs: [inside],
  })
  const refused = commitFold(replaced, plan, replacedBaseline)
  assert.equal(refused.applied, false)
  assert.match(String(refused.reason), /range|generation/)
})

test('the citation is dense: a replacement missing one shadowed node is rejected by DSH', () => {
  const events = scenario()
  const projection = projectSession(surfaceOf(events), { tailTurns: 1 })
  const plan = planDeterministicFold(surfaceOf(events), projection, { maxTokens: 400, minNodes: 2, archive })
  const sparse = [...events]
  sparse.push({
    type: 'user/message',
    seq: sparse.length,
    time: 0,
    data: { id: 'x', role: 'user', content: [{ type: 'text', text: 'summary' }], source: { kind: 'ctxvm-checkpoint' } },
    surfaceOp: { op: 'replace', startSeq: plan.startSeq, endSeq: plan.endSeq },
    sourceEventSeqs: plan.shadowedSeqs.slice(0, -1),
  })
  assert.throws(() => foldSurface(sparse), /sourceEventSeqs must include every shadowed surface node/)
})

test('the fold consumes the whole Zone 2 run instead of a token-budgeted prefix', () => {
  // The 578k regression: truncating the *range* left ~500k behind the fold point
  // and every fold cost a full-price re-read. The range must reach the tail edge.
  const events = scenario()
  const projection = projectSession(surfaceOf(events), { tailTurns: 1 })
  const zone2 = projection.snapshot.nodes.filter((node) => node.zone === 2).map((node) => node.seq)
  const draft = planFoldDraft(surfaceOf(events), projection, { maxIndexTokens: 10, minNodes: 2 })

  assert.ok(draft !== undefined)
  assert.deepEqual(draft.shadowedSeqs, zone2, 'every Zone 2 node is folded in one shot')
  assert.equal(draft.mode, 'aggregate', 'a tiny index budget switches the renderer, not the range')
  assert.ok(draft.estimatedTokens < 120, 'the aggregate stays small')
})

test('heavy mode keeps the checkpoint small and points at the block', () => {
  const events = scenario()
  const projection = projectSession(surfaceOf(events), { tailTurns: 1 })
  const draft = planFoldDraft(surfaceOf(events), projection, { maxIndexTokens: 10, minNodes: 2 })
  const plan = materializeFold(surfaceOf(events), draft, archive)

  assert.ok(plan !== undefined)
  assert.match(plan.text, /full per-message index: ctx_recall\(\{ id: "blk_[0-9a-f]{16}" \}\)/)
  assert.match(plan.text, /- t\d+:/)
  assert.ok(plan.tokens < 200, 'the checkpoint body stays small')
  assert.ok(plan.fullIndex.length > plan.text.length, 'the detail lives in the block body')
  assert.match(plan.fullIndex, /1\. seq \d+ /, 'the block body is the per-message index')
  assert.equal(plan.blockId.startsWith('blk_'), true)
})

test('a fat ledger collapses into pointer lines on the next fold', () => {
  // A ledger checkpoint is a replacement event, so the surface is built directly
  // instead of replaying a replace over seqs that were never appended.
  const checkpoint = {
    seq: 1,
    type: 'user/message',
    data: {
      message: {
        role: 'user',
        content: [{ type: 'text', text: '[ctx-vm] folded 12 messages (seq 1..12) into this checkpoint' }],
        source: { kind: 'ctxvm-checkpoint', form: 'notice', blockId: 'blk_aaaaaaaaaaaaaaaa' },
      },
    },
    surfaceOp: { op: 'replace', startSeq: 1, endSeq: 12 },
    sourceEventSeqs: [1, 2, 3],
  }
  const events = [
    system(0, 'sys'),
    checkpoint,
    user(2, 'q1'),
    assistant(3, 1, [{ type: 'tool-call', id: 'c1', name: 'read', arguments: '{"path":"a.ts"}' }]),
    toolResult(4, 1, 'c1', 'out'),
    user(5, 'q2'),
    assistant(6, 2, [{ type: 'text', text: 'a2' }]),
    user(7, 'q3'),
    assistant(8, 3, [{ type: 'text', text: 'a3' }]),
    user(9, 'live'),
  ]
  const bySeq = new Map(events.map((event) => [event.seq, event]))
  const source = { surface: { nodes: events.map((event) => event.seq) }, eventAt: (seq) => bySeq.get(seq) }
  const projection = projectSession(source, { tailTurns: 1 })
  const draft = planFoldDraft(source, projection, { maxIndexTokens: 1200, minNodes: 2, consolidateTokens: 0 })

  assert.ok(draft !== undefined)
  assert.equal(draft.absorbedLines.length, 1)
  assert.match(draft.absorbedLines[0], /^- earlier fold \(seq 1,/)
  assert.match(draft.absorbedLines[0], /ctx_recall\(\{ id: "/)
  assert.ok(draft.shadowedSeqs.includes(1), 'the checkpoint is inside the replaced range')

  const plan = materializeFold(source, draft, archive)
  assert.ok(plan !== undefined)
  assert.match(plan.text, /- earlier fold \(seq 1,/)
  assert.match(plan.text, /ctx_recall\(\{ id: "/)
})

test('a plan that is too small is never produced', () => {
  const events = scenario()
  const projection = projectSession(surfaceOf(events), { tailTurns: 1 })
  const plan = planDeterministicFold(surfaceOf(events), projection, { maxTokens: 400, minNodes: 99, archive })
  assert.equal(plan, undefined)
})

test('a failed archive refuses the whole plan', () => {
  const events = scenario()
  const projection = projectSession(surfaceOf(events), { tailTurns: 1 })
  const plan = planDeterministicFold(surfaceOf(events), projection, { maxTokens: 400, minNodes: 2, archive: () => '' })
  assert.equal(plan, undefined, 'an unarchived fold would be lossy')
})
