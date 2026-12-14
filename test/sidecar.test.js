import test from 'node:test'
import assert from 'node:assert/strict'
import { buildSidecarOptions, foldSummaryInstruction, runSidecar, SUMMARY_RUNWAY_TOKENS, SIDECAR_TIMEOUT_MS } from '../lib/core/sidecar.js'

test('the summary runway stays out of reach of an honest answer', () => {
  // Regression: it was halved to 4000 to "match the instruction", which cut
  // briefings mid-sentence and made a paid summary unusable. There is no budget
  // here, only a guard against a runaway generation.
  assert.ok(SUMMARY_RUNWAY_TOKENS >= 8_000, `runway is ${SUMMARY_RUNWAY_TOKENS}`)
})

test('the sidecar deadline is long enough for a real transcript', () => {
  // Two measurements, both ending in silence: 15s and 25s each expired on a real
  // range and the fold fell back to a directory without saying so. A deadline
  // that a real transcript cannot meet is a deadline that hides failures.
  assert.ok(SIDECAR_TIMEOUT_MS >= 60_000, `deadline is ${SIDECAR_TIMEOUT_MS}ms`)
})

// Real message objects: the prefix must be passed through untouched, because a
// tool result without `toolCallId` is rejected upstream.
const prefix = [
  { id: 'm0', role: 'system', content: [{ type: 'text', text: 'sys' }], source: { kind: 'system-prompt' } },
  { id: 'm1', role: 'tool', toolCallId: 'c1', source: { kind: 'tool', callId: 'c1' }, content: [{ type: 'text', text: 'out' }] },
]

test('the side-chain request replays the whole prefix verbatim and appends the instruction', () => {
  const options = buildSidecarOptions({
    provider: 'deepseek',
    model: 'deepseek-chat',
    prefix,
    tools: [{ name: 'read' }],
    toolHistory: { calls: [] },
    instruction: 'summarize',
    maxTokens: 1500,
    sessionId: 's1',
  })
  const messages = options.messages
  assert.equal(messages.length, 3)
  assert.equal(messages[0], prefix[0], 'messages are passed through, not stripped and rebuilt')
  assert.equal(messages[1].toolCallId, 'c1', 'the tool call id survives')
  assert.equal(messages[2].content[0].text, 'summarize')
  assert.deepEqual(options.tools, [{ name: 'read' }])
  assert.equal(options.purpose, 'compaction')
  assert.equal(options.maxTokens, 1500)
})

test('the options object stays mutable for effort inheritance', () => {
  const options = buildSidecarOptions({ provider: 'p', model: 'm', prefix, instruction: 'i', maxTokens: 10 })
  assert.equal(Object.isFrozen(options), false)
  options.reasoningEffort = 'high'
  assert.equal(options.reasoningEffort, 'high')
})

test('empty tool lists are omitted rather than sent as an empty array', () => {
  const options = buildSidecarOptions({ provider: 'p', model: 'm', prefix, tools: [], instruction: 'i', maxTokens: 10 })
  assert.equal(Object.hasOwn(options, 'tools'), false)
})

test('the fold instruction asks for the six sections, narrative first', () => {
  const text = foldSummaryInstruction()
  // Markdown, not JSON: a summary full of command lines and code fences breaks
  // JSON parsing and throws away the whole paid answer.
  assert.doesNotMatch(text, /strict JSON/)
  for (const section of ['What Happened', 'Standing State', 'Procedures & Commands', 'Decisions & Constraints', 'Open Work & Errors', 'Files & Symbols']) {
    assert.match(text, new RegExp(`^## ${section.replace(/&/g, '\\&')}`, 'm'))
  }
  // The narrative leads: a briefing that cannot say what happened in the range
  // has lost the thread no matter how many paths it kept.
  assert.ok(
    text.indexOf('## What Happened') < text.indexOf('## Standing State'),
    'What Happened must come before the reference sections',
  )
  // Both waste modes that a real briefing exhibited.
  assert.match(text, /Do not repeat what the reader is handed every single turn/)
  assert.match(text, /carry the moment they were true/)
  assert.match(text, /verbatim/i, 'identifiers are copied, not paraphrased')
  assert.match(text, /forbid/i, 'a prohibition is as important as an allowed command')
  assert.match(text, /never invent/i)
})

test('deltas are joined, not whole blocks', async () => {
  const llm = {
    async *stream() {
      yield { type: 'text-delta', index: 0, text: '{"goal' }
      yield { type: 'reasoning-delta', index: 1, text: 'ignored' }
      yield { type: 'text-delta', index: 0, text: '_delta":""}' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  const result = await runSidecar(llm, {})
  assert.equal(result.ok, true)
  assert.equal(result.text, '{"goal_delta":""}')
})

test('a terminal failure chunk is reported instead of thrown', async () => {
  const llm = {
    async *stream() {
      yield { type: 'text-delta', index: 0, text: 'partial' }
      yield { type: 'finish', reason: { kind: 'error', message: 'upstream 500' } }
    },
  }
  const result = await runSidecar(llm, {})
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'error')
  assert.equal(result.text, 'partial')
})

test('a throwing stream is reported, and an empty one is not success', async () => {
  const failing = {
    async *stream() {
      throw new Error('provider exploded')
    },
  }
  assert.match((await runSidecar(failing, {})).reason, /provider exploded/)
  const empty = { async *stream() {} }
  assert.equal((await runSidecar(empty, {})).ok, false)
})

test('a hung first byte is aborted by the deadline', async () => {
  const hung = {
    async *stream(options) {
      // A request that never produces a first chunk: only an aborted signal can
      // end this loop, which is why the timeout must abort the request itself.
      await new Promise((_resolve, reject) => {
        options.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      })
      yield { type: 'text-delta', index: 0, text: 'never' }
    },
  }
  const result = await runSidecar(hung, {}, 10)
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'timeout')
})
