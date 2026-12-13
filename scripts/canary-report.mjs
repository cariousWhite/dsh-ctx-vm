// Where does a fact live right now: live context, folded checkpoint, or archive only?
//
// This is the objective half of the precision test. A fact that reports as
// "archive" is invisible to the model until it calls ctx_recall — that is the
// measure of what a fold cost, without asking a model anything.
//
// Usage:
//   node scripts/canary-report.mjs <session-dir> canary-a,canary-b,"multi word"
//   node scripts/canary-report.mjs <session-dir> --file canaries.txt
import fs from 'node:fs'
import zlib from 'node:zlib'
import { join } from 'node:path'
import { isSurfaceEligibleType } from '@deepseek-ai/dsh-session'
import { Config } from '../lib/config.js'
import { projectSession, textOfEvent } from '../lib/core/project.js'

const [dir, ...rest] = process.argv.slice(2)
if (dir === undefined) {
  console.error('usage: node scripts/canary-report.mjs <session-dir> <canary[,canary...] | --file path>')
  process.exit(2)
}

let canaries = []
if (rest[0] === '--file') {
  canaries = fs
    .readFileSync(rest[1], 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'))
} else {
  canaries = rest.join(',').split(',').map((entry) => entry.trim()).filter((entry) => entry.length > 0)
}
if (canaries.length === 0) {
  console.error('no canaries given')
  process.exit(2)
}

const entry = fs.readdirSync(dir).find((name) => name.endsWith('.jsonl.zstd'))
if (entry === undefined) throw new Error(`no session log in ${dir}`)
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
const events = raw
  .filter((record) => typeof record.seq === 'number' && isSurfaceEligibleType(record.type))
  .sort((left, right) => left.seq - right.seq)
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
const session = { id: 'canary', surface: { nodes, contentGeneration: 0 }, eventAt: (seq) => bySeq.get(seq) }
const config = Config({ dbDir: '.', fold: { apply: true } })
const projection = projectSession(session, { tailTurns: config.zone.tailTurns, retainTokens: config.zone.retainTokens })
const snapshot = projection.snapshot

const zoneTokens = { 0: 0, 1: 0, 2: 0, 3: 0 }
for (const node of snapshot.nodes) zoneTokens[node.zone] = (zoneTokens[node.zone] ?? 0) + node.estTokens

/** Text of one node, or '' when the event is gone. */
function nodeText(seq) {
  const event = bySeq.get(seq)
  return event === undefined ? '' : textOfEvent(event).replace(/\s+/g, ' ')
}

const rows = []
for (const canary of canaries) {
  const needle = canary.toLowerCase()
  const hits = { live: [], checkpoint: [], archive: [] }
  const liveSeqs = new Set(snapshot.nodes.filter((node) => node.zone === 2 || node.zone === 3).map((node) => node.seq))
  const checkpointSeqs = new Set(snapshot.nodes.filter((node) => node.zone === 1).map((node) => node.seq))
  for (const event of events) {
    const haystack = textOfEvent(event).toLowerCase()
    if (!haystack.includes(needle)) continue
    if (liveSeqs.has(event.seq)) hits.live.push(event.seq)
    else if (checkpointSeqs.has(event.seq)) hits.checkpoint.push(event.seq)
    else hits.archive.push(event.seq)
  }
  const state =
    hits.live.length > 0 ? 'live' : hits.checkpoint.length > 0 ? 'checkpoint' : hits.archive.length > 0 ? 'ARCHIVE-ONLY' : 'MISSING'
  rows.push({ canary, state, counts: `${hits.live.length}/${hits.checkpoint.length}/${hits.archive.length}`, first: hits.live[0] ?? hits.checkpoint[0] ?? hits.archive[0] })
}

const width = Math.min(48, Math.max(...rows.map((row) => row.canary.length), 6))
console.log(`session ${dir}`)
console.log(`nodes ${snapshot.nodes.length} | tokens z0=${zoneTokens[0]} z1=${zoneTokens[1]} z2=${zoneTokens[2]} z3=${zoneTokens[3]}`)
console.log('')
console.log(`${'canary'.padEnd(width)}  ${'state'.padEnd(13)} live/ckpt/arch  first-seq`)
console.log('-'.repeat(width + 40))
for (const row of rows) {
  const label = row.canary.length > width ? `${row.canary.slice(0, width - 1)}…` : row.canary
  console.log(`${label.padEnd(width)}  ${row.state.padEnd(13)} ${row.counts.padEnd(15)} ${row.first ?? '-'}`)
}
const lost = rows.filter((row) => row.state === 'ARCHIVE-ONLY' || row.state === 'MISSING')
console.log('')
console.log(`in-context: ${rows.length - lost.length}/${rows.length} | only-in-archive: ${lost.filter((row) => row.state === 'ARCHIVE-ONLY').length} | missing entirely: ${lost.filter((row) => row.state === 'MISSING').length}`)
