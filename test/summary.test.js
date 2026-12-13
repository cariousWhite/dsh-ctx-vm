import test from 'node:test'
import assert from 'node:assert/strict'
import { buildSummaryTranscript, clipAssistant, toolStub } from '../lib/core/transcript.js'
import { capSummaryPriority, mergeSummarySections, parseSummarySections } from '../lib/core/checkpoint.js'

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
  assert.match(text, /chars elided/)
  assert.match(text, /block 11/, 'the newest block is always kept')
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
