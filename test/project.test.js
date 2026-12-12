import test from 'node:test'
import assert from 'node:assert/strict'
import { foldSurface } from '@deepseek-ai/dsh-session'
import { projectSession, estimateEventTokens, assignGroups, effectiveTurns } from '../lib/core/project.js'

// Real DSH surface shapes. A `user/message` payload is a bare UserMessage
// (`{ id, role, content, source }`) and carries NO `turn` field
// (dsh-session/src/types.ts:315), unlike assistant/tool/developer messages.
const append = (seq, type, data) => ({ type, seq, time: 0, data, surfaceOp: 'append' })
const replace = (seq, type, data, sourceEventSeqs) => ({
  type,
  seq,
  time: 0,
  data,
  surfaceOp: { op: 'replace', startSeq: sourceEventSeqs[0], endSeq: sourceEventSeqs.at(-1) },
  sourceEventSeqs,
})

const system = (seq, text) =>
  append(seq, 'system/message', { turn: 0, step: 0, message: { role: 'system', content: [{ type: 'text', text }], source: { kind: 'system-prompt' } } })
const user = (seq, text) => append(seq, 'user/message', { id: `m${seq}`, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })
const assistant = (seq, turn, blocks) => append(seq, 'assistant/message', { turn, step: 1, message: { role: 'assistant', content: blocks }, stream: [] })
const toolResult = (seq, turn, callId, text) =>
  append(seq, 'tool/result', { turn, step: 1, message: { role: 'tool', toolCallId: callId, source: { kind: 'tool', callId }, content: [{ type: 'text', text }] } })
const developer = (seq, turn, text) => append(seq, 'developer/message', { turn, step: 1, message: { role: 'developer', content: [{ type: 'text', text }], source: { kind: 'developer' } } })

/** Build the authoritative node list with the real fold algorithm. */
function surfaceOf(events, header = { tools: [{ name: 'read' }] }) {
  const folded = foldSurface(events)
  const bySeq = new Map(events.map((event) => [event.seq, event]))
  return {
    surface: { nodes: folded.nodes, replaceGeneration: folded.replacements.length, contentGeneration: folded.replacements.length },
    eventAt: (seq) => bySeq.get(seq),
    requestHeader: () => header,
  }
}

test('a real surface projects into zones with node 0 as the frozen base', () => {
  const events = [
    system(0, 'You are an agent.'),
    user(1, 'q1'),
    assistant(2, 1, [{ type: 'text', text: 'a1' }]),
    user(3, 'q2'),
    assistant(4, 2, [{ type: 'text', text: 'a2' }]),
    user(5, 'q3'),
  ]
  const projection = projectSession(surfaceOf(events), { tailTurns: 1 })
  const zones = projection.snapshot.nodes.map((node) => node.zone)

  assert.equal(zones[0], 0)
  // Turn 1 is outside the protected tail; turn 2 and the live question are in it.
  assert.deepEqual(zones, [0, 2, 2, 3, 3, 3], 'the live user question must never be foldable')
  assert.equal(projection.zone0Text, 'You are an agent.')
  assert.equal(projection.tailStartSeq, 3)
  assert.equal(projection.tailNodes, 3)
})

test('a user message with no turn after it still lands in the protected tail', () => {
  const events = [system(0, 'sys'), assistant(1, 1, [{ type: 'text', text: 'a1' }]), user(2, 'the live question')]
  const projection = projectSession(surfaceOf(events), { tailTurns: 1 })
  assert.equal(projection.snapshot.nodes[2].zone, 3)
  assert.equal(effectiveTurns(events)[2], 2, 'a live question is newer than the newest known turn')
})

test('an assistant tool call and its results share one group, including interleaved nodes', () => {
  const events = [
    system(0, 'sys'),
    user(1, 'go'),
    assistant(2, 1, [
      { type: 'tool-call', id: 'c1', name: 'read', arguments: '{}' },
      { type: 'tool-call', id: 'c2', name: 'grep', arguments: '{}' },
    ]),
    toolResult(3, 1, 'c1', 'first'),
    developer(4, 1, 'tool list changed'),
    toolResult(5, 1, 'c2', 'second'),
    user(6, 'thanks'),
  ]
  const projection = projectSession(surfaceOf(events), { tailTurns: 1 })
  const nodes = projection.snapshot.nodes
  const assistantGroup = nodes[2].atomicGroupId

  assert.equal(nodes[3].atomicGroupId, assistantGroup)
  assert.equal(nodes[4].atomicGroupId, assistantGroup, 'an interleaved developer message joins the open group')
  assert.equal(nodes[5].atomicGroupId, assistantGroup)
  assert.equal(projection.snapshot.hasOpenToolCall, false)

  // Every group is one contiguous range: ids never reappear after changing.
  const ids = nodes.map((node) => node.atomicGroupId)
  const seen = new Set()
  let previous = null
  for (const id of ids) {
    if (id !== previous) {
      assert.ok(!seen.has(id), `group ${id} is not contiguous`)
      seen.add(id)
      previous = id
    }
  }
})

