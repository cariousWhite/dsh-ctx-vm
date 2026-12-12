// Print the usage triples around every ctx-vm checkpoint in one session log.
// Usage: node scripts/fold-window.mjs <session-dir>
import fs from 'node:fs'
import zlib from 'node:zlib'
import { join } from 'node:path'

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
const records = []
for (const line of text.split('\n')) {
  if (line.trim() === '') continue
  try {
    records.push(JSON.parse(line))
  } catch {
    // ignore
  }
}

const checkpoints = records.filter((record) => record.type === 'user/message' && record.data?.source?.kind === 'ctxvm-checkpoint')
if (checkpoints.length === 0) {
  console.log('no checkpoint')
  process.exit(0)
}

for (const checkpoint of checkpoints) {
  const shadowed = checkpoint.sourceEventSeqs ?? []
  console.log(`checkpoint seq=${checkpoint.seq} shadowed=${shadowed.length} (${shadowed[0]}..${shadowed.at(-1)})`)
  const usage = records
    .filter((record) => record.type === 'assistant/message' && record.data?.usage !== undefined)
    .map((record) => ({
      seq: record.seq,
      turn: record.data.turn,
      step: record.data.step,
      input: record.data.usage.inputTokens ?? 0,
      cacheRead: record.data.usage.cacheReadTokens ?? 0,
      cacheWrite: record.data.usage.cacheWriteTokens ?? 0,
      total: (record.data.usage.inputTokens ?? 0) + (record.data.usage.cacheReadTokens ?? 0) + (record.data.usage.cacheWriteTokens ?? 0),
    }))
  const before = usage.filter((row) => row.seq < checkpoint.seq).slice(-3)
  const after = usage.filter((row) => row.seq > checkpoint.seq).slice(0, 4)
  console.log('  before:')
  for (const row of before) console.log(`    seq ${row.seq} t${row.turn}.${row.step} input=${row.input} cacheRead=${row.cacheRead} hit=${((row.cacheRead / row.total) * 100).toFixed(1)}%`)
  console.log('  after:')
  for (const row of after) console.log(`    seq ${row.seq} t${row.turn}.${row.step} input=${row.input} cacheRead=${row.cacheRead} hit=${((row.cacheRead / row.total) * 100).toFixed(1)}%`)
}
