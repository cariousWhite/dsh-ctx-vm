import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CtxStore } from '../lib/core/store.js'

function withStore(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'ctxvm-gc-'))
  const store = new CtxStore({ dir, sessionId: 'gc' })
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
  // Distinct bodies: the store is content-addressed, so identical bytes collapse
  // into one object and the fixture would never reach the size it claims.
  body: Buffer.from(`object-${index}`.padEnd(1000, 'x')),
  text: `object ${index}`,
})

test('eviction is idle below the high watermark', () => {
  withStore((store) => {
    for (let index = 0; index < 10; index++) store.putObject(object(index))
    const policy = { maxBytes: 100_000, highWatermark: 0.9, lowWatermark: 0.8 }
    // 10 KB against a 100 KB cap: nothing to do.
    assert.deepEqual(store.gc(policy), { evicted: 0, freedBytes: 0, totalBytes: store.archiveBytes() })
    assert.equal(store.countObjects(), 10)
  })
})

test('crossing the high watermark evicts oldest first, down to the low one', () => {
  withStore((store) => {
    const hashes = []
    for (let index = 0; index < 100; index++) hashes.push(store.putObject(object(index)).hash)
    const policy = { maxBytes: 100_000, highWatermark: 0.9, lowWatermark: 0.8 }
    assert.ok(store.archiveBytes() > 90_000, 'the fixture must sit above the high watermark')

    const report = store.gc(policy)
    // 100 KB in, 90% crossed, 80% is the floor: 20 oldest objects go.
    assert.equal(report.evicted, 20)
    assert.equal(store.countObjects(), 80)
    assert.ok(store.archiveBytes() <= 80_000, 'usage must land at or below the low watermark')
    // The survivors are the newest ones, and their bytes are still on disk.
    assert.equal(store.getObject(hashes[0]), undefined, 'the oldest object must be gone from the index')
    assert.equal(store.getObject(hashes[99])?.bytes, 1000, 'the newest object must survive')
  })
})

test('an evicted object loses its file, not just its row', () => {
  withStore((store, dir) => {
    const first = store.putObject(object(0))
    const file = store.objectPath(first.hash)
    assert.ok(existsSync(file), 'the object file exists before eviction')
    for (let index = 1; index < 100; index++) store.putObject(object(index))
    store.gc({ maxBytes: 100_000, highWatermark: 0.9, lowWatermark: 0.8 })
    assert.equal(store.getObject(first.hash), undefined)
    // The row and the bytes must go together: a row without a file is a handle
    // that 404s, and a file without a row is invisible disk.
    assert.equal(existsSync(file), false, 'the evicted object file must be unlinked')
    assert.ok(existsSync(join(dir, 'objects')), 'the objects directory itself stays')
  })
})

test('a zero cap disables eviction entirely', () => {
  withStore((store) => {
    for (let index = 0; index < 20; index++) store.putObject(object(index))
    const report = store.gc({ maxBytes: 0, highWatermark: 0.9, lowWatermark: 0.8 })
    assert.equal(report.evicted, 0)
    assert.equal(store.countObjects(), 20)
  })
})
