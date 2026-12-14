import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, Config } from '../lib/index.js'
import { PROTOCOL_SECTION, PROTOCOL_ORDER } from '../lib/seams/zone0.js'
import { CtxStore, INDEX_FILE } from '../lib/core/store.js'

/** Minimal Cordis stand-in: enough surface for the plugin, nothing more. */
function createMock({ withServices = true } = {}) {
  const handlers = new Map()
  const registeredTools = []
  const sections = []
  const disposers = []
  const injections = []
  const services = {}

  const makeTools = () => ({
    register(definition) {
      registeredTools.push(definition)
      return () => {}
    },
  })
  const makeSystemPrompt = () => ({
    section(section) {
      sections.push(section)
      return () => {}
    },
  })

  if (withServices) {
    services.tools = makeTools()
    services.systemPrompt = makeSystemPrompt()
  }

  const ctx = {
    on(name, fn) {
      const list = handlers.get(name) ?? []
      list.push(fn)
      handlers.set(name, list)
      return () => {
        handlers.set(name, (handlers.get(name) ?? []).filter((candidate) => candidate !== fn))
      }
    },
    get(name) {
      return services[name]
    },
    effect(fn) {
      const disposer = fn()
      if (typeof disposer === 'function') disposers.push(disposer)
      return () => {}
    },
    inject(deps, callback) {
      const missing = deps.filter((name) => services[name] === undefined)
      if (missing.length === 0) callback(ctx, undefined)
      else injections.push({ deps, callback })
      return { then() {} }
    },
    /** Simulate a service that mounts after this plugin row. */
    provide(name, service) {
      services[name] = service ?? (name === 'tools' ? makeTools() : makeSystemPrompt())
      for (let index = injections.length - 1; index >= 0; index--) {
        const pending = injections[index]
        if (pending.deps.every((dep) => services[dep] !== undefined)) {
          injections.splice(index, 1)
          pending.callback(ctx, undefined)
        }
      }
    },
    services,
    injections,
  }

  const emit = async (name, ...args) => {
    const results = []
    for (const fn of handlers.get(name) ?? []) results.push(await fn(...args))
    return results
  }
  const dispose = () => {
    for (const disposer of disposers.splice(0)) {
      try {
        disposer()
      } catch {
        // A cleanup failure must not mask a test result.
      }
    }
  }
  return { ctx, emit, registeredTools, sections, dispose }
}

/** A session deliberately without an `append` method: the plugin must never write. */
const session = Object.freeze({ id: 'session-1', seq: 40 })

function cleanup(dir, mock) {
  mock.dispose()
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
}

test('the plugin activates on a public context and registers its seams', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ctxvm-smoke-'))
  const mock = createMock()
  try {
    assert.doesNotThrow(() => apply(mock.ctx, Config({ dbDir: dir })))
    assert.equal(mock.registeredTools.length, 5)
    assert.deepEqual(mock.registeredTools.map((tool) => tool.name).sort(), ['ctx_fold', 'ctx_lod1_preview', 'ctx_lod_probe', 'ctx_recall', 'ctx_summary_test'])
    assert.equal(typeof mock.registeredTools[0].output.render, 'function')
    assert.equal(mock.sections.length, 1)
    assert.equal(mock.sections[0].name, PROTOCOL_SECTION)
    assert.equal(mock.sections[0].order, PROTOCOL_ORDER)
    assert.notEqual(mock.sections[0].complete, true, 'Zone 0 must never claim the whole prompt')
    assert.ok(Buffer.byteLength(mock.sections[0].text, 'utf8') < 2000, 'the protocol note stays small')
  } finally {
    cleanup(dir, mock)
  }
})

test('services that mount later still receive the registrations', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ctxvm-smoke-'))
  const mock = createMock({ withServices: false })
  try {
    apply(mock.ctx, Config({ dbDir: dir }))
    assert.equal(mock.registeredTools.length, 0, 'nothing to register against yet')
    assert.equal(mock.ctx.injections.length, 2, 'tools and systemPrompt are awaited')

    mock.ctx.provide('tools')
    assert.equal(mock.registeredTools.length, 5, 'ctx_recall, ctx_fold and ctx_summary_test activate when tools appears')

    mock.ctx.provide('systemPrompt')
    assert.equal(mock.sections.length, 1, 'Zone 0 activates when systemPrompt appears')
    assert.equal(mock.ctx.injections.length, 0)
  } finally {
    cleanup(dir, mock)
  }
})

