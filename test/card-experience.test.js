import test from 'node:test'
import assert from 'node:assert/strict'
import { renderObjectCard } from '../lib/core/card.js'
import { applyObjectify } from '../lib/seams/post-execute.js'

const options = { headLines: 8, tailLines: 6, errorFrames: 3, maxLineChars: 160 }

test('a card says how many lines it withheld', () => {
  const text = Array.from({ length: 100 }, (_, index) => `line ${index + 1}`).join('\n')
  const card = renderObjectCard({ tool: 'pwsh', argsLabel: '', text, bytes: 800, lines: 100, hash: 'a'.repeat(64) }, options)
  // 100 lines, 8 head, 6 tail: the card must not pretend it showed everything.
  assert.match(card, /…\s+86 lines omitted/)
})

test('prose is not scanned for errors and is not numbered twice', () => {
  const text = [
    '<path>D:\\repo\\README.md</path>',
    '<type>file</type>',
    '<content>',
    '1: # Title',
    '2: The model cannot be used for fine tuning.',
    '3: tail',
    '</content>',
  ].join('\n')
  const card = renderObjectCard({ tool: 'read', argsLabel: '', text, bytes: 200, lines: 7, hash: 'b'.repeat(64) }, options)
  assert.doesNotMatch(card, /first matches for error-like/)
  assert.doesNotMatch(card, /<path>/)
  // The file's own numbering survives; a second one would invite a wrong citation.
  assert.match(card, /1: # Title/)
  assert.doesNotMatch(card, /\d+ \| 1: # Title/)
})

test('a small but line-dense output is left alone', () => {
  const text = Array.from({ length: 61 }, (_, index) => (index % 3 === 0 ? '' : `commit ${index}`)).join('\n')
  assert.ok(Buffer.byteLength(text, 'utf8') < 4096, 'the fixture must stay under the byte floor')
  const store = { putObject: ({ text: body }) => ({ bytes: Buffer.byteLength(body, 'utf8'), lines: 61, hash: 'c'.repeat(64) }), gc: () => ({ evicted: 0, freedBytes: 0, totalBytes: 0 }) }
  const config = {
    objectify: { enabled: true, minBytes: 4096, minLines: 60, exemptReadMaxBytes: 8192, headLines: 8, tailLines: 6, errorFrames: 3 },
    store: { maxBytes: 1_073_741_824, highWatermark: 0.9, lowWatermark: 0.8 },
  }
  assert.equal(applyObjectify(store, 'pwsh', {}, text, config), undefined, '61 lines alone must not trigger a card')
})

test('a bulky output is still externalized', () => {
  const text = 'x'.repeat(9000)
  const store = { putObject: ({ text: body }) => ({ bytes: Buffer.byteLength(body, 'utf8'), lines: 1, hash: 'd'.repeat(64) }), gc: () => ({ evicted: 0, freedBytes: 0, totalBytes: 0 }) }
  const config = {
    objectify: { enabled: true, minBytes: 4096, minLines: 60, exemptReadMaxBytes: 8192, headLines: 8, tailLines: 6, errorFrames: 3 },
    store: { maxBytes: 1_073_741_824, highWatermark: 0.9, lowWatermark: 0.8 },
  }
  assert.ok(applyObjectify(store, 'pwsh', {}, text, config))
})
