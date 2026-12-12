// Per-request usage report for one session log: the triples AGY asked for,
// plus any ctx-vm checkpoint the plugin appended.
// Usage: node scripts/usage-report.mjs <session-dir-or-file>
import fs from 'node:fs'
import zlib from 'node:zlib'
import { join } from 'node:path'

const target = process.argv[2]
if (!target) {
  console.error('usage: node usage-report.mjs <session-dir | session.v4.jsonl.zstd>')
  process.exit(2)
}
const file = fs.statSync(target).isDirectory() ? findLog(target) : target
if (file === undefined) {
  console.error('no session log found')
  process.exit(2)
}

function findLog(dir) {
  for (const entry of fs.readdirSync(dir)) {
    if (entry.endsWith('.jsonl.zstd')) return join(dir, entry)
  }
  return undefined
}

const buf = fs.readFileSync(file)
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
    // skip a frame that cannot be decoded
  }
}

const rows = []
let checkpoints = 0
for (const line of text.split('\n')) {
  if (line.trim() === '') continue
  let record
  try {
    record = JSON.parse(line)
  } catch {
    continue
  }
  if (record.type === 'assistant/message' && record.data?.usage !== undefined) {
    const u = record.data.usage
    const cacheRead = u.cacheReadTokens ?? 0
    const input = u.inputTokens ?? 0
    const cacheWrite = u.cacheWriteTokens ?? 0
    const total = input + cacheRead + cacheWrite
    rows.push({
      seq: record.seq,
      turn: record.data.turn,
      step: record.data.step,
      input,
      cacheRead,
      cacheWrite,
      output: u.outputTokens ?? 0,
      total,
      hit: total === 0 ? 0 : cacheRead / total,
    })
  }
  if (record.type === 'user/message' && record.data?.source?.kind === 'ctxvm-checkpoint') checkpoints += 1
}

console.log(`log: ${file}`)
console.log(`checkpoints: ${checkpoints}`)
console.log('seq\tturn\tstep\tinput\tcacheRead\tcacheWrite\ttotal\thit%')
for (const row of rows) {
  console.log(
    `${row.seq}\t${row.turn}\t${row.step}\t${row.input}\t${row.cacheRead}\t${row.cacheWrite}\t${row.total}\t${(row.hit * 100).toFixed(1)}`,
  )
}
const totalInput = rows.reduce((sum, row) => sum + row.total, 0)
const totalCache = rows.reduce((sum, row) => sum + row.cacheRead, 0)
console.log(`overall hit rate: ${totalInput === 0 ? 0 : ((totalCache / totalInput) * 100).toFixed(1)}% over ${rows.length} requests`)
