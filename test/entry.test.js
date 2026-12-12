import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Config } from '../lib/config.js'
import { StoreRegistry } from '../lib/core/store.js'
import { Logger } from '../lib/log.js'
import { transformToolResult } from '../lib/seams/post-execute.js'

const log = new Logger('silent')

function harness(overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ctxvm-entry-'))
  const registry = new StoreRegistry(dir)
  const config = Config({})
  const deps = {
    config,
    registry,
    log,
    headSeqOf: (_sessionId, fallback) => fallback,
    ...overrides,
  }
  return {
    deps,
    registry,
    config,
    cleanup: () => {
      registry.closeAll()
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    },
  }
}

/** The shape DSH really hands a post-execute listener: payload in `result`. */
const result = (text, extra = {}) => ({ isError: false, value: undefined, content: [{ type: 'text', text }], ...extra })

/** `next()` resolves with a bare accept in real DSH; no content. */
const accept = () => ({ kind: 'accept' })

const run = (h, exec, res, decision = accept(), headSeq = 10) => transformToolResult(h.deps, exec, 's1', res, decision, headSeq)

const bigLog = Array.from({ length: 400 }, (_, index) => `step ${index + 1}: compiling`).join('\n')

test('the payload is read from result, not from the decision', () => {
  const h = harness()
  try {
    // This is the regression that made the whole seam dead code: `next()`
    // returns { kind: 'accept' } with no content at all.
    const decision = run(h, { name: 'bash', arguments: { command: 'npm run build' } }, result(bigLog))
    assert.equal(decision.kind, 'accept')
    assert.ok(Array.isArray(decision.content), 'a decision with no content must still be rewritten')
    assert.match(decision.content[0].text, /archived bash/)
    assert.match(decision.content[0].text, /obj:[0-9a-f]{16}/)
    assert.ok(decision.content[0].text.length * 4 < bigLog.length)
    assert.equal(h.registry.get('s1').countObjects(), 1)
  } finally {
    h.cleanup()
  }
})

test('a small result passes through untouched', () => {
  const h = harness()
  try {
    const decision = accept()
    assert.equal(run(h, { name: 'bash', arguments: {} }, result('ok'), decision), decision)
    assert.equal(h.registry.get('s1').countObjects(), 0)
  } finally {
    h.cleanup()
  }
})

test('a first read of a small file is never externalized', () => {
  const h = harness()
  try {
    const text = 'export const MAX_BACKOFF_MS = 4500\n'
    const decision = run(h, { name: 'read', arguments: { path: 'C:/src/retry.ts' } }, result(text))
    assert.equal(decision.content, undefined, 'pass-through leaves the payload to the pipeline')
  } finally {
    h.cleanup()
  }
})

test('reading the same unchanged file again collapses to one line', () => {
  const h = harness()
  try {
    const text = Array.from({ length: 40 }, (_, index) => `export const MAX_BACKOFF_MS_${index} = ${index}`).join('\n')
    const exec = { name: 'read', arguments: { path: 'C:/src/retry.ts' } }
    run(h, exec, result(text), accept(), 12)
    const second = run(h, exec, result(text), accept(), 20)
    assert.match(second.content[0].text, /unchanged: C:\/src\/retry\.ts/)
    assert.match(second.content[0].text, /already in the context above/)
    assert.ok(second.content[0].text.length < text.length)
  } finally {
    h.cleanup()
  }
})

test('a changed file keeps its new bytes', () => {
  const h = harness()
  try {
    const exec = { name: 'read', arguments: { path: 'C:/src/retry.ts' } }
    run(h, exec, result('const a = 1\n'), accept(), 12)
    const changed = Array.from({ length: 10 }, (_, index) => `const a${index} = ${index}`).join('\n')
    const second = run(h, exec, result(changed), accept(), 20)
    assert.match(second.content[0].text, /changed: C:\/src\/retry\.ts/)
    assert.match(second.content[0].text, /const a0 = 0/, 'the new content must survive')
  } finally {
    h.cleanup()
  }
})

test('a changed, bulky file becomes a card that still carries the notice', () => {
  const h = harness()
  try {
    const exec = { name: 'read', arguments: { path: 'C:/src/big.ts' } }
    run(h, exec, result('short\n'), accept(), 12)
    // Above the 20 KB read exemption, so the card path applies.
    const bulky = Array.from({ length: 1_200 }, (_, index) => `line ${index} of a big generated file`).join('\n')
    const second = run(h, exec, result(bulky), accept(), 20)
    assert.match(second.content[0].text, /changed: C:\/src\/big\.ts/)
    assert.match(second.content[0].text, /archived read/)
  } finally {
    h.cleanup()
  }
})

