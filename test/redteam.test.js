// Red-team regressions: each test pins a bug that reached a real session —
// a pager that could not bound a single-line archive, a search that printed
// handles `id` rejected, a repeat read that claimed externalized bytes were in
// context, and a CJK token estimate a quarter of the real cost.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { StoreRegistry } from '../lib/core/store.js'
import { estimateEventTokens } from '../lib/core/project.js'
import { recall } from '../lib/seams/tools-recall.js'
import { applyDedupe } from '../lib/seams/post-execute.js'

function withRegistry(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'ctxvm-redteam-'))
  const registry = new StoreRegistry(dir)
  try {
    return fn(registry, dir)
  } finally {
    registry.closeAll()
    rmSync(dir, { recursive: true, force: true })
  }
}

test('one page never returns more than the byte cap, even for a single line', () => {
  withRegistry((registry) => {
    const store = registry.get('s1')
    // An archived event is one line of JSON: a line-based limit cannot bound it.
    const huge = JSON.stringify({ type: 'tool/result', data: { text: 'x'.repeat(200_000) } })
    const record = store.putObject({ kind: 'node:tool/result', media: 'application/json', body: Buffer.from(huge, 'utf8'), text: huge })
    const result = recall(registry, 's1', { id: `obj:${record.hash.slice(0, 16)}` })
    assert.equal(result.kind, 'object')
    assert.ok(result.text.length <= 16 * 1024, `page must be capped, got ${result.text.length} chars`)
    assert.equal(result.truncated, true)
  })
})

test('a CJK message is not billed at a quarter of its cost', () => {
  const zh = '这是一段中文内容'.repeat(100) // 800 characters
  const estimate = estimateEventTokens({ type: 'user/message', data: { content: zh } })
  assert.ok(estimate >= 700, `expected roughly one token per character, got ${estimate}`)
  assert.ok(estimate <= 900, `expected roughly one token per character, got ${estimate}`)
})

test('the same estimate holds for ASCII', () => {
  const ascii = 'abcdefgh'.repeat(100) // 800 characters
  const estimate = estimateEventTokens({ type: 'user/message', data: { content: ascii } })
  assert.ok(estimate >= 190 && estimate <= 210, `expected about 200 tokens, got ${estimate}`)
})

test('a repeat read of an externalized file points at the archive, not above', () => {
  withRegistry((registry) => {
    const store = registry.get('s1')
    const text = 'y'.repeat(20_000)
    const handle = 'obj:aaaaaaaaaaaaaaaa'
    assert.equal(applyDedupe(store, 'C:/big.ts', text, 1, 600, handle), undefined, 'the first read only records')
    const second = applyDedupe(store, 'C:/big.ts', text, 2, 600, handle)
    assert.equal(second?.kind, 'unchanged')
    assert.match(second.notice, new RegExp(handle), 'the notice must name the handle')
    assert.match(second.notice, /ctx_recall/, 'the notice must say how to fetch it')
    assert.doesNotMatch(second.notice, /already in the context above/)
  })
})

test('an inlined read still reports the plain tombstone', () => {
  withRegistry((registry) => {
    const store = registry.get('s1')
    const text = 'short file'
    assert.equal(applyDedupe(store, 'C:/small.ts', text, 1, 600), undefined)
    const second = applyDedupe(store, 'C:/small.ts', text, 2, 600)
    assert.equal(second?.kind, 'unchanged')
    assert.match(second.notice, /already in the context above/)
  })
})

test('a multi-line page reports the lines it actually returned', () => {
  withRegistry((registry) => {
    const store = registry.get('s1')
    // 400 lines of 200 characters: far past the 16 KB page cap.
    const body = Array.from({ length: 400 }, (_, index) => `${index}:`.padEnd(200, 'z')).join('\n')
    const record = store.putObject({ kind: 'node:tool/result', media: 'text/plain', body: Buffer.from(body, 'utf8'), text: body })
    const handle = `obj:${record.hash.slice(0, 16)}`

    const first = recall(registry, 's1', { id: handle })
    assert.equal(first.truncated, true)
    assert.equal(first.lines, first.text.split('\n').length, 'the reported count must match the emitted lines')
    assert.ok(first.lines < 400)

    // The next page must start exactly after the last line this page returned,
    // or the model silently skips everything in between.
    const second = recall(registry, 's1', { id: handle, offset: first.lines + 1 })
    assert.ok(
      second.text.split('\n')[0].startsWith(`${first.lines}:`),
      `expected the page to resume at line ${first.lines}`,
    )
  })
})
