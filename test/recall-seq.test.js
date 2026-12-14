// ctx_recall(seq) is the half of the design that makes folding safe: a fold only
// removes events from the model's view, and this is how they come back. The tests
// pin the two things that would make it useless — a range that silently pages too
// much, and an image that comes back as a description instead of an image.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseSeqSpec, readSeq } from '../lib/seams/tools-recall.js'

test('a seq spec accepts one value, a range, and a list', () => {
  assert.deepEqual(parseSeqSpec('17'), [17])
  assert.deepEqual(parseSeqSpec('17..19'), [17, 18, 19])
  assert.deepEqual(parseSeqSpec('17,19'), [17, 19])
  assert.deepEqual(parseSeqSpec('17..19,21'), [17, 18, 19, 21])
})

test('a seq spec is clamped, not trusted: one call cannot page the whole log', () => {
  const many = parseSeqSpec('0..100000', 10)
  assert.equal(many.length, 10)
  assert.deepEqual(parseSeqSpec('9..3'), [], 'a backwards range is empty, not a crash')
  assert.deepEqual(parseSeqSpec('abc'), [])
})

test('raw events come back verbatim, including what a fold would drop', () => {
  const events = new Map([
    [10, { type: 'assistant/message', data: { message: { content: [
      { type: 'reasoning', text: '先看一眼现状' },
      { type: 'text', text: '开始查' },
    ] } } }],
    [11, { type: 'tool/result', data: { content: [{ type: 'text', text: 'Error: EOTP' }] } }],
  ])
  const read = readSeq({ eventAt: (seq) => events.get(seq) }, '10..11')
  assert.equal(read.events.length, 2)
  assert.match(read.events[0].text, /\[reasoning\] 先看一眼现状/, 'reasoning is recoverable')
  assert.match(read.events[0].text, /\[text\] 开始查/)
  assert.match(read.events[1].text, /EOTP/, 'tool output is recoverable')
  assert.deepEqual(read.missing, [])
})

test('an image comes back as an attachment, not as words about an image', () => {
  const events = new Map([
    [20, { type: 'user/message', data: { content: [
      { type: 'text', text: '看截图' },
      { type: 'image', attachment: { attachmentId: 'sha256:abc', mimeType: 'image/png' } },
    ] } }],
  ])
  const read = readSeq({ eventAt: (seq) => events.get(seq) }, '20')
  assert.deepEqual(read.images, [{ seq: 20, attachmentId: 'sha256:abc', mediaType: 'image/png' }])
  assert.match(read.events[0].text, /\[image\]/)
})

test('a seq that does not exist is reported, not invented', () => {
  const read = readSeq({ eventAt: () => undefined }, '99')
  assert.equal(read.events.length, 0)
  assert.deepEqual(read.missing, [99])
})