test('an old read outside the active window is returned again in full', () => {
  const h = harness()
  try {
    const exec = { name: 'read', arguments: { path: 'C:/src/retry.ts' } }
    const text = 'const a = 1\n'
    run(h, exec, result(text), accept(), 12)
    const second = run(h, exec, result(text), accept(), 12 + h.config.dedupe.activeWindowEvents + 5)
    assert.equal(second.content, undefined)
  } finally {
    h.cleanup()
  }
})

test('a repeated partial read collapses to a notice', () => {
  const h = harness()
  try {
    const exec = { name: 'read', arguments: { path: 'C:/src/big.ts', offset: 10, limit: 20 } }
    const first = run(h, exec, result('sliced\n'), accept(), 12)
    const second = run(h, exec, result('sliced\n'), accept(), 14)
    assert.equal(first.content, undefined)
    // The same range twice is byte-identical: the model still has it above.
    assert.match(second.content?.[0]?.text ?? '', /unchanged/)
  } finally {
    h.cleanup()
  }
})

test('two different ranges never claim to be unchanged', () => {
  const h = harness()
  try {
    run(h, { name: 'read', arguments: { path: 'C:/src/big.ts', offset: 1, limit: 20 } }, result('same text\n'), accept(), 12)
    const second = run(h, { name: 'read', arguments: { path: 'C:/src/big.ts', offset: 40, limit: 20 } }, result('same text\n'), accept(), 14)
    // Same path, different slice: the ledger key carries the range.
    assert.equal(second.content, undefined)
  } finally {
    h.cleanup()
  }
})

test('a failed read never enters the ledger', () => {
  const h = harness()
  try {
    const exec = { name: 'read', arguments: { path: 'C:/src/missing.ts' } }
    run(h, exec, { isError: true, error: { message: 'ENOENT' }, content: [{ type: 'text', text: 'ENOENT' }] }, accept(), 12)
    assert.equal(h.registry.get('s1').getRead('C:/src/missing.ts'), undefined)
  } finally {
    h.cleanup()
  }
})

test('PTC inner calls and our own tools are never rewritten', () => {
  const h = harness()
  try {
    const ptc = run(h, { name: 'bash', arguments: {}, parent: { callId: 'p1' } }, result(bigLog))
    assert.equal(ptc.content, undefined)
    const recall = run(h, { name: 'ctx_recall', arguments: {} }, result(bigLog))
    assert.equal(recall.content, undefined)
  } finally {
    h.cleanup()
  }
})

test('a decision that replaces value is left alone', () => {
  const h = harness()
  try {
    const decision = { kind: 'accept', value: { custom: true } }
    assert.equal(run(h, { name: 'bash', arguments: {} }, result(bigLog), decision), decision)
  } finally {
    h.cleanup()
  }
})

test('additionalContexts from downstream listeners survive our rewrite', () => {
  const h = harness()
  try {
    const context = { role: 'user', content: [{ type: 'text', text: 'reminder' }], source: { kind: 'tool', label: 'x' } }
    const decision = { kind: 'accept', additionalContexts: [context] }
    const rewritten = run(h, { name: 'bash', arguments: {} }, result(bigLog), decision)
    assert.deepEqual(rewritten.additionalContexts, [context])
    assert.match(rewritten.content[0].text, /archived bash/)
  } finally {
    h.cleanup()
  }
})

test('the normalized result path wins over the raw argument', () => {
  const h = harness()
  try {
    const text = Array.from({ length: 40 }, (_, index) => `x${index}`).join('\n')
    run(h, { name: 'read', arguments: { path: 'C:\\src\\retry.ts' } }, result(text, { value: { path: 'C:/src/retry.ts' } }), accept(), 12)
    const second = run(h, { name: 'read', arguments: { path: 'C:\\src\\retry.ts' } }, result(text, { value: { path: 'C:/src/retry.ts' } }), accept(), 14)
    assert.match(second.content[0].text, /unchanged: C:\/src\/retry\.ts/)
  } finally {
    h.cleanup()
  }
})

test('non-text content is never rewritten', () => {
  const h = harness()
  try {
    const original = { kind: 'accept' }
    const image = { isError: false, content: [{ type: 'image', data: 'AAAA', mimeType: 'image/png' }] }
    assert.equal(run(h, { name: 'read', arguments: { path: 'C:/a.png' } }, image, original), original)
  } finally {
    h.cleanup()
  }
})

test('a broken archive fails open', () => {
  const h = harness({
    registry: {
      get() {
        throw new Error('disk is on fire')
      },
    },
  })
  try {
    const decision = accept()
    assert.equal(run(h, { name: 'bash', arguments: {} }, result(bigLog), decision), decision)
  } finally {
    h.cleanup()
  }
})
