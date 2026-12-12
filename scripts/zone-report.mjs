// Zone report for one live session log: where the resident tokens actually sit.
// Usage: node scripts/zone-report.mjs <session-dir>
import fs from 'node:fs'
import zlib from 'node:zlib'
import { join } from 'node:path'
import { isSurfaceEligibleType } from '@deepseek-ai/dsh-session'
import { projectSession } from '../lib/core/project.js'

const dir = process.argv[2]
const entry = fs.readdirSync(dir).find((name) => name.endsWith('.jsonl.zstd'))
if (entry === undefined) throw new Error('no session log')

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
    // ignore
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

// The log starts with a header record and may be a resumed seed whose first
// event is not seq 0. Fold the surface here with the same splice semantics as
// `SurfaceManager` — no renumbering, so `sourceEventSeqs` stays untouched.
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
    if (startIndex < 0 || endIndex < startIndex) continue
    nodes.splice(startIndex, endIndex - startIndex + 1, event.seq)
  }
}

const folded = { nodes, replacements: [] }
const bySeq = new Map(events.map((event) => [event.seq, event]))
const source = {
  surface: { nodes: folded.nodes, contentGeneration: folded.replacements.length },
  eventAt: (seq) => bySeq.get(seq),
  requestHeader: () => ({ tools: [] }),
}
const projection = projectSession(source, { tailTurns: 2 })

const totals = { 0: { nodes: 0, tokens: 0 }, 1: { nodes: 0, tokens: 0 }, 2: { nodes: 0, tokens: 0 }, 3: { nodes: 0, tokens: 0 } }
for (const node of projection.snapshot.nodes) {
  totals[node.zone].nodes += 1
  totals[node.zone].tokens += node.estTokens
}
console.log('surface nodes:', projection.snapshot.nodes.length, '| replacements:', folded.replacements.length)
for (const zone of [0, 1, 2, 3]) {
  console.log(`zone ${zone}: nodes=${totals[zone].nodes} estTokens=${totals[zone].tokens}`)
}
const zone2 = projection.snapshot.nodes.filter((node) => node.zone === 2)
console.log('zone2 seq range:', zone2.length === 0 ? 'EMPTY' : `${zone2[0].seq}..${zone2[zone2.length - 1].seq}`)
console.log('tailStartSeq:', projection.tailStartSeq, 'tailNodes:', projection.tailNodes)
console.log('open tool call:', projection.snapshot.hasOpenToolCall)
const biggest = [...projection.snapshot.nodes].sort((left, right) => right.estTokens - left.estTokens).slice(0, 5)
for (const node of biggest) console.log(`  biggest node seq=${node.seq} zone=${node.zone} estTokens=${node.estTokens}`)
