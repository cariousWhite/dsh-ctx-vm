// What the model can still see directly after a fold, versus what it must recall.
// Usage: node scripts/fold-content-stats.mjs [block-id-prefix]
import { DatabaseSync } from 'node:sqlite'
import { estimateTokens } from '../lib/core/tokens.js'

const prefix = process.argv[2] ?? 'blk_dbb25d8934'
const db = new DatabaseSync(`${process.env.USERPROFILE ?? process.env.HOME}/.dsh/dsh-ctx-vm/index.sqlite`)
const block = db.prepare('select * from blocks where id like ?').get(`${prefix}%`)
if (block === undefined) throw new Error(`no block ${prefix}`)

// Object bodies live in the FTS table (ref_kind = 'object'); `objects` only keeps metadata.
const objects = db
  .prepare(
    "select f.path as kind, f.text as text from fts f join block_members m on f.ref_id like m.value || '%' where m.block_id = ? and m.kind = 'object'",
  )
  .all(block.id)

const byKind = new Map()
let totalChars = 0
for (const object of objects) {
  const chars = object.text.length
  totalChars += chars
  const bucket = byKind.get(object.kind) ?? { count: 0, chars: 0 }
  bucket.count += 1
  bucket.chars += chars
  byKind.set(object.kind, bucket)
}

console.log(`block ${block.id} covers seq ${block.covered_start_seq}..${block.covered_end_seq}`)
console.log(`objects=${objects.length} chars=${totalChars} (estTokens鈮?{Math.round(totalChars / 3.5)})`)
for (const [kind, bucket] of [...byKind.entries()].sort((left, right) => right[1].chars - left[1].chars)) {
  console.log(`  ${kind}: count=${bucket.count} chars=${bucket.chars} (${((bucket.chars / totalChars) * 100).toFixed(1)}%)`)
}

// Deterministic digest: one line per assistant message, first 120 chars.
const assistant = db
  .prepare(
    "select f.text as text from fts f join block_members m on f.ref_id like m.value || '%' where m.block_id = ? and m.kind = 'object' and f.path = 'assistant/message' order by cast(m.value as integer)",
  )
  .all(block.id)
const digestLines = assistant.map((row, index) => `- a${index + 1}: ${row.text.replace(/\s+/g, ' ').trim().slice(0, 120)}`)
const digest = digestLines.join('\n')
console.log(`\nassistant messages folded: ${assistant.length}`)
console.log(`120-char digest: ${digestLines.length} lines, 鈮?{estimateTokens(digest)} tokens`)
console.log(`checkpoint body now: 鈮?{estimateTokens(block.text)} tokens, 0 chars of assistant content`)
console.log(`visible ratio now 0.00%; with digest ${((digest.length / totalChars) * 100).toFixed(2)}% of folded text`)
console.log('\nsample digest head:')
console.log(digestLines.slice(0, 3).join('\n'))
db.close()
