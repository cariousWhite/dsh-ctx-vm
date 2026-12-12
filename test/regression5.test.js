import test from 'node:test'
import assert from 'node:assert/strict'
import { Config, liveConfig } from '../lib/config.js'

// `.volatile()` makes the schema's output type `Volatile<T>`, which would leak
// `{ get }` objects into every caller. `Config()` is proxied so the plain
// `CtxVmConfig` shape is preserved — the settings form still sees the schema.
test('the config factory hands back plain values, not volatile nodes', () => {
  const config = Config({})
  assert.equal(typeof config.objectify.minBytes, 'number')
  assert.equal(config.objectify.minBytes, 4096)
  assert.equal(config.fold.apply, false)
  assert.equal(config.cadoc.minBatchTokens, 20_000)
  assert.equal(config.zone.tailTurns, 2)
  assert.equal(typeof config.logging, 'string')
})

test('a volatile field is re-read on every access, so a settings change applies', () => {
  let minBytes = 4096
  const node = { get: () => minBytes }
  const config = liveConfig({ objectify: { minBytes: node, headLines: 8 } })

  assert.equal(config.objectify.minBytes, 4096)
  minBytes = 8192
  assert.equal(config.objectify.minBytes, 8192, 'the getter runs at access time')
  assert.equal(config.objectify.headLines, 8, 'plain values pass through unchanged')
})

test('a nested volatile field is unwrapped too', () => {
  let ratio = 0.45
  const config = liveConfig({ cadoc: { contextWindowRatio: { get: () => ratio }, residualTurns: 12 } })
  assert.equal(config.cadoc.contextWindowRatio, 0.45)
  ratio = 0.3
  assert.equal(config.cadoc.contextWindowRatio, 0.3)
})
