// LOD1 is the fold that costs nothing: prose verbatim, everything else indexed.
// These tests pin the four decisions that make it trustworthy — nothing invented,
// conclusions anchored to their evidence, exploration deduplicated, images never
// silently lost.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildLod1Card, classifyCall, callsOf, imagesOf } from '../lib/core/lod1.js'
import { stripAgentEnvelope, stripSubagentNotice } from '../lib/core/prose-transcript.js'

/** Build a fake event log from a compact description. */
function fixtures() {
  const events = new Map()
  const add = (seq, type, data) => events.set(seq, { seq, type, data })

  add(1, 'user/message', { turn: 1, content: [{ type: 'text', text: '修一下登录' }] })
  add(2, 'user/message', { turn: 1, source: { kind: 'runtime-context' }, content: [{ type: 'text', text: '<system-reminder>cwd…</system-reminder>' }] })
  add(3, 'assistant/message', { turn: 1, message: { content: [{ type: 'reasoning', text: '思考不该出现' }, { type: 'text', text: '先看一眼现状' }] } })
  add(4, 'tool/call', { turn: 2, name: 'read', callId: 'c1', arguments: JSON.stringify({ path: 'src/auth.ts' }) })
  add(5, 'tool/result', { turn: 2, toolCallId: 'c1', content: [{ type: 'text', text: 'export function login() {}' }] })
  add(6, 'tool/call', { turn: 2, name: 'apply_patch', callId: 'c2', arguments: JSON.stringify({ input: '*** Begin Patch\n*** Update File: src/auth.ts\n' }) })
  add(7, 'tool/result', { turn: 2, toolCallId: 'c2', content: [{ type: 'text', text: 'Success. Updated src/auth.ts' }] })
  add(8, 'tool/call', { turn: 2, name: 'pwsh', callId: 'c3', arguments: JSON.stringify({ command: "cd D:\\repo; node --test test/ 2>&1 | tail -3" }) })
  add(9, 'tool/result', { turn: 2, toolCallId: 'c3', content: [{ type: 'text', text: 'ℹ tests 243 ℹ pass 243 ℹ fail 0' }] })
  add(10, 'assistant/message', { turn: 2, message: { content: [{ type: 'text', text: '改好了，测试通过' }] } })
  add(11, 'user/message', { turn: 3, content: [{ type: 'text', text: '看截图' }, { type: 'image', attachment: { attachmentId: 'att_9', mimeType: 'image/png' } }] })

  const draft = {
    startSeq: 1,
    endSeq: 11,
    nodeCount: 11,
    shadowedSeqs: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
    entries: [
      { seq: 1, turn: 1, role: 'user', bytes: 40 },
      { seq: 2, turn: 1, role: 'user', bytes: 300 },
      { seq: 3, turn: 1, role: 'assistant', bytes: 500 },
      { seq: 10, turn: 2, role: 'assistant', bytes: 60 },
      { seq: 11, turn: 3, role: 'user', bytes: 20 },
    ],
  }
  return { source: { eventAt: (seq) => events.get(seq) }, draft }
}

