import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CtxStore } from '../lib/core/store.js'
import { effectiveResidualTurns } from '../lib/core/gate.js'
import { shortHandle } from '../lib/core/hash.js'

const policy = { maxBytes: 100_000, highWatermark: 0.9, lowWatermark: 0.8 }

function withStore(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'ctxvm-evict-'))
  const store = new CtxStore({ dir, sessionId: 'evict' })
  try {
    return fn(store, dir)
  } finally {
    store.close?.()
    rmSync(dir, { recursive: true, force: true })
  }
}

const object = (index) => ({
  kind: 'tool:pwsh',
  media: 'text/plain',
  body: Buffer.from(`evict-${index}`.padEnd(1000, 'y')),
  text: `unique-token-${index} body`,
})

test('search stops returning an evicted object', () => {
  withStore((store) => {
    const hashes = []
    for (let index = 0; index < 100; index++) hashes.push(store.putObject(object(index)).hash)
    const doomed = hashes[5]
    // Ask about the exact object rather than counting hits: the tokenizer may
    // match neighbours, and a count would make this test lie in either direction.
    assert.ok(store.search('unique-token-5', 5).some((hit) => hit.refId === doomed), 'searchable before eviction')
    store.gc(policy)
    // A surviving hit would hand the model a handle that can only 404.
    assert.equal(store.search('unique-token-5', 5).some((hit) => hit.refId === doomed), false, 'an evicted object must leave the FTS index')
  })
})

test('an evicted handle is reported as evicted, not missing', () => {
  withStore((store) => {
    const first = store.putObject(object(0))
    for (let index = 1; index < 100; index++) store.putObject(object(index))
    store.gc(policy)
    assert.equal(store.isEvictedPrefix(shortHandle(first.hash, 16)), true)
    assert.equal(store.isEvictedPrefix('0000000000000000'), false)
  })
})

test('the read ledger forgets an evicted handle', () => {
  withStore((store) => {
    const first = store.putObject(object(0))
    store.setRead('C:/src/a.ts', first.hash, 5, first.bytes, `obj:${shortHandle(first.hash, 16)}`)
    assert.notEqual(store.getRead('C:/src/a.ts'), undefined)
    for (let index = 1; index < 100; index++) store.putObject(object(index))
    store.gc(policy)
    // Otherwise the next read answers "unchanged, fetch obj:..." for bytes that
    // no longer exist.
    assert.equal(store.getRead('C:/src/a.ts'), undefined, 'a dead handle must not stay in the ledger')
  })
})

test('the horizon is fixed unless it is asked to be automatic', () => {
  assert.equal(effectiveResidualTurns(12, 5000), 12, 'a configured horizon wins')
  assert.equal(effectiveResidualTurns(0, 0), 12, 'a fresh session keeps the floor')
  assert.equal(effectiveResidualTurns(0, 40), 20, 'half the observed run')
  assert.equal(effectiveResidualTurns(0, 2000), 32, 'and it is capped')
})
