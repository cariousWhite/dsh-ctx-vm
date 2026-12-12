// Probe one live session log for ctx-vm evidence.
// Usage: node scripts/probe-live.mjs <session-dir>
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
    // ignore an undecodable frame
  }
}

const lines = text.split('\n').filter((line) => line.trim() !== '')
const records = []
for (const line of lines) {
  try {
    records.push(JSON.parse(line))
  } catch {
    // ignore a partial line
  }
}

const systemMessages = records.filter((record) => record.type === 'system/message')
const checkpoints = records.filter((record) => record.type === 'user/message' && record.data?.source?.kind === 'ctxvm-checkpoint')
const cards = records.filter((record) => record.type === 'tool/result' && JSON.stringify(record.data ?? {}).includes('[ctx-vm] archived'))

console.log('records:', records.length)
console.log('system/message:', systemMessages.length)
console.log('protocol note present:', text.includes('Archived tool output (ctx-vm)'))
console.log('ctxvm checkpoints:', checkpoints.length)
console.log('object cards in tool results:', cards.length)
const last = systemMessages.at(-1)
if (last !== undefined) {
  const content = last.data?.message?.content
  const body = Array.isArray(content) ? content.map((block) => block?.text ?? '').join('\n') : ''
  console.log('last system message chars:', body.length)
  console.log('last system message has note:', body.includes('Archived tool output (ctx-vm)'))
}
