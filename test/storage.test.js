import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { CtxStore, INDEX_FILE, OBJECT_DIR, objectRelativePath } from '../lib/core/store.js'

function withStore(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'ctxvm-store-'))
  const store = new CtxStore({ dir, sessionId: 'session-a' })
  try {
    return fn(store, dir)
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
}

const awkward = 'line one\nline two — ünïcode ✅\n\ttabbed\nMAX_BACKOFF_MS = 4500\n'

test('objects round-trip byte-for-byte', () => {
  withStore((store) => {
    const body = Buffer.from(awkward, 'utf8')
    const record = store.putObject({ kind: 'tool:bash', media: 'text/plain', body, text: awkward })
    const restored = store.getObjectBody(record.hash)
    assert.ok(restored !== undefined)
    assert.equal(Buffer.compare(restored, body), 0, 'restored bytes must equal the original bytes')
    assert.equal(record.bytes, body.byteLength)
    assert.equal(record.lines, 4, 'wc -l semantics: a trailing newline terminates the last line')
  })
})

test('object bytes live in a two-level sidecar, not in SQLite', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ctxvm-sidecar-'))
  const store = new CtxStore({ dir, sessionId: 'session-a' })
  try {
    const body = Buffer.from('sidecar payload', 'utf8')
    const record = store.putObject({ kind: 'tool:bash', media: 'text/plain', body, text: 'sidecar payload' })

    const sidecar = join(dir, objectRelativePath(record.hash))
    assert.ok(sidecar.includes(join(OBJECT_DIR, record.hash.slice(0, 2))), 'two-level bucket by hash prefix')
    assert.ok(existsSync(sidecar), 'the bytes are on disk')
    assert.equal(Buffer.compare(store.getObjectBody(record.hash), body), 0)

    const bucket = readdirSync(join(dir, OBJECT_DIR, record.hash.slice(0, 2)))
    assert.deepEqual(bucket, [`${record.hash}.bin`], 'no temporary file survives the atomic write')

    const db = new DatabaseSync(join(dir, INDEX_FILE))
    const columns = db.prepare('PRAGMA table_info(objects)').all().map((column) => column.name)
    db.close()
    assert.ok(!columns.includes('body'), 'the index must not carry object bytes')
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('a legacy body column is migrated into sidecar files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ctxvm-migrate-'))
  const hash = 'a'.repeat(64)
  const legacy = new DatabaseSync(join(dir, INDEX_FILE))
  legacy.exec(`CREATE TABLE objects (hash TEXT PRIMARY KEY, bytes INTEGER NOT NULL, lines INTEGER NOT NULL, kind TEXT NOT NULL, media TEXT NOT NULL, body BLOB NOT NULL, created_at INTEGER NOT NULL)`)
  legacy.prepare('INSERT INTO objects VALUES(?, ?, ?, ?, ?, ?, ?)').run(hash, 7, 1, 'tool:bash', 'text/plain', Buffer.from('legacy!'), Date.now())
  legacy.close()

  const store = new CtxStore({ dir, sessionId: 'session-a' })
  try {
    assert.equal(store.getObjectBody(hash)?.toString('utf8'), 'legacy!')
    assert.ok(existsSync(join(dir, objectRelativePath(hash))))
    assert.equal(store.getObject(hash)?.kind, 'tool:bash', 'metadata rows must survive the migration')
    assert.equal(store.countObjects(), 1)
    const db = new DatabaseSync(join(dir, INDEX_FILE))
    const columns = db.prepare('PRAGMA table_info(objects)').all().map((column) => column.name)
    db.close()
    assert.ok(!columns.includes('body'))
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('archiving the same bytes twice keeps one object', () => {
  withStore((store) => {
    const body = Buffer.from('same', 'utf8')
    const first = store.putObject({ kind: 'tool:bash', media: 'text/plain', body, text: 'same' })
    const second = store.putObject({ kind: 'tool:bash', media: 'text/plain', body, text: 'same' })
    assert.equal(first.hash, second.hash)
    assert.equal(store.countObjects(), 1)
  })
})

test('handles resolve by their 16-character prefix', () => {
  withStore((store) => {
    const body = Buffer.from('prefixed payload', 'utf8')
    const record = store.putObject({ kind: 'tool:bash', media: 'text/plain', body, text: 'prefixed payload' })
    const found = store.getObjectBodyByPrefix(record.hash.slice(0, 16))
    assert.ok(found !== undefined)
    assert.equal(found.hash, record.hash)
    assert.equal(found.body.toString('utf8'), 'prefixed payload')
  })
})

test('lineage survives a T1 -> T2 merge and expands recursively', () => {
  withStore((store) => {
    const t1a = store.putBlock({ tier: 1, text: 'phase a', members: [{ kind: 'seq', value: '3' }, { kind: 'object', value: 'hash-a' }] })
    const t1b = store.putBlock({ tier: 1, text: 'phase b', members: [{ kind: 'seq', value: '4' }, { kind: 'object', value: 'hash-b' }] })
    const t2 = store.putBlock({
      tier: 2,
      text: 'phases a+b',
      members: [
        { kind: 'block', value: t1a.id },
        { kind: 'block', value: t1b.id },
      ],
    })
    assert.deepEqual(store.expandBlock(t2.id), { seqs: [3, 4], objects: ['hash-a', 'hash-b'] })
    store.markMerged([t1a.id, t1b.id], t2.id)
    assert.deepEqual(store.listBlocks().map((block) => block.id), [t2.id], 'merged T1 blocks leave the live ledger')
    assert.deepEqual(store.expandBlock(t2.id).objects, ['hash-a', 'hash-b'], 'the merge keeps full lineage')
  })
})

test('FTS5 finds code symbols across camelCase and snake_case', () => {
  withStore((store) => {
    assert.equal(store.ftsEnabled, true, 'this runtime must provide FTS5')
    store.putObject({ kind: 'tool:bash', media: 'text/plain', body: Buffer.from(awkward, 'utf8'), text: awkward })
    assert.ok(store.search('BACKOFF').length > 0, 'BACKOFF must recall MAX_BACKOFF_MS')
    assert.ok(store.search('MAX_BACKOFF_MS').length > 0)
    assert.ok(store.search('ünïcode').length > 0)
  })
})

test('hostile FTS syntax never throws', () => {
  withStore((store) => {
    store.putObject({ kind: 'tool:bash', media: 'text/plain', body: Buffer.from('x', 'utf8'), text: 'x' })
    for (const query of ['foo-bar: "OR (', '***', '""', 'NEAR(', '中文查询']) {
      assert.doesNotThrow(() => store.search(query))
    }
  })
})

test('the read ledger is per session', () => {
  withStore((store, dir) => {
    store.setRead('C:/a.ts', 'hash1', 42, 100)
    assert.deepEqual(store.getRead('C:/a.ts'), { contentHash: 'hash1', eventSeq: 42, bytes: 100, handle: undefined })
    const other = new CtxStore({ dir, sessionId: 'session-b' })
    try {
      assert.equal(other.getRead('C:/a.ts'), undefined, 'another session must not inherit the ledger')
    } finally {
      other.close()
    }
  })
})

test('a forked child can resolve an object archived by its parent', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ctxvm-fork-'))
  const parent = new CtxStore({ dir, sessionId: 'parent' })
  const child = new CtxStore({ dir, sessionId: 'child' })
  try {
    const body = Buffer.from('parent payload', 'utf8')
    const record = parent.putObject({ kind: 'tool:read', media: 'text/plain', body, text: 'parent payload' })
    const found = child.getObjectBody(record.hash)
    assert.ok(found !== undefined, 'content-addressed objects must be visible to every session')
    assert.equal(Buffer.compare(found, body), 0)
    // Fork inheritance is by handle, not by index: a full-text hit would let any
    // session read another session's prompts and tool output by searching for a
    // word. Bytes are shared; the search index is per session.
    assert.equal(child.search('parent payload').length, 0, 'full-text search stays inside its session')
  } finally {
    parent.close()
    child.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('data survives closing and reopening the archive', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ctxvm-reopen-'))
  const body = Buffer.from(awkward, 'utf8')
  const first = new CtxStore({ dir, sessionId: 'session-a' })
  const record = first.putObject({ kind: 'tool:bash', media: 'text/plain', body, text: awkward })
  const block = first.putBlock({ tier: 1, text: 'frozen', members: [{ kind: 'object', value: record.hash }] })
  first.close()

  const second = new CtxStore({ dir, sessionId: 'session-a' })
  try {
    assert.equal(second.getObjectBody(record.hash)?.toString('utf8'), awkward)
    assert.equal(second.getBlock(block.id)?.text, 'frozen')
    assert.ok(second.getBlock(block.id).members.some((member) => member.kind === 'object' && member.value === record.hash))
    assert.ok(INDEX_FILE.length > 0)
  } finally {
    second.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
