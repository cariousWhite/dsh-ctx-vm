import test from 'node:test'
import assert from 'node:assert/strict'
import { isCompactorRow, rewriteResolvedConfig, suppressCompaction, SUPPRESSED_PACKAGES } from '../lib/core/gate-config.js'

const preset = (compactorDisabled) => ({
  plugins: [
    { id: 'preset-standard', name: '@deepseek-ai/dsh-agent-preset' },
    {
      id: 'compaction',
      name: 'cordis:group',
      group: true,
      isolate: { compaction: true },
      config: [
        { id: 'compaction-basic', name: '@deepseek-ai/dsh-compaction-basic', ...(compactorDisabled ? { disabled: true } : {}) },
        { id: 'command-compact', name: '@deepseek-ai/dsh-command-compact' },
        { id: 'tool-result-pruner', name: '@deepseek-ai/dsh-compaction-tool-result-pruner' },
      ],
    },
  ],
})

test('an inactive takeover returns the resolved config untouched', () => {
  const resolved = preset(false)
  const outcome = rewriteResolvedConfig(resolved, false)
  assert.equal(outcome.config, resolved, 'the very same object, not a copy')
  assert.equal(outcome.changed, 0)
})

test('a compactor nested inside a preset group is reached', () => {
  const outcome = rewriteResolvedConfig(preset(false), true)
  assert.equal(outcome.changed, 2)
  const rows = outcome.config.plugins
  const group = rows.find((row) => row.id === 'compaction')
  assert.equal(group.config[0].disabled, true, 'compaction-basic stands down')
  assert.equal(group.config[1].disabled, true, 'command-compact stands down')
  assert.equal(group.config[2].disabled, undefined, 'the pruner is not ours to disable')
})

test('the rewrite never mutates the resolved config', () => {
  const resolved = preset(false)
  const before = JSON.stringify(resolved)
  rewriteResolvedConfig(resolved, true)
  assert.equal(JSON.stringify(resolved), before)
})

test('an already-disabled row is counted but not rewritten', () => {
  const result = suppressCompaction(preset(true).plugins)
  assert.equal(result.changed, 1, 'only command-compact is still live')
  assert.equal(result.alreadyDisabled, 1)
})

test('a config without a plugin list is left alone', () => {
  for (const value of [null, 42, 'x', {}, { plugins: 'nope' }]) {
    assert.deepEqual(rewriteResolvedConfig(value, true), { config: value, changed: 0 })
  }
})

test('rows are matched by module name, not by id', () => {
  assert.equal(isCompactorRow({ id: 'whatever', name: SUPPRESSED_PACKAGES[0] }), true)
  assert.equal(isCompactorRow({ id: 'compaction-basic', name: 'some-other-package' }), false)
})

test('nested groups are walked to any depth', () => {
  const deep = {
    plugins: [
      {
        id: 'outer',
        group: true,
        config: [{ id: 'inner', group: true, config: [{ id: 'x', name: '@deepseek-ai/dsh-compaction-basic' }] }],
      },
    ],
  }
  const outcome = rewriteResolvedConfig(deep, true)
  assert.equal(outcome.changed, 1)
  assert.equal(outcome.config.plugins[0].config[0].config[0].disabled, true)
})
