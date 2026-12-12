// Live-configuration paths: a settings write must reach the running plugin
// without a restart. Two links carry it — `liveConfig` unwraps a volatile node
// on every property access, and `Logger` resolves its level on every call.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { liveConfig } from '../lib/config.js'
import { Logger } from '../lib/log.js'

/** A schemastery volatile node: a stable object whose `get()` follows the write. */
const volatile = (initial) => {
  let current = initial
  return { node: { get: () => current }, set: (next) => { current = next } }
}

test('liveConfig unwraps a volatile node on every access', () => {
  const tail = volatile(2)
  const live = liveConfig({ zone: { tailTurns: tail.node, retainTokens: 32000 } })

  assert.equal(live.zone.tailTurns, 2)
  tail.set(5)
  assert.equal(live.zone.tailTurns, 5, 'the same config object must report the new value')
  tail.set(9)
  assert.equal(live.zone.tailTurns, 9, 'reads keep following the node')
})

test('liveConfig leaves plain objects untouched', () => {
  const raw = { zone: { tailTurns: 2, retainTokens: 32000 }, logging: 'error' }
  const live = liveConfig(raw)
  assert.equal(live.zone.tailTurns, 2)
  assert.equal(live.logging, 'error')
})

test('Logger resolves its level on every call', () => {
  const level = volatile('error')
  const log = new Logger(() => level.node.get())

  assert.equal(log.enabled('debug'), false)
  assert.equal(log.enabled('info'), false)
  assert.equal(log.enabled('error'), true)

  level.set('debug')
  assert.equal(log.enabled('debug'), true, 'a settings change applies to the existing logger')
  assert.equal(log.enabled('info'), true)

  level.set('silent')
  assert.equal(log.enabled('error'), false, 'silent disables even errors')
})

test('a Logger over liveConfig follows the configuration object', () => {
  const logging = volatile('error')
  const live = liveConfig({ logging: logging.node })
  const log = new Logger(() => live.logging)

  assert.equal(log.enabled('info'), false)
  logging.set('info')
  assert.equal(log.enabled('info'), true)
})

test('Logger still accepts a plain string level', () => {
  assert.equal(new Logger('debug').enabled('debug'), true)
  assert.equal(new Logger('error').enabled('debug'), false)
  assert.equal(new Logger('nonsense').enabled('error'), true, 'an unknown level falls back to error')
})
