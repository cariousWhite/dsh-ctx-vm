// Show what the summariser used to read versus what it reads now, against a
// live session log. Usage: node scripts/demo-summary-input.mjs <session-dir>
import fs from 'node:fs'
import zlib from 'node:zlib'
import { join } from 'node:path'
import { isSurfaceEligibleType } from '@deepseek-ai/dsh-session'
import { Config } from '../lib/config.js'
import { projectSession } from '../lib/core/project.js'
import { planFoldDraft, renderFoldAggregate } from '../lib/core/fold.js'
import { buildSummaryTranscript } from '../lib/core/transcript.js'

const dir = process.argv[2]
const entry = fs.readdirSync(dir).find((name) => name.endsWith('.jsonl.zstd'))
const buf = fs.readFileSync(join(dir, entry))
const magic = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
const offsets = []
let from = 0
for (;;) {
  const at = buf.indexOf(magic, from)
  if (at < 0) break
  offsets.push(at)
  from = at + 4
}
let text = ''
for (let index = 0; index < offsets.length; index++) {
  const end = index + 1 < offsets.length ? offsets[index + 1] : buf.length
  try {
    text += zlib.zstdDecompressSync(buf.subarray(offsets[index], end)).toString('utf8')
  } catch {
    // ignore truncated frames
  }
}
const raw = []
for (const line of text.split('\n')) {
  if (line.trim() === '') continue
  try {
    raw.push(JSON.parse(line))
  } catch {
    // ignore
  }
}
const events = raw.filter((record) => typeof record.seq === 'number' && isSurfaceEligibleType(record.type)).sort((left, right) => left.seq - right.seq)
const nodes = []
for (const event of events) {
  const op = event.surfaceOp
  if (op === 'append' || op === undefined) {
    nodes.push(event.seq)
    continue
  }
  if (op !== null && typeof op === 'object' && op.op === 'replace') {
    const startIndex = nodes.indexOf(op.startSeq)
    const endIndex = nodes.indexOf(op.endSeq)
    if (startIndex >= 0 && endIndex >= startIndex) nodes.splice(startIndex, endIndex - startIndex + 1, event.seq)
  }
}
const bySeq = new Map(events.map((event) => [event.seq, event]))
const session = {
  id: 'demo',
  surface: { nodes, contentGeneration: 0 },
  eventAt: (seq) => bySeq.get(seq),
}
const config = Config({ dbDir: '.', fold: { apply: true } })
const projection = projectSession(session, { tailTurns: config.zone.tailTurns, retainTokens: config.zone.retainTokens })
const draft = planFoldDraft(session, projection, { maxIndexTokens: config.fold.maxIndexTokens, minNodes: 1 })
if (draft === undefined) {
  console.log('no foldable range in this log')
  process.exit(0)
}

const canon = ['publish.yml', 'OIDC', 'follow-tags', 'EOTP', 'npm publish']
const old = renderFoldAggregate(draft.entries, draft.startSeq, draft.endSeq, 'blk_pending').slice(0, 32_000)
const now = buildSummaryTranscript(session, draft)

const report = (label, text) => {
  const hits = canon.filter((needle) => text.includes(needle))
  console.log(`${label.padEnd(22)} ${String(text.length).padStart(7)} chars | canon ${hits.length}/${canon.length} ${hits.length > 0 ? `(${hits.join(', ')})` : ''}`)
}
console.log(`range: seq ${draft.startSeq}..${draft.endSeq}  entries ${draft.entries.length}  mode ${draft.mode}`)
report('old: directory', old)
report('new: transcript', now)

const show = (label, haystack, needle) => {
  const at = haystack.indexOf(needle)
  if (at < 0) {
    console.log(`\n${label}: "${needle}" NOT PRESENT`)
    return
  }
  const line = haystack.slice(Math.max(0, at - 90), at + 120).replace(/\n/g, ' ⏎ ')
  console.log(`\n${label}: …${line}…`)
}
show('old input', old, 'publish.yml')
show('new input', now, 'publish.yml')
show('new input', now, 'EOTP')
