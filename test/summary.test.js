import test from 'node:test'
import assert from 'node:assert/strict'
import { buildSummaryTranscript, clipAssistant, toolStub } from '../lib/core/transcript.js'
import { atomicBlocks, capSummaryPriority, mergeSummarySections, parseSummarySections } from '../lib/core/checkpoint.js'
import { materializeFold } from '../lib/core/fold.js'

const append = (seq, type, data) => ({ type, seq, time: 0, data })
const user = (seq, text) => append(seq, 'user/message', { id: `m${seq}`, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })
const assistant = (seq, text) =>
  append(seq, 'assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text }] } })
const toolResult = (seq, text) =>
  append(seq, 'tool/result', { turn: 1, step: 1, message: { role: 'tool', toolCallId: 'c', source: { kind: 'tool', callId: 'c' }, content: [{ type: 'text', text }] } })

function source(events) {
  return { eventAt: (seq) => events.find((event) => event.seq === seq) }
}

/** A draft is only read for its entries by the transcript builder. */
function draft(entries) {
  return { entries }
}

const entry = (seq, turn, role, bytes = 1_000) => ({ seq, turn, role, bytes, label: '', excerpt: '', detail: '', files: [], error: false })

test('the transcript keeps the middle of a long message: fences and commands survive', () => {
  const filler = 'reasoning about the design in prose, repeated to push the procedure into the middle\n'
  const message = [
    'Start of the message.',
    filler.repeat(20),
    '```sh',
    'npm version patch && git push --follow-tags',
    '```',
    'A v* tag publishes through .github/workflows/publish.yml.',
    filler.repeat(20),
    'End of the message.',
  ].join('\n')
  const events = [user(1, 'how do we release?'), assistant(2, message)]
  const text = buildSummaryTranscript(source(events), draft([entry(1, 1, 'user'), entry(2, 1, 'assistant', message.length)]))

  assert.match(text, /npm version patch && git push --follow-tags/, 'the command inside the fence is verbatim')
  assert.match(text, /publish\.yml/, 'a path in the middle of the prose is kept')
  assert.ok(text.length < message.length, 'the transcript is still smaller than the original')
})

test('a bare command outside a fence is rescued too', () => {
  const message = `${'x'.repeat(2_500)}\n$ dsh plugin add dsh-ctx-vm\n${'y'.repeat(2_500)}`
  const clipped = clipAssistant(message)
  assert.match(clipped, /dsh plugin add dsh-ctx-vm/)
  assert.match(clipped, /elided/)
})

test('tool output collapses to one line, and errors keep their code', () => {
  const logs = 'compiling...\n'.repeat(500)
  const stub = toolStub(logs, 6_500)
  assert.ok(stub.length < 260, 'six kilobytes of logs collapse to one bounded line')
  assert.match(stub, /\(6500 B\)/)
  assert.match(toolStub('npm error code EOTP one-time password required', 90), /EOTP/)
})

test('the budget elides the oldest droppable blocks, never the newest ones', () => {
  const events = []
  const entries = []
  for (let index = 0; index < 12; index++) {
    events.push(assistant(index * 2, `${'old '.repeat(400)}block ${index}`))
    entries.push(entry(index * 2, 1, 'assistant', 2_000))
  }
  const text = buildSummaryTranscript(source(events), draft(entries), 2_000)
  assert.match(text, /elided/)
  assert.match(text, /block 11/, 'the newest block is always kept')
  assert.ok(text.length <= 2_400, `the budget holds: ${text.length} chars`)
})

test('trimming drops whole sections in damage order: files first, procedures last', () => {
  const summary = [
    '## Procedures & Commands',
    '- `npm version patch && git push --follow-tags`',
    '## Standing State',
    '- subagent agy-high: design review',
    '## Decisions & Constraints',
    '- release through the tag',
    '## Open Work & Errors',
    '- EOTP on a local publish',
    '## Files & Symbols',
    ...Array.from({ length: 20 }, (_value, index) => `- src/file-${index}.ts`),
  ].join('\n')
  const trimmed = capSummaryPriority(summary, 60)
  assert.match(trimmed, /## Procedures & Commands/, 'the procedure survives the tightest budget')
  assert.match(trimmed, /## Standing State/)
  assert.doesNotMatch(trimmed, /## Files & Symbols/, 'the recoverable section goes first')
  assert.match(trimmed, /trimmed to the fold budget/)
})

test('consolidation merges an older six-section summary instead of retelling it', () => {
  const older = [
    '## Standing State',
    '- subagent agy-high: design review',
    '## Constraints & Rejections',
    '- never run npm publish locally (2FA, EOTP)',
    '## Decisions',
    '- release through a v* tag',
    '## Files & Symbols',
    '- .github/workflows/publish.yml',
    '## Errors & Fixes',
    '- EOTP when publishing locally',
    '## Open Work',
    '- configure the trusted publisher',
  ].join('\n')
  const fresh = [
    '## Procedures & Commands',
    '- `npm version patch && git push --follow-tags`',
    '## Files & Symbols',
    '- .github/workflows/publish.yml',
  ].join('\n')
  const merged = mergeSummarySections([older], fresh, 2_000)

  assert.match(merged, /## Procedures & Commands/)
  assert.match(merged, /## Standing State[\s\S]*agy-high/)
  assert.match(merged, /never run npm publish locally/, 'a prohibition outlives consolidation')
  assert.match(merged, /release through a v\* tag/)
  assert.match(merged, /## Open Work & Errors/
  )
  assert.match(merged, /EOTP/, 'the old error keeps its code')
  const files = merged.split('\n').filter((line) => line.includes('publish.yml'))
  assert.equal(files.length, 1, 'the same path is not duplicated')
})

test('three consolidations later the canon is still there', () => {
  let merged = [
    '## Procedures & Commands',
    '- `git push --follow-tags`',
    '## Standing State',
    '- subagent agy-high: design review',
  ].join('\n')
  for (let round = 0; round < 3; round++) {
    merged = mergeSummarySections([merged], `## Open Work & Errors\n- round ${round} finished`, 2_000)
  }
  assert.match(merged, /git push --follow-tags/)
  assert.match(merged, /agy-high/)
  assert.match(merged, /round 2 finished/)
})

test('parsing maps the old titles onto the current five sections', () => {
  const sections = parseSummarySections('## Constraints & Rejections\n- a\n## Errors & Fixes\n- b\n## Open Work\n- c')
  assert.deepEqual(sections.get('Decisions & Constraints'), ['- a'])
  assert.deepEqual(sections.get('Open Work & Errors'), ['- b', '- c'])
})

test('parsing stops at the deterministic footer instead of swallowing it', () => {
  // The footer is appended after the summary by materializeFold. Without a stop
  // it lands in the last section, and every consolidation copies it again.
  const body = [
    '## Fractions: Procedures & Commands',
    '- `npm version patch`',
    '## Files & Symbols',
    '- src/core/fold.ts',
    'standing state (auto): agents=[agy-high]',
    'full per-message index: ctx_recall({ id: "blk_0000" })',
    '- earlier fold (seq 12, 30 msgs) →ctx_recall({ id: "blk_1111" })',
  ].join('\n')
  const sections = parseSummarySections(body)
  const files = sections.get('Files & Symbols') ?? []
  assert.deepEqual(files, ['- src/core/fold.ts'], 'no footer line leaks into a section')
})

test('a summary with no headings is truncated, never passed through', () => {
  const essay = 'no headings here, just a wall of text. '.repeat(400)
  const capped = capSummaryPriority(essay, 100)
  assert.ok(capped.length < essay.length, 'the raw text is not allowed to stay over budget')
  assert.match(capped, /no sections and was truncated/)
})

test('trimming never cuts a fenced block in half', () => {
  const blocks = atomicBlocks(['- first', '```sh', 'npm version patch', 'git push --follow-tags', '```', '- last'])
  assert.equal(blocks.length, 3)
  assert.deepEqual(blocks[1], ['```sh', 'npm version patch', 'git push --follow-tags', '```'])
})

test('a newer checkpoint wins over an older one with the same key', () => {
  // Same command, rewritten note: the key is the command, so only one survives,
  // and it must be the newer wording.
  const oldest = '## Procedures & Commands\n- deploy with `make release` (old note)'
  const newer = '## Procedures & Commands\n- deploy with `make release` (new note)'
  // `older` arrives oldest-first, as absorbed Zone 1 checkpoints do.
  const merged = mergeSummarySections([oldest, newer], '', 2_000)
  assert.match(merged, /new note/, 'the newer wording is the one that survives')
  assert.doesNotMatch(merged, /old note/)
})

test('"none" placeholders never outlive a real entry', () => {
  const merged = mergeSummarySections(['## Open Work & Errors\n- EOTP on a local publish'], '## Open Work & Errors\n- none', 2_000)
  assert.doesNotMatch(merged, /^\s*-\s*none\s*$/m)
  assert.match(merged, /EOTP/)
})

test('procedures accumulate under a cap instead of growing forever', () => {
  const rounds = Array.from({ length: 30 }, (_value, index) => `## Procedures & Commands\n- step ${index} \`make release-${index}\``)
  const merged = mergeSummarySections(rounds, '', 6_000)
  const lines = merged.split('\n').filter((line) => line.startsWith('- step '))
  assert.equal(lines.length, 20, 'the section is capped')
  assert.match(merged, /release-29/, 'the newest entries are the ones kept')
  assert.doesNotMatch(merged, /release-0\b/, 'the oldest are dropped')
})

test('a fold that could not be summarised says so in index mode too', () => {
  // `index` mode keeps every message but only 64 characters of each, so it is
  // not the complete view it looks like.
  const events = [user(1, 'q'), assistant(2, 'a')]
  const plan = materializeFold(
    source(events),
    {
      startSeq: 1,
      endSeq: 2,
      shadowedSeqs: [1, 2],
      nodeCount: 2,
      groups: [1],
      entries: [entry(1, 1, 'user'), entry(2, 1, 'assistant')],
      mode: 'index',
      estimatedTokens: 10,
      absorbedLines: [],
      absorbedTexts: [],
      absorbedBlockIds: [],
      carriedAgents: new Set(),
    },
    () => 'obj:0000000000000000',
    { summaryUnavailable: 'timeout' },
  )
  assert.match(plan.text, /^\[ctx-vm\] summary: unavailable \(timeout\)/)
})

// A receipt states how the briefing went, and it must not infer that from the
// prose label: four states, four different sentences, one closed set.
test('the fold reports the briefing state as a closed set', () => {
  const events = [user(1, 'q'), assistant(2, 'a')]
  const draft = () => ({
    startSeq: 1,
    endSeq: 2,
    shadowedSeqs: [1, 2],
    nodeCount: 2,
    groups: [1],
    entries: [entry(1, 1, 'user'), entry(2, 1, 'assistant')],
    mode: 'index',
    estimatedTokens: 10,
    absorbedLines: [],
    absorbedTexts: [],
    absorbedBlockIds: [],
    carriedAgents: new Set(),
  })
  const cases = [
    [{ summary: 'briefing' }, 'ai', undefined, 'AI 摘要'],
    [{ summary: 'briefing', summaryTruncated: true }, 'ai-truncated', undefined, 'AI 摘要（截断）'],
    [{}, 'directory', undefined, '目录'],
    [{ summaryUnavailable: 'max-tokens' }, 'failed', 'max-tokens', '目录（摘要失败：max-tokens）'],
  ]
  for (const [options, state, failure, label] of cases) {
    const plan = materializeFold(source(events), draft(), () => 'obj:0000000000000000', options)
    assert.equal(plan.summaryState, state, `state for ${JSON.stringify(options)}`)
    assert.equal(plan.summaryFailure, failure, `failure for ${JSON.stringify(options)}`)
    assert.equal(plan.summaryLabel, label, `label for ${JSON.stringify(options)}`)
  }
})
