// The redesign: the summariser reads prose only, and the commands are rebuilt
// from the event log instead of being remembered. These tests pin the two halves
// against the two failures that motivated them — clipped conclusions, and a
// briefing that invents a command it never saw.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildProseTranscript, isReminder } from '../lib/core/prose-transcript.js'
import { renderToolAppendix, signatureOf, toolErrors, toolSignatures } from '../lib/core/tool-index.js'

const LONG = '甲'.repeat(4000)

const events = new Map([
  [1, { type: 'user/message', data: { turn: 1, content: [{ type: 'text', text: LONG }] } }],
  [2, { type: 'user/message', data: { turn: 2, source: { kind: 'runtime-context' }, content: [{ type: 'text', text: '<system-reminder>cwd</system-reminder>' }] } }],
  [3, { type: 'assistant/message', data: { turn: 2, message: { content: [
    { type: 'reasoning', text: '这段思考不该进转录' },
    { type: 'text', text: '结论：回执要走 command 通道。' },
  ] } } }],
  [4, { type: 'tool/call', data: { turn: 3, name: 'pwsh', arguments: JSON.stringify({ command: "cd D:\\repo; @'\nimport x\nnode --test test/ 2>&1" }) } }],
  [5, { type: 'tool/result', data: { turn: 3, content: [{ type: 'text', text: 'Error: EOTP two-factor required' }] } }],
  [6, { type: 'tool/call', data: { turn: 4, name: 'pwsh', arguments: JSON.stringify({ command: "cd D:\\repo; node --test test/ 2>&1" }) } }],
  [7, { type: 'tool/call', data: { turn: 4, name: 'apply_patch', arguments: JSON.stringify({ input: '*** Begin Patch\n*** Update File: src/core/fold.ts\n@@\n-x\n+y\n*** End Patch' }) } }],
  [8, { type: 'tool/call', data: { turn: 5, name: 'read', arguments: JSON.stringify({ path: 'src/index.ts' }) } }],
  [9, { type: 'tool/call', data: { turn: 5, name: 'curl', arguments: JSON.stringify({ url: 'https://example.com' }) } }],
])

const source = { eventAt: (seq) => events.get(seq) }
const draft = {
  entries: [
    { seq: 1, turn: 1, role: 'user' },
    { seq: 2, turn: 2, role: 'user' },
    { seq: 3, turn: 2, role: 'assistant' },
    { seq: 4, turn: 3, role: 'tool' },
    { seq: 5, turn: 3, role: 'tool' },
  ],
  shadowedSeqs: [1, 2, 3, 4, 5, 6, 7, 8, 9],
  startSeq: 1,
  endSeq: 9,
}

test('the transcript is prose, in full, and nothing else', () => {
  const text = buildProseTranscript(source, draft)
  // Full text: 4000 characters survive, because clipping is what cut conclusions.
  assert.ok(text.includes(LONG), 'a long user message must arrive whole')
  assert.match(text, /t2 assistant: 结论：回执要走 command 通道。/)
  // Reasoning never reaches the summariser.
  assert.doesNotMatch(text, /这段思考/)
  // Injected reminders never reach it either.
  assert.doesNotMatch(text, /<system-reminder>/)
  assert.doesNotMatch(text, /cwd/)
  // Tool traffic is not prose.
  assert.doesNotMatch(text, /node --test/)
})

test('injected context is recognised by source kind and by wrapper', () => {
  assert.equal(isReminder({ data: { source: { kind: 'ptc-mode' }, content: [] } }), true)
  assert.equal(isReminder({ data: { content: [{ type: 'text', text: '<system-reminder>x' }] } }), true)
  assert.equal(isReminder({ data: { content: [{ type: 'text', text: '正常提问' }] } }), false)
})

test('a command signature is recognisable, not a dump of the script', () => {
  const heredoc = signatureOf('pwsh', { command: "cd D:\\repo; @'\nimport { readFileSync } from 'node:fs'\nconst x = 1\nnode --test test/ 2>&1" })
  assert.equal(heredoc, '$ node --test test/ 2>&1')
  assert.equal(signatureOf('apply_patch', { input: '*** Begin Patch\n*** Update File: src/core/fold.ts\n' }), 'patch src/core/fold.ts')
  assert.equal(signatureOf('read', { path: 'src/index.ts' }), 'read src/index.ts')
  // Every tool yields a signature: an unsigned call is one the card forgets.
  assert.equal(signatureOf('curl', { url: 'https://example.com' }), 'curl https://example.com')
  assert.equal(signatureOf('mystery', {}), 'mystery')
})

test('signatures carry how often, and when', () => {
  const signatures = toolSignatures(source, draft)
  const test = signatures.find((signature) => signature.key === '$ node --test test/ 2>&1')
  assert.equal(test?.count, 2, 'the heredoc and the plain form are the same command')
  assert.deepEqual([...test.turns], [3, 4])
  const patch = signatures.find((signature) => signature.key === 'patch src/core/fold.ts')
  assert.equal(patch?.count, 1)
})

test('the appendix prints hot commands with counts and spans, errors, and one pointer', () => {
  const appendix = renderToolAppendix({
    signatures: toolSignatures(source, draft),
    errors: toolErrors(source, draft),
    blockId: 'blk_test',
  })
  assert.match(appendix, /## Commands \(auto\)/)
  assert.match(appendix, /\$ node --test test\/ 2>&1 \(2×, t3-t4\)/, 'count and turn span')
  // A command seen once is not worth a line.
  assert.doesNotMatch(appendix, /patch src\/core\/fold\.ts \(1×/)
  assert.match(appendix, /one-off tool calls/)
  assert.match(appendix, /ctx_recall\(\{ id: "blk_test" \}\)/)
  assert.match(appendix, /## Errors seen \(auto\)/)
  assert.match(appendix, /\[EOTP\]/)
})

test('an appendix with nothing to say is empty, not a heading', () => {
  assert.equal(renderToolAppendix({ signatures: [], errors: [] }), '')
})
