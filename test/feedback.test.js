/**
 * Pins the behaviour added for the external usage review: an outline on big
 * cards, honest error labelling, session-scoped listings, in-handle grep and
 * the mutually exclusive recall entry points.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CtxStore } from '../lib/core/store.js'
import { recall } from '../lib/seams/tools-recall.js'
import { renderObjectCard } from '../lib/core/card.js'
import { standingStateLine } from '../lib/core/fold.js'

function withStores(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'ctxvm-feedback-'))
  const a = new CtxStore({ dir, sessionId: 's1' })
  const b = new CtxStore({ dir, sessionId: 's2' })
  const registry = { get: (id) => (id === 's2' ? b : a) }
  try {
    return fn({ a, b, registry, dir })
  } finally {
    a.close?.()
    b.close?.()
  }
}

const put = (store, text, kind = 'tool:bash') => store.putObject({ kind, media: 'text/plain', body: Buffer.from(text), text })

test('list shows only this session\'s objects', () => {
  withStores(({ a, b, registry }) => {
    put(a, 'alpha only', 'tool:bash')
    put(b, 'SECRET from the other conversation', 'tool:bash')
    const listed = recall(registry, 's1', { list: true, limit: 10 })
    assert.equal(listed.kind, 'list')
    assert.ok(listed.text.includes('alpha only'))
    assert.ok(!listed.text.includes('SECRET'), 'another session\'s preview must not leak')
  })
})

test('grep finds literal text inside one handle with context', () => {
  withStores(({ a, registry }) => {
    const object = put(a, 'alpha\nbeta needle here\ngamma\ndelta')
    const handle = recall(registry, 's1', { query: 'needle' }).text.match(/obj:[0-9a-f]{16}/)?.[0]
    const hit = recall(registry, 's1', { id: handle ?? `obj:${object.hash.slice(0, 16)}`, grep: 'needle' })
    assert.equal(hit.kind, 'grep')
    assert.ok(hit.text.includes('1 match for "needle"'))
    assert.ok(hit.text.includes('2 | beta needle here'), 'the matching line carries its archive line number')
    assert.ok(hit.text.includes('1 | alpha'), 'context before the match is included')
  })
})

test('recall entry points are mutually exclusive', () => {
  withStores(({ a, registry }) => {
    const object = put(a, 'x')
    assert.equal(recall(registry, 's1', { id: object.hash, query: 'x' }).kind, 'invalid')
    assert.equal(recall(registry, 's1', { grep: 'x' }).kind, 'invalid')
    assert.equal(recall(registry, 's1', {}).kind, 'invalid')
  })
})

test('large documents get an outline and an honest shown ratio', () => {
  const body = []
  for (let line = 1; line <= 200; line++) {
    if (line === 10) body.push('```sh')
    else if (line === 12) body.push('# not a heading')
    else if (line === 13) body.push('```')
    else if (line === 40) body.push('## 新增功能')
    else if (line === 90) body.push('## 问题修复')
    else body.push(`line ${line} content words here`)
  }
  const text = body.join('\n')
  const card = renderObjectCard({ tool: 'web_fetch', argsLabel: 'doc', text, bytes: Buffer.byteLength(text), lines: 200, hash: 'a'.repeat(64) })
  assert.ok(card.includes('outline:'), 'a 200-line document earns an outline')
  assert.ok(card.includes('## 新增功能 40-89'))
  assert.ok(card.includes('## 问题修复 90-200'))
  assert.ok(!card.includes('not a heading'), 'a # inside a fenced block is code, not a heading')
  assert.ok(card.includes('showing 14/200, 7%'))
})

test('small cards stay outline-free', () => {
  const text = Array.from({ length: 20 }, (_, i) => `## section ${i + 1}\nbody ${i + 1}`).join('\n')
  const card = renderObjectCard({ tool: 'web_fetch', argsLabel: 'doc', text, bytes: Buffer.byteLength(text), lines: 40, hash: 'b'.repeat(64) })
  assert.ok(!card.includes('outline:'), 'below the line floor the outline would cost more than it saves')
})

test('the error block states only what it actually knows', () => {
  const text = Array.from({ length: 80 }, (_, i) => (i === 3 ? 'Start-Process : Access is denied' : `line ${i} output`)).join('\n')
  const quiet = renderObjectCard({ tool: 'bash', argsLabel: 'x', text, bytes: Buffer.byteLength(text), lines: 80, hash: 'c'.repeat(64), ok: true })
  assert.ok(quiet.includes('no exit code reported'), 'a successful run carries no marker; the wording must stay neutral')
  assert.ok(!quiet.includes('heuristic'), 'the old wording read as a suspicion')
  assert.ok(!quiet.includes('command exited 0'), 'without an exit code the card must not claim success')
  const failed = renderObjectCard({ tool: 'bash', argsLabel: 'x', text, bytes: Buffer.byteLength(text), lines: 80, hash: 'c'.repeat(64), ok: false })
  assert.ok(failed.includes('tool reported an error'))
})

test('a line-numbered read still gets an outline', () => {
  const body = Array.from({ length: 120 }, (_, i) => (i === 40 ? '## Section A' : i === 80 ? '## Section B' : `text line ${i}`))
  const numbered = body.map((line, i) => `${i + 1}: ${line}`).join('\n')
  const text = `<path>x.md</path>\n<type>file</type>\n<content>\n${numbered}\n</content>`
  const card = renderObjectCard({ tool: 'read', argsLabel: 'x.md', text, bytes: Buffer.byteLength(text), lines: text.split('\n').length, hash: 'g'.repeat(64) })
  assert.ok(card.includes('outline:'), 'the `N: ` prefix must not hide headings from the outline')
  assert.ok(card.includes('## Section A'))
  assert.ok(card.includes('## Section B'))
})

test('structured output is not scanned for error words', () => {
  const text = JSON.stringify({ data: Array.from({ length: 40 }, (_, i) => ({ key: `dsh-error-${i}`, msg: 'failed to locate' })) }, null, 2)
  const card = renderObjectCard({ tool: 'bash', argsLabel: 'x', text, bytes: Buffer.byteLength(text), lines: 60, hash: 'd'.repeat(64) })
  assert.ok(card.includes('shape:'), 'JSON still gets its shape line')
  assert.ok(!card.includes('error-like lines'), 'package names and values are data, not diagnostics')
})

test('a non-zero exit is never called noise', () => {
  const body = Array.from({ length: 60 }, (_, i) => (i === 2 ? 'Access is denied' : `line ${i} output`)).join('\n')
  const text = `${body}\n[exit code: 7]`
  const card = renderObjectCard({ tool: 'bash', argsLabel: 'x', text, bytes: Buffer.byteLength(text), lines: 61, hash: 'h'.repeat(64), ok: true })
  assert.ok(card.includes('command exited 7'), 'the exit code decides, not the host isError flag')
  assert.ok(!card.includes('likely noise'), 'a failed run must not be dismissed as noise')
})

test('a zero exit is marked as noise', () => {
  const body = Array.from({ length: 60 }, (_, i) => (i === 2 ? 'Start-Process : Access is denied' : `line ${i} output`)).join('\n')
  const text = `${body}\n[exit code: 0]`
  const card = renderObjectCard({ tool: 'bash', argsLabel: 'x', text, bytes: Buffer.byteLength(text), lines: 61, hash: 'i'.repeat(64), ok: true })
  assert.ok(card.includes('command exited 0 — likely noise'))
})

test('an outline says how many headings it left out', () => {
  const body = []
  for (let line = 1; line <= 240; line++) {
    body.push(line % 20 === 10 ? `## section ${line}` : `body text ${line}`)
  }
  const text = body.join('\n')
  const card = renderObjectCard({ tool: 'web_fetch', argsLabel: 'doc', text, bytes: Buffer.byteLength(text), lines: 240, hash: 'j'.repeat(64) })
  assert.ok(card.includes('more headings'), 'a truncated outline must not read as the whole structure')
})

test('a read object explains its wrapper offset', () => {
  withStores(({ a, registry }) => {
    const numbered = Array.from({ length: 40 }, (_, i) => `${i + 1}: line ${i + 1}`).join('\n')
    const text = `<path>x</path>\n<type>file</type>\n<content>\n${numbered}\n</content>`
    const object = put(a, text, 'tool:read')
    const page = recall(registry, 's1', { id: `obj:${object.hash.slice(0, 16)}`, offset: 1, limit: 4 })
    assert.ok(page.text.includes('archive line N = file line N-3'), 'the archive offset must be stated, not implied')
  })
})

test('grep and the pager agree on the line count', () => {
  withStores(({ a, registry }) => {
    const body = Array.from({ length: 40 }, (_, i) => (i === 10 ? 'row needle here' : `row ${i}`)).join('\n')
    const object = put(a, `${body}\n`, 'tool:bash')
    const handle = `obj:${object.hash.slice(0, 16)}`
    const pager = recall(registry, 's1', { id: handle, offset: 1, limit: 5 })
    const grep = recall(registry, 's1', { id: handle, grep: 'needle' })
    assert.equal(grep.totalLines, pager.totalLines, 'a trailing newline must not add a phantom line')
  })
})

test('a subagent name is read from tool-call arguments, not just the excerpt', () => {
  const fromDetail = standingStateLine([{ excerpt: 'nothing here', detail: '{"agent":"agy-high"}' }])
  assert.ok(fromDetail?.includes('agy-high'), 'the name lives in the call arguments')
})

test('an absorbed checkpoint hands its agents to the new one', () => {
  const carried = standingStateLine([], ['agy-high'])
  assert.ok(carried?.includes('agy-high'), 'consolidation must not drop standing state')
  assert.equal(standingStateLine([]), undefined)
})