test('the protocol note can be disabled by configuration', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ctxvm-smoke-'))
  const mock = createMock()
  try {
    apply(mock.ctx, Config({ dbDir: dir, zone: { protocolNote: false } }))
    assert.equal(mock.sections.length, 0)
    assert.equal(mock.registeredTools.length, 5, 'every tool registers even with the protocol note off')
  } finally {
    cleanup(dir, mock)
  }
})

test('a full turn: usage is anchored, the bulky result is archived, the idle planner runs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ctxvm-smoke-'))
  const mock = createMock()
  try {
    apply(mock.ctx, Config({ dbDir: dir, cadoc: { enabled: true } }))

    await mock.emit('session/event', session, { type: 'turn/start', seq: 10, data: { turn: 1 } })
    await mock.emit('session/event', session, {
      type: 'assistant/message',
      seq: 11,
      data: {
        turn: 1,
        step: 1,
        message: { role: 'assistant', content: [{ type: 'text', text: 'building' }] },
        usage: { inputTokens: 120, cacheReadTokens: 8_800, cacheWriteTokens: 0, outputTokens: 90 },
      },
    })
    await mock.emit('session/event', session, {
      type: 'request/context',
      seq: 12,
      data: { provider: 'deepseek', model: 'deepseek-chat', contextWindow: 128_000 },
    })

    const huge = Array.from({ length: 500 }, (_, index) => `chunk ${index} produced`).join('\n')
    const results = await mock.emit(
      'tools/post-execute',
      { name: 'bash', arguments: { command: 'npm run build' }, agent: { session } },
      { isError: false, content: [{ type: 'text', text: huge }] },
      async () => ({ kind: 'accept' }),
    )
    assert.equal(results.length, 1)
    const decision = results[0]
    assert.equal(decision.kind, 'accept')
    assert.match(decision.content[0].text, /archived bash/)
    assert.ok(decision.content[0].text.length < huge.length / 10)

    await mock.emit('agent/status', { agent: { session }, status: 'idle' })

    assert.ok(existsSync(join(dir, INDEX_FILE)), 'the archive index is created under the configured directory')
  } finally {
    cleanup(dir, mock)
  }
})

test('the plugin is inert when disabled', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ctxvm-smoke-'))
  const mock = createMock()
  try {
    apply(mock.ctx, Config({ dbDir: dir, enabled: false }))
    assert.equal(mock.registeredTools.length, 0)
    assert.equal(mock.sections.length, 0)
    await mock.emit('session/event', session, { type: 'turn/start', seq: 1, data: { turn: 1 } })
  } finally {
    cleanup(dir, mock)
  }
})

test('a real tool/result closes its call, so the idle planner keeps running', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ctxvm-smoke-'))
  const mock = createMock()
  try {
    apply(mock.ctx, Config({ dbDir: dir, cadoc: { enabled: true } }))

    await mock.emit('session/event', session, { type: 'turn/start', seq: 1, data: { turn: 1 } })
    await mock.emit('session/event', session, { type: 'tool/call', seq: 2, data: { turn: 1, step: 1, callId: 'c1', name: 'read', arguments: '{}' } })
    await mock.emit('session/event', session, {
      type: 'tool/result',
      seq: 3,
      data: { turn: 1, step: 1, message: { role: 'tool', toolCallId: 'c1', source: { kind: 'tool', callId: 'c1' }, content: [{ type: 'text', text: 'ok' }] } },
    })
    await mock.emit('session/event', session, { type: 'turn/start', seq: 4, data: { turn: 2 } })
    await mock.emit('session/event', session, { type: 'user/message', seq: 5, data: { role: 'user', content: [{ type: 'text', text: 'next' }] } })

    await mock.emit('agent/status', { agent: { session }, status: 'idle' })

    // If the tool/result had not closed its call, `hasOpenToolCall` would stay
    // true and the planner would return before recording anything.
    const probe = new CtxStore({ dir, sessionId: 'session-1' })
    try {
      assert.ok((probe.stats()['dryrun_evaluations'] ?? 0) >= 1, 'the idle planner must not be locked out')
    } finally {
      probe.close()
    }
  } finally {
    cleanup(dir, mock)
  }
})

test('an agent disposal releases its session state', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ctxvm-smoke-'))
  const mock = createMock()
  try {
    apply(mock.ctx, Config({ dbDir: dir }))
    await mock.emit('session/event', session, { type: 'turn/start', seq: 1, data: { turn: 1 } })
    await mock.emit('agent/disposed', { agent: { session } })
  } finally {
    cleanup(dir, mock)
  }
})
