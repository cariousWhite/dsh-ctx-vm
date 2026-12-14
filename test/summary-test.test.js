// The prompt test tool exists because a briefing is a paid model call whose
// output every later turn reads. These tests pin the judgement, not the prose:
// each check must fail on the exact defect it names, and must not fail on a card
// that is simply terse.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkSummary, canariesOf, verdict } from '../lib/core/summary-checks.js'
import { PROMPT_VARIANTS, resolveVariant } from '../lib/core/prompt-variants.js'
import { loadVariantFiles, parseVariantFile, resolveAnyVariant } from '../lib/core/prompt-files.js'
import { installSummaryTestTool } from '../lib/seams/tools-summary-test.js'

const V2 = resolveVariant('v2')

const GOOD = `## What Happened
- 用户报"折页后看不到提示"，定位到 \`surface.d.ts\` 的 replace 语义，修 \`01afdad\`。
- 回执补 \`source.summary\`，修 \`9700c60\`。

## Standing State
- 通道分工：checkpoint 走 \`replace\`，回执走 \`command/run\`+\`command/done\`。

## Procedures & Commands
- \`tsc -p tsconfig.json\` 构建；\`node --test test/\` 测试。
- 回执禁止带 \`surfaceOp\`，带了退回注入面板。

## Decisions & Constraints
- 回执走命令通道，不用 \`user/message\`。

## Open Work
- 待验证：重启后回执是否渲染成一行 \`/ctx-fold ✓\`。`

const TRANSCRIPT = 'README 说打 `git push --follow-tags` 触发 v* 发布，workflow 在 .github/workflows/publish.yml，本地 npm publish 会撞 EOTP。'
// The canary set is whatever the transcript contains, so a card can only pass
// the canary check against a transcript whose anchors it actually keeps.
const PLAIN_TRANSCRIPT = '构建用 `tsc -p tsconfig.json`，测试用 `node --test test/`。'

test('a terse card with every fact passes', () => {
  const results = checkSummary(GOOD, { sections: V2.sections, hardCapTokens: 800, transcript: PLAIN_TRANSCRIPT })
  assert.equal(verdict(results), 'PASS', results.map((r) => `${r.id}: ${r.detail}`).join('\n'))
})

test('the cap is enforced against the tokens the card actually costs', () => {
  const bloated = `${GOOD}\n${'## Open Work\n- 填充'.padEnd(4000, '字')}`
  const results = checkSummary(bloated, { sections: V2.sections, hardCapTokens: 800, transcript: TRANSCRIPT })
  const cap = results.find((r) => r.id === 'cap')
  assert.equal(cap?.ok, false)
  assert.match(cap?.detail ?? '', /ceiling 800/)
})

