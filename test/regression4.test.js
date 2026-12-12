import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CtxStore } from '../lib/core/store.js'

// Regression: `LIKE ? || '%'` with an empty prefix resolved to the *first*
// object in the archive, and `_` stayed an unescaped single-character wildcard,
// so any session could enumerate another session's archived bytes.
test('object handles refuse wildcard and empty prefixes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ctxvm-prefix-'))
  const store = new CtxStore({ dir, sessionId: 's1' })
  try {
    const record = store.putObject({
      kind: 'tool:read',
      media: 'text/plain',
      body: Buffer.from('secret payload', 'utf8'),
      text: 'secret payload',
    })
    assert.equal(store.getObjectBodyByPrefix(''), undefined, 'an empty prefix must not resolve to the first object')
    assert.equal(store.getObjectBodyByPrefix('_'), undefined, 'a LIKE wildcard must not enumerate objects')
    assert.equal(store.getObjectBodyByPrefix('__'), undefined)
    assert.equal(store.getObjectBodyByPrefix('%'), undefined)
    assert.equal(store.getObjectBodyByPrefix('zz'), undefined, 'non-hex input is not a handle')
    assert.equal(store.getObjectBodyByPrefix(record.hash.slice(0, 8)), undefined, 'a 4-byte prefix is a collision, not a handle')
    const hit = store.getObjectBodyByPrefix(record.hash.slice(0, 16))
    assert.ok(hit !== undefined, 'a real hex prefix still resolves')
    assert.equal(hit.hash, record.hash)
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

// Regression: objects were indexed globally, so `ctx_recall({ query })` in one
// session returned another session's prompts and tool output.
test('full-text search never crosses sessions', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ctxvm-scope-'))
  const a = new CtxStore({ dir, sessionId: 'session-a' })
  const b = new CtxStore({ dir, sessionId: 'session-b' })
  try {
    a.putObject({ kind: 'tool:read', media: 'text/plain', body: Buffer.from('alpha needle', 'utf8'), text: 'alpha needle' })
    assert.ok(a.search('needle').length > 0, 'the owning session still finds its own object')
    assert.equal(b.search('needle').length, 0, 'another session must not see it')
  } finally {
    a.close()
    b.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

// Regression: `objects` is content-addressed, so a second session archiving the
// same bytes got `changes === 0` and never wrote its own FTS row — its own
// archive was unsearchable. `session_objects` records first touch per session.
test('a second session can search bytes the first session already archived', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ctxvm-owner-'))
  const a = new CtxStore({ dir, sessionId: 'session-a' })
  const b = new CtxStore({ dir, sessionId: 'session-b' })
  const payload = { kind: 'tool:read', media: 'text/plain', body: Buffer.from('shared payload', 'utf8'), text: 'shared payload' }
  try {
    a.putObject(payload)
    b.putObject(payload)
    assert.ok(a.search('shared').length > 0, 'the first session indexes it')
    assert.ok(b.search('shared').length > 0, 'the second session indexes the same bytes for itself')
  } finally {
    a.close()
    b.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