test('the card keeps what was said and drops what was only thought or dumped', () => {
  const { source, draft } = fixtures()
  const { text } = buildLod1Card(source, draft)
  assert.match(text, /\[User#1\] 修一下登录/)
  assert.match(text, /\[Assistant#3\] 先看一眼现状/)
  assert.match(text, /\[Assistant#10\] 改好了，测试通过/)
  assert.doesNotMatch(text, /思考不该出现/, 'reasoning is not prose')
  assert.doesNotMatch(text, /system-reminder/, 'injected reminders are not conversation')
  assert.doesNotMatch(text, /export function login/, 'tool results stay in the log')
  assert.match(text, /^<lod1 seq="1\.\.11" nodes="11"/)
  assert.match(text, /<\/lod1>$/)
})

test('a conclusion is anchored to the operations of its turn', () => {
  const { source, draft } = fixtures()
  const { text, stats } = buildLod1Card(source, draft)
  // The anchor sits between the user turn and the assistant conclusion, so
  // "改好了，测试通过" is never separated from what it was run against.
  const anchor = /\[ops seq=6\.\.8: patch src\/auth\.ts; \$ node --test test\/ 2>&1 \| tail -3\]/
  assert.match(text, anchor)
  assert.ok(text.indexOf('[ops seq=6..8') < text.indexOf('[Assistant#10]'), 'anchor precedes the conclusion')
  assert.equal(stats.opsLines, 2)
})

test('build and test runs earn an anchor; only inspection goes to the manifest', () => {
  assert.equal(classifyCall('read', { path: 'a.ts' }), 'read')
  assert.equal(classifyCall('pwsh', { command: 'cd D:\\r; node --test test/' }), 'write', 'a test run is evidence')
  assert.equal(classifyCall('pwsh', { command: 'cd D:\\r; npm run build' }), 'write', 'a build is evidence')
  assert.equal(classifyCall('pwsh', { command: 'cd D:\\r; grep -rn foo src' }), 'read')
  assert.equal(classifyCall('pwsh', { command: 'cd D:\\r; git commit -m x' }), 'write')
  assert.equal(classifyCall('mystery_tool', {}), 'write', 'unknown tools default to an anchor')
})

test('a read that a later call re-touched is superseded, not repeated', () => {
  const { source, draft } = fixtures()
  // Add a second read of the same file, then a write: the first read is stale.
  const events = new Map(draft.shadowedSeqs.map((seq) => [seq, source.eventAt(seq)]))
  events.set(12, { seq: 12, type: 'tool/call', data: { turn: 3, name: 'read', callId: 'c4', arguments: JSON.stringify({ path: 'src/auth.ts' }) } })
  draft.shadowedSeqs.push(12)
  // The card scans the event range, not just surface nodes: the later call has
  // to be inside the range to supersede anything.
  draft.endSeq = 12
  const card = buildLod1Card({ eventAt: (seq) => events.get(seq) }, draft)
  assert.equal(card.stats.supersededReads, 1)
  assert.match(card.text, /<manifest reads="2->1">/, 'two reads, one surviving signature')
})

test('an image becomes a placeholder that can be followed', () => {
  const { source, draft } = fixtures()
  const images = imagesOf(source, draft)
  assert.deepEqual(images.map((image) => image.attachmentId), ['att_9'])
  const { text } = buildLod1Card(source, draft)
  assert.match(text, /\[image seq=11 attachmentId="att_9" mime="image\/png" \| omitted; ctx_recall\(seq=11\)\]/)
})

test('the cost reported is the cost of the card, not of the range', () => {
  const { source, draft } = fixtures()
  const { stats } = buildLod1Card(source, draft)
  assert.ok(stats.cardTokens > 0)
  assert.ok(stats.cardTokens < stats.rawTokens, 'the card must be smaller than what it replaces')
  assert.equal(stats.nodes, 11)
})

// The model writes a sentence saying why it is running something. That sentence
// is the anchor: it is exact, it is short, and no regex can reconstruct it from
// a heredoc full of JavaScript.
test('an intent sentence is preferred over a reconstructed command', () => {
  const events = new Map([
    [1, { seq: 1, type: 'user/message', data: { turn: 1, content: [{ type: 'text', text: '查一下' }] } }],
    [2, { seq: 2, type: 'tool/call', data: { turn: 2, name: 'pwsh', callId: 'c1', arguments: JSON.stringify({ command: "cd D:\\r; @'\nimport x\nconsole.log(1)\n'@ | node", description: 'Find PTC mentions in the log' }) } }],
    [3, { seq: 3, type: 'assistant/message', data: { turn: 2, message: { content: [{ type: 'text', text: '找到了' }] } } }],
  ])
  const draft = {
    startSeq: 1,
    endSeq: 3,
    nodeCount: 2,
    shadowedSeqs: [1, 3],
    entries: [
      { seq: 1, turn: 1, role: 'user', bytes: 20 },
      { seq: 3, turn: 2, role: 'assistant', bytes: 20 },
    ],
  }
  const { text } = buildLod1Card({ eventAt: (seq) => events.get(seq) }, draft)
  assert.match(text, /\[ops seq=2: Find PTC mentions in the log\]/)
})

test('repeating one operation collapses to a count', () => {
  const events = new Map([[1, { seq: 1, type: 'user/message', data: { turn: 1, content: [{ type: 'text', text: '改' }] } }]])
  const calls = [2, 3, 4, 5]
  for (const seq of calls) {
    events.set(seq, { seq, type: 'tool/call', data: { turn: 2, name: 'apply_patch', callId: 'c' + seq, arguments: JSON.stringify({ input: '*** Begin Patch\n*** Update File: src/auth.ts\n' }) } })
  }
  events.set(6, { seq: 6, type: 'assistant/message', data: { turn: 2, message: { content: [{ type: 'text', text: '改完' }] } } })
  const draft = {
    startSeq: 1,
    endSeq: 6,
    nodeCount: 2,
    shadowedSeqs: [1, 6],
    entries: [
      { seq: 1, turn: 1, role: 'user', bytes: 10 },
      { seq: 6, turn: 2, role: 'assistant', bytes: 10 },
    ],
  }
  const { text } = buildLod1Card({ eventAt: (seq) => events.get(seq) }, draft)
  assert.match(text, /patch src\/auth\.ts \(×4\)/, 'four patches, one fact')
})

// A subagent answer arrives as a user-role message wrapped in harness prose. It
// must be kept (it is the whole point of delegating) and must not be attributed
// to the user.
test('a subagent answer is stripped of its notice and attributed correctly', () => {
  const notice = 'Background subagent reviewer finished and will do no further work unless you send it more.\nIts closing message:\n评审结论：不要合并 Procedures 与 Decisions。'
  const stripped = stripSubagentNotice(notice)
  assert.equal(stripped.agent, 'reviewer')
  assert.equal(stripped.text, '评审结论：不要合并 Procedures 与 Decisions。')

  const events = new Map([
    [1, { seq: 1, type: 'user/message', data: { turn: 1, content: [{ type: 'text', text: '问问评审' }] } }],
    [2, { seq: 2, type: 'user/message', data: { turn: 2, source: { kind: 'subagent-settled' }, content: [{ type: 'text', text: notice }] } }],
  ])
  const draft = {
    startSeq: 1,
    endSeq: 2,
    nodeCount: 2,
    shadowedSeqs: [1, 2],
    entries: [
      { seq: 1, turn: 1, role: 'user', bytes: 20 },
      { seq: 2, turn: 2, role: 'user', bytes: notice.length },
    ],
  }
  const { text, stats } = buildLod1Card({ eventAt: (seq) => events.get(seq) }, draft)
  assert.equal(stats.subagentBlocks, 1)
  assert.equal(stats.userBlocks, 1, 'the human message is still a user message')
  assert.match(text, /\[Subagent#2 reviewer\] 评审结论：不要合并 Procedures 与 Decisions。/)
  assert.doesNotMatch(text, /Background subagent/, 'the notice wrapper is not conversation')
})

// The plugin also runs inside subagents, where the brief arrives as a user-role
// message from the parent agent. It must be kept (it is the task) and must never
// read as the human speaking.
test('a brief from the parent agent is unwrapped and attributed to the parent', () => {
  const envelope = 'Agent lead sent a message: 请评审五栏方案的裁剪顺序。'
  assert.deepEqual(stripAgentEnvelope(envelope), { text: '请评审五栏方案的裁剪顺序。', agent: 'lead' })
  // The harness appends its own finishing policy; it is not part of the task.
  assert.equal(
    stripAgentEnvelope('Agent lead sent a message: 干活\nYour final answer is delivered automatically if your parent is still online.').text,
    '干活',
  )
  assert.deepEqual(stripAgentEnvelope('正常提问'), { text: '正常提问' })

  const events = new Map([
    [1, { seq: 1, type: 'user/message', data: { turn: 1, source: { kind: 'agent-message' }, content: [{ type: 'text', text: envelope }] } }],
    [2, { seq: 2, type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: '结论：保留五节。' }] } } }],
  ])
  const draft = {
    startSeq: 1,
    endSeq: 2,
    nodeCount: 2,
    shadowedSeqs: [1, 2],
    entries: [
      { seq: 1, turn: 1, role: 'user', bytes: envelope.length },
      { seq: 2, turn: 1, role: 'assistant', bytes: 20 },
    ],
  }
  const { text, stats } = buildLod1Card({ eventAt: (seq) => events.get(seq) }, draft)
  assert.equal(stats.fromAgentBlocks, 1)
  assert.equal(stats.userBlocks, 0, 'a delegated brief is not a human turn')
  assert.match(text, /\[From-Agent#1 lead\] 请评审五栏方案的裁剪顺序。/)
  assert.doesNotMatch(text, /sent a message/)
})
