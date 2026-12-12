/**
 * Regressions for the red-team findings: the overflow guard must never touch
 * `runMaintenance` while the agent is running, the recall schema must accept the
 * `status` flag, and a sidecar call must abort instead of waiting out its timer.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Config } from '../lib/config.js'
import { StoreRegistry } from '../lib/core/store.js'
import { Logger } from '../lib/log.js'
import { TrackerRegistry } from '../lib/state.js'
import { installOverflowGuard } from '../lib/seams/fold-runner.js'
import { runSidecar } from '../lib/core/sidecar.js'
import { PARAMETERS } from '../lib/seams/tools-recall.js'

const log = new Logger('silent')

function makeSession() {
  let seq = 0
  const events = []
  const push = (type, data) => events.push({ seq: seq++, type, data })
  push('system/message', { turn: 0, step: 0, message: { role: 'system', content: [{ type: 'text', text: 'sys' }] } })
  push('user/message', { message: { role: 'user', content: [{ type: 'text', text: 'q1' }] } })
  push('assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'read', arguments: '{"path":"a.ts"}' }] } })
  push('tool/result', { turn: 1, step: 1, message: { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'line\n'.repeat(300) }] } })
  push('user/message', { message: { role: 'user', content: [{ type: 'text', text: 'q2' }] } })
  push('assistant/message', { turn: 2, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'a2' }] } })
  push('user/message', { message: { role: 'user', content: [{ type: 'text', text: 'q3' }] } })
  push('assistant/message', { turn: 3, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'a3' }] } })
  push('user/message', { message: { role: 'user', content: [{ type: 'text', text: 'live' }] } })
  const bySeq = new Map(events.map((event) => [event.seq, event]))
  return {
    id: 'overflow',
    surface: { nodes: events.map((event) => event.seq) },
    eventAt: (at) => bySeq.get(at),
    append: () => undefined,
    requestContext: () => ({ provider: 'deepseek', model: 'deepseek-chat', contextWindow: 128000 }),
  }
}

test('the overflow guard folds without ever calling runMaintenance', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ctxvm-overflow-'))
  const registry = new StoreRegistry(dir)
  const trackers = new TrackerRegistry()
  const config = Config({ dbDir: dir, fold: { apply: true, minMessages: 2 }, zone: { tailTurns: 2, retainTokens: 0 } })
  const deps = { config, registry, trackers, log }
  let captured
  const ctx = { on: (_name, handler) => ((captured = handler), () => {}) }
  try {
    installOverflowGuard(ctx, deps)
    let maintenanceCalled = false
    const agent = {
      session: makeSession(),
      runMaintenance: () => {
        maintenanceCalled = true
        throw new Error('agent is already running')
      },
    }
    let nextCalled = false
    const result = await captured({ agent, failure: { code: 'CONTEXT_WINDOW_EXCEEDED' } }, () => ((nextCalled = true), undefined))
    assert.equal(maintenanceCalled, false, 'runMaintenance must never be called from request-error')
    assert.equal(nextCalled, false, 'the error is consumed, not passed on')
    assert.deepEqual(result, { kind: 'retry' })
    assert.equal(registry.get('overflow').stats()['folds_forced'], 1)
  } finally {
    registry.closeAll()
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('the recall schema accepts the status flag', () => {
  const properties = PARAMETERS.properties
  assert.ok(properties.status !== undefined, 'status must be declared: additionalProperties is false')
  assert.equal(properties.status.type, 'boolean')
})

test('a sidecar call returns immediately when its parent signal is already aborted', async () => {
  const controller = new AbortController()
  controller.abort()
  const started = Date.now()
  const llm = {
    async *stream() {
      await new Promise((resolve) => setTimeout(resolve, 5_000))
      yield { type: 'text-delta', text: 'never' }
    },
  }
  const result = await runSidecar(llm, { messages: [] }, 15_000, controller.signal)
  assert.equal(result.ok, false)
  assert.ok(Date.now() - started < 1_000, 'an aborted parent must short-circuit the deadline')
})