test('an unanswered tool call marks the surface as open', () => {
  const events = [system(0, 'sys'), user(1, 'go'), assistant(2, 1, [{ type: 'tool-call', id: 'c1', name: 'read', arguments: '{}' }])]
  assert.equal(projectSession(surfaceOf(events), { tailTurns: 1 }).snapshot.hasOpenToolCall, true)
})

test('a checkpoint replacement becomes a zone 1 ledger node and shadows its range', () => {
  const events = [
    system(0, 'sys'),
    user(1, 'first'),
    user(2, 'second'),
    replace(3, 'user/message', { id: 'm3', role: 'user', content: [{ type: 'text', text: 'folded summary' }], source: { kind: 'ctxvm-checkpoint', form: 'notice', summary: 'folded 2 messages' } }, [1, 2]),
    user(4, 'next'),
  ]
  const projection = projectSession(surfaceOf(events), { tailTurns: 1 })
  const nodes = projection.snapshot.nodes

  assert.deepEqual(nodes.map((node) => node.seq), [0, 3, 4], 'the range collapses in place')
  assert.equal(nodes[1].zone, 1)
  assert.deepEqual(nodes[1].coveredRange, { startSeq: 1, endSeq: 2 })
  assert.equal(nodes[2].zone, 3)
})

test('a pruned tool/result stays in its own zone instead of becoming a ledger node', () => {
  const original = toolResult(3, 1, 'c1', 'x'.repeat(400))
  const pruned = replace(
    5,
    'tool/result',
    { turn: 1, step: 1, message: { ...original.data.message, content: [{ type: 'text', text: 'x'.repeat(40) }] } },
    [3],
  )
  const events = [system(0, 'sys'), user(1, 'go'), assistant(2, 1, [{ type: 'tool-call', id: 'c1', name: 'read', arguments: '{}' }]), original, user(4, 'next'), pruned]
  const projection = projectSession(surfaceOf(events), { tailTurns: 1 })
  const node = projection.snapshot.nodes.find((candidate) => candidate.seq === 5)

  assert.ok(node !== undefined)
  assert.notEqual(node.zone, 1, 'the host pruner must not be mistaken for our ledger')
  assert.equal(node.coveredRange, undefined)
})

test('prefix hashes stay identical when only new nodes are appended', () => {
  const base = [system(0, 'sys'), user(1, 'hello')]
  const before = projectSession(surfaceOf(base), { tailTurns: 1 })
  const after = projectSession(surfaceOf([...base, user(2, 'more')]), { tailTurns: 1 })
  assert.equal(before.snapshot.nodes[0].prefixHash, after.snapshot.nodes[0].prefixHash)
  assert.equal(before.snapshot.nodes[1].prefixHash, after.snapshot.nodes[1].prefixHash)
})

test('changing the tool schema re-seeds the prefix chain', () => {
  const events = [system(0, 'sys'), user(1, 'hello')]
  const a = projectSession(surfaceOf(events, { tools: [{ name: 'read' }] }), { tailTurns: 1 })
  const b = projectSession(surfaceOf(events, { tools: [{ name: 'read' }, { name: 'write' }] }), { tailTurns: 1 })
  assert.notEqual(a.snapshot.nodes[0].prefixHash, b.snapshot.nodes[0].prefixHash)
})

test('tool-call arguments dominate the token estimate', () => {
  const big = assistant(0, 1, [
    { type: 'text', text: 'one short sentence' },
    { type: 'tool-call', id: 'c1', name: 'write', arguments: JSON.stringify({ path: 'a.ts', content: 'x'.repeat(8_000) }) },
  ])
  const thin = assistant(1, 1, [{ type: 'text', text: 'one short sentence' }])
  assert.ok(estimateEventTokens(big) > 1_500, 'an 8 KB tool call must not be counted as a sentence')
  assert.ok(estimateEventTokens(big) > estimateEventTokens(thin) * 100)
})

test('group assignment is total and matches the open-call balance', () => {
  const events = [
    assistant(0, 1, [
      { type: 'tool-call', id: 'c1', name: 'a', arguments: '{}' },
      { type: 'tool-call', id: 'c2', name: 'b', arguments: '{}' },
    ]),
    toolResult(1, 1, 'c1', 'r1'),
    user(2, 'queued while the second call was still open'),
    toolResult(3, 1, 'c2', 'r2'),
    assistant(4, 2, [{ type: 'tool-call', id: 'c3', name: 'c', arguments: '{}' }]),
    toolResult(5, 2, 'c3', 'r3'),
  ]
  const groups = assignGroups(events)
  assert.equal(groups.length, events.length)
  assert.equal(groups[2], groups[0], 'a queued user message joins the open group')
  assert.equal(groups[3], groups[0], 'the second result belongs to the same group')
  assert.notEqual(groups[4], groups[0], 'a new assistant message opens a new group')
})

test('a projection without a system node still works', () => {
  const events = [user(0, 'hello')]
  const projection = projectSession(surfaceOf(events), { tailTurns: 1 })
  assert.equal(projection.zone0Text, '')
  assert.equal(projection.snapshot.nodes.length, 1)
  assert.equal(projection.snapshot.nodes[0].zone, 3)
})
