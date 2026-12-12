import test from 'node:test'
import assert from 'node:assert/strict'
import { renderObjectCard, describeJsonShape, summarizeArgs, DEFAULT_CARD_OPTIONS } from '../lib/core/card.js'
import { sha256Hex } from '../lib/core/hash.js'

const body = [
  '== build ==',
  'compiling 128 modules',
  'TypeError: retry is not a function',
  '    at src/payment/retry.ts:42:11',
  'warning: unused import',
  'done',
].join('\n')

function cardInput(overrides = {}) {
  const text = overrides.text ?? body
  return {
    tool: 'bash',
    argsLabel: 'npm test',
    text,
    bytes: Buffer.byteLength(text, 'utf8'),
    lines: text.split('\n').length,
    hash: sha256Hex(text),
    ...overrides,
  }
}

test('the card is byte-identical for identical input', () => {
  const first = renderObjectCard(cardInput())
  const second = renderObjectCard(cardInput())
  assert.equal(first, second)
  assert.equal(sha256Hex(first), sha256Hex(second))
})

test('the card carries a handle, the head, the tail and error frames', () => {
  const card = renderObjectCard(cardInput())
  assert.match(card, /archived bash npm test/)
  assert.match(card, /obj:[0-9a-f]{16}/)
  assert.match(card, /TypeError: retry is not a function/)
  assert.match(card, /L3 /, 'error frames are numbered by their original line')
  assert.match(card, /retrieve: ctx_recall/)
})

test('long lines are clipped deterministically', () => {
  const long = `${'x'.repeat(400)}\n`
  const card = renderObjectCard(cardInput({ text: long }), { ...DEFAULT_CARD_OPTIONS, headLines: 1, tailLines: 0 })
  assert.ok(!card.includes('x'.repeat(200)))
  assert.ok(card.includes('…'))
})

test('JSON bodies get a bounded shape line', () => {
  const json = JSON.stringify({ ok: true, items: [{ id: 1, name: 'a' }, { id: 2, name: 'b' }], nested: { deep: { deeper: 1 } } }, null, 2)
  const card = renderObjectCard(cardInput({ tool: 'bash', text: json }))
  assert.match(card, /shape: object\{/)
  assert.match(card, /items: array\[2\]/)
})

test('describeJsonShape bounds unknown depth', () => {
  const shape = describeJsonShape({ a: { b: { c: { d: 1 } } } })
  assert.match(shape, /object\{/)
  assert.ok(shape.length < 200)
})

test('argument summaries stay on one line and stay short', () => {
  const summary = summarizeArgs({ path: 'C:/a/b.ts', limit: 20 })
  assert.equal(summary, 'path=C:/a/b.ts limit=20')
  assert.ok(summarizeArgs({ blob: 'y'.repeat(500) }).length <= 120)
  assert.equal(summarizeArgs(null), '')
})