test('a missing section fails, and an unexpected one fails too', () => {
  const noOpen = GOOD.replace(/## Open Work[\s\S]*$/, '')
  const missing = checkSummary(noOpen, { sections: V2.sections, hardCapTokens: 800, transcript: TRANSCRIPT })
  assert.equal(missing.find((r) => r.id === 'sections')?.ok, false)
  assert.match(missing.find((r) => r.id === 'sections')?.detail ?? '', /missing: Open Work/)

  const extra = `${GOOD}\n\n## Files & Symbols\n- src/index.ts`
  const unknown = checkSummary(extra, { sections: V2.sections, hardCapTokens: 800, transcript: TRANSCRIPT })
  assert.equal(unknown.find((r) => r.id === 'sections')?.ok, false)
  assert.match(unknown.find((r) => r.id === 'sections')?.detail ?? '', /unexpected: Files & Symbols/)
})

test('a card without a main line fails: that is the empty card this exists to catch', () => {
  const hollow = GOOD.replace(/## What Happened[\s\S]*?\n\n/, '## What Happened\n- 少量调整。\n\n')
  const results = checkSummary(hollow, { sections: V2.sections, hardCapTokens: 800, transcript: TRANSCRIPT })
  assert.equal(results.find((r) => r.id === 'mainline')?.ok, false)
})

test('per-turn constants repeated back fail unless the card says they changed', () => {
  const echo = GOOD.replace('## Standing State\n', '## Standing State\n- 工作目录 `D:\\Development\\AI\\dsh-ctx-vm`，时区 Asia/Shanghai。\n')
  const results = checkSummary(echo, {
    sections: V2.sections,
    hardCapTokens: 800,
    transcript: TRANSCRIPT,
    envEcho: ['D:\\Development\\AI\\dsh-ctx-vm', 'Asia/Shanghai'],
  })
  assert.equal(results.find((r) => r.id === 'env-echo')?.ok, false)

  const changed = echo.replace('工作目录', '工作目录改为')
  const allowed = checkSummary(changed, {
    sections: V2.sections,
    hardCapTokens: 800,
    transcript: TRANSCRIPT,
    envEcho: ['D:\\Development\\AI\\dsh-ctx-vm', 'Asia/Shanghai'],
  })
  assert.equal(allowed.find((r) => r.id === 'env-echo')?.ok, true)
})

test('filler and already-fixed errors are both rejected', () => {
  const filler = GOOD.replace('- 待验证：重启后回执是否渲染成一行 `/ctx-fold ✓`。', '- 修复了若干测试失败，优化了部分逻辑。')
  const results = checkSummary(filler, { sections: V2.sections, hardCapTokens: 800, transcript: TRANSCRIPT })
  assert.equal(results.find((r) => r.id === 'filler')?.ok, false)

  const fixed = GOOD.replace('- 待验证：重启后回执是否渲染成一行 `/ctx-fold ✓`。', '- `EOTP` 报错已修复并通过测试。')
  const fixedResults = checkSummary(fixed, { sections: V2.sections, hardCapTokens: 800, transcript: TRANSCRIPT })
  assert.equal(fixedResults.find((r) => r.id === 'fixed-in-open')?.ok, false)
})

test('a volatile fact needs its moment', () => {
  const undated = `${GOOD}\n- HEAD 1c7f706，测试 214 条。`
  const results = checkSummary(undated, { sections: V2.sections, hardCapTokens: 800, transcript: TRANSCRIPT })
  assert.equal(results.find((r) => r.id === 'as-of')?.ok, false)

  const dated = `${GOOD}\n- 当时 HEAD 1c7f706，测试 214 条。`
  const datedResults = checkSummary(dated, { sections: V2.sections, hardCapTokens: 800, transcript: TRANSCRIPT })
  assert.equal(datedResults.find((r) => r.id === 'as-of')?.ok, true)
})

test('canaries are mined from the transcript and their loss is named', () => {
  const canaries = canariesOf(TRANSCRIPT)
  assert.ok(canaries.includes('.github/workflows/publish.yml'), `mined: ${canaries.join(', ')}`)
  assert.ok(canaries.includes('EOTP'), `mined: ${canaries.join(', ')}`)

  const results = checkSummary(GOOD, { sections: V2.sections, hardCapTokens: 800, transcript: TRANSCRIPT })
  const lost = results.find((r) => r.id === 'canaries')
  assert.equal(lost?.ok, false, 'the fixture card drops the release workflow, so this must fail')
  assert.match(lost?.detail ?? '', /lost/)
})

test('anchor density separates facts from prose', () => {
  const prose = GOOD.replace(/`[^`]+`/g, '某处').replace(/\b\d{2,}\b/g, '若干')
  const results = checkSummary(prose, { sections: V2.sections, hardCapTokens: 800, transcript: TRANSCRIPT })
  assert.equal(results.find((r) => r.id === 'anchors')?.ok, false)
})

test('variants declare the contract their prompt asks for', () => {
  assert.deepEqual(PROMPT_VARIANTS.map((v) => v.id), ['v2', 'v1'])
  assert.deepEqual([...V2.sections], ['What Happened', 'Standing State', 'Procedures & Commands', 'Decisions & Constraints', 'Open Work'])
  const v2 = V2.instruction()
  for (const section of V2.sections) assert.match(v2, new RegExp(`^## ${section.replace(/&/g, '\\&')}`, 'm'))
  assert.match(v2, /450-700 tokens/)
  assert.throws(() => resolveVariant('nope'), /unknown prompt variant/)
  // The shipped prompt is still selectable, so a regression is comparable.
  assert.match(resolveVariant('v1').instruction(), /What Happened/)
})

test('the tool registers without touching a session', () => {
  const registered = []
  const ctx = { get: (name) => (name === 'tools' ? { register: (spec) => (registered.push(spec), () => {}) } : undefined) }
  installSummaryTestTool(ctx, { log: { info() {}, debug() {}, error() {}, warn() {} } })
  assert.equal(registered.length, 1)
  const spec = registered[0]
  assert.equal(spec.name, 'ctx_summary_test')
  assert.equal(spec.parameters.properties.variant.type, 'string')
  assert.match(spec.description, /Nothing is committed/)
  assert.equal(typeof spec.execute, 'function')
})

// The loop is "edit a file, run the tool". If a variant needed a rebuild, the
// process holding the transcript would be the one being restarted, which is both
// slow and destructive.
test('a variant file carries its own contract', () => {
  const text = [
    '---',
    'id: v9',
    'title: two sections',
    'sections: What Happened, Open Work',
    'aim: 100-200',
    'cap: 250',
    '---',
    'You are a test.',
    '## What Happened',
  ].join('\n')
  const variant = parseVariantFile(text, 'ignored')
  assert.equal(variant?.id, 'v9')
  assert.equal(variant?.title, 'two sections')
  assert.deepEqual(variant?.sections, ['What Happened', 'Open Work'])
  assert.deepEqual(variant?.aimTokens, [100, 200])
  assert.equal(variant?.hardCapTokens, 250)
  assert.match(variant?.instruction() ?? '', /^You are a test\./)
  // A file without front matter is not a variant, and must not crash the loader.
  assert.equal(parseVariantFile('just prose', 'x'), undefined)
})

test('the file set is read at call time, with the compiled set as fallback', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ctxvm-prompts-'))
  try {
    writeFileSync(join(dir, 'a.md'), ['---', 'id: va', 'sections: What Happened', 'cap: 100', '---', 'body'].join('\n'))
    writeFileSync(join(dir, 'b.md'), 'not a variant')
    const files = loadVariantFiles(dir)
    assert.deepEqual(files.map((variant) => variant.id), ['va'])
    assert.equal(resolveAnyVariant(undefined, dir).id, 'va')
    // An id that only exists in the compiled set still resolves.
    assert.equal(resolveAnyVariant('v2', dir).id, 'v2')
    assert.throws(() => resolveAnyVariant('nope', dir), /unknown prompt variant/)
    // A missing directory falls back to the compiled variants.
    assert.ok(loadVariantFiles(join(dir, 'missing')).length === 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
