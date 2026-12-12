import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { StoreRegistry } from '../lib/core/store.js'
import { recall, resolveHandle } from '../lib/seams/tools-recall.js'

function withRegistry(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'ctxvm-recall-'))
  const registry = new StoreRegistry(dir)
  try {
    return fn(registry)
  } finally {
    registry.closeAll()
    rmSync(dir, { recursive: true, force: true })
  }
}

const text = Array.from({ length: 50 }, (_, index) => `line ${index + 1}: MAX_BACKOFF_MS`).join('\n')

test('recall pages the exact original text', () => {
  withRegistry((registry) => {
    const store = registry.get('s1')
    const record = store.putObject({ kind: 'tool:bash', media: 'text/plain', body: Buffer.from(text, 'utf8'), text })
    const handle = `obj:${record.hash.slice(0, 16)}`

    const first = recall(registry, 's1', { id: handle, limit: 5 })
    assert.equal(first.kind, 'object')
    assert.equal(first.totalLines, 50)
    assert.equal(first.lines, 5)
    assert.equal(first.truncated, true)
    assert.equal(first.text, 'line 1: MAX_BACKOFF_MS\nline 2: MAX_BACKOFF_MS\nline 3: MAX_BACKOFF_MS\nline 4: MAX_BACKOFF_MS\nline 5: MAX_BACKOFF_MS')

    const page = recall(registry, 's1', { id: handle, offset: 49, limit: 5 })
    assert.equal(page.lines, 2)
    assert.equal(page.truncated, false)
    assert.equal(page.text, 'line 49: MAX_BACKOFF_MS\nline 50: MAX_BACKOFF_MS')
  })
})

test('an unknown handle explains itself instead of throwing', () => {
  withRegistry((registry) => {
    const result = recall(registry, 's1', { id: 'obj:deadbeefdeadbeef' })
    assert.equal(result.kind, 'missing')
    assert.match(result.text, /ctx_recall/)
  })
})

test('query search returns handles the model can page', () => {
  withRegistry((registry) => {
    const store = registry.get('s1')
    store.putObject({ kind: 'tool:bash', media: 'text/plain', body: Buffer.from(text, 'utf8'), text })
    const hits = recall(registry, 's1', { query: 'BACKOFF' })
    assert.equal(hits.kind, 'search')
    // The printed handle must be exactly the spelling `id` accepts: a handle
    // that only looks right sends every follow-up recall to "missing".
    const printed = /obj:[0-9a-f]{16}/.exec(hits.text)?.[0]
    assert.ok(printed !== undefined, `search must print a short object handle, got: ${hits.text}`)
    const resolved = resolveHandle(registry, 's1', printed)
    assert.ok(resolved !== undefined, 'the printed handle must resolve')
    assert.equal(resolved.kind, 'object')
  })
})

test('the long spelling of a handle still resolves', () => {
  withRegistry((registry) => {
    const store = registry.get('s1')
    const record = store.putObject({ kind: 'tool:bash', media: 'text/plain', body: Buffer.from(text, 'utf8'), text })
    const short = `obj:${record.hash.slice(0, 16)}`
    assert.ok(resolveHandle(registry, 's1', short) !== undefined)
    assert.ok(resolveHandle(registry, 's1', `object:${record.hash.slice(0, 16)}`) !== undefined, 'the display prefix is tolerated')
  })
})

test('calling with neither id nor query is a clean error', () => {
  withRegistry((registry) => {
    const result = recall(registry, 's1', {})
    assert.equal(result.kind, 'invalid')
  })
})
