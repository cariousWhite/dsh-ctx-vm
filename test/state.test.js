import test from 'node:test'
import assert from 'node:assert/strict'
import { SessionTracker } from '../lib/state.js'
import { callIdOf } from '../lib/seams/session-events.js'

test('the system prompt is counted once, as Zone 0', () => {
  const tracker = new SessionTracker('s1')
  tracker.observe(1, 'system/message', 'You are an agent. '.repeat(100))
  const afterSystem = tracker.sampleTokens
  assert.equal(afterSystem, 0, 'the system prompt must not also be sampled as a hot event')
  assert.ok(tracker.systemText.length > 0)

  tracker.observe(2, 'user/message', 'hello')
  assert.ok(tracker.sampleTokens > 0)
})

test('an open tool call is tracked by callId, so a replacement result cannot double count', () => {
  // Real DSH shapes: `tool/call` carries callId at the top, `tool/result`
  // carries it on the message (dsh-session/src/types.ts:369 vs :383).
  const call = { type: 'tool/call', data: { turn: 1, step: 1, callId: 'c1', name: 'read', arguments: '{}' } }
  const result = {
    type: 'tool/result',
    data: { turn: 1, step: 1, message: { role: 'tool', toolCallId: 'c1', source: { kind: 'tool', callId: 'c1' }, content: [] } },
  }
  const tracker = new SessionTracker('s1')
  assert.equal(callIdOf(call), 'c1')
  assert.equal(callIdOf(result), 'c1')

  tracker.observe(1, call.type, '{}', undefined, undefined, callIdOf(call))
  assert.equal(tracker.hasOpenToolCall, true)
  tracker.observe(2, result.type, 'done', undefined, undefined, callIdOf(result))
  assert.equal(tracker.hasOpenToolCall, false, 'a real tool/result must close the call')
  // A native pruner appending another replacement for the same call must not
  // push the counter negative.
  tracker.observe(3, result.type, 'pruned', undefined, undefined, callIdOf(result))
  assert.equal(tracker.hasOpenToolCall, false)
})

test('the call id is read from the source when the message omits it', () => {
  const result = { type: 'tool/result', data: { message: { role: 'tool', source: { kind: 'tool', callId: 'c2' } } } }
  assert.equal(callIdOf(result), 'c2')
  assert.equal(callIdOf({ type: 'tool/result', data: {} }), undefined)
  assert.equal(callIdOf({ type: 'tool/call', data: { name: 'x' } }), undefined)
})

test('turn boundaries are kept in order and bounded by the configured cap', () => {
  const wide = new SessionTracker('s1')
  for (let index = 0; index < 100; index++) wide.observe(index, 'turn/start', '')
  assert.equal(wide.turnStarts.length, 100, 'the default cap keeps well over 64 turns')
  assert.equal(wide.turnStarts.at(-1), 99)

  const narrow = new SessionTracker('s1', 10)
  for (let index = 0; index < 100; index++) narrow.observe(index, 'turn/start', '')
  assert.equal(narrow.turnStarts.length, 10)
  assert.equal(narrow.turnStarts.at(-1), 99)
})

test('usage accumulates across the three disjoint input classes', () => {
  const tracker = new SessionTracker('s1')
  tracker.observe(1, 'assistant/message', 'hi', { inputTokens: 100, cacheReadTokens: 900, cacheWriteTokens: 0, outputTokens: 50 })
  tracker.observe(2, 'assistant/message', 'hi', { inputTokens: 50, cacheReadTokens: 950, cacheWriteTokens: 100, outputTokens: 10 })
  assert.equal(tracker.usage.totalInput, 100 + 900 + 50 + 950 + 100)
  assert.equal(tracker.usage.cacheHitRate, (900 + 950) / (100 + 900 + 50 + 950 + 100))
  assert.equal(tracker.usage.requests, 2)
})

test('request/context updates the window without inventing a request', () => {
  const tracker = new SessionTracker('s1')
  tracker.observe(1, 'request/context', '', undefined, 128_000)
  assert.equal(tracker.usage.requests, 0)
  assert.equal(tracker.usage.contextWindow, 128_000)
})

test('splitAt divides sampled tokens at a sequence boundary', () => {
  const tracker = new SessionTracker('s1')
  tracker.observe(1, 'user/message', 'a'.repeat(400))
  tracker.observe(2, 'assistant/message', 'b'.repeat(400))
  const { before, after } = tracker.splitAt(2)
  assert.ok(before > 0)
  assert.ok(after > 0)
  assert.equal(before + after, tracker.sampleTokens)
})
