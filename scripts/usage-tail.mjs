// Usage tail + fold window for one live session.
// Usage: node scripts/usage-tail.mjs [session-id-prefix] [rows]
import { DatabaseSync } from 'node:sqlite'

const prefix = process.argv[2] ?? 'session-20ec'
const limit = Number(process.argv[3] ?? 10)
const db = new DatabaseSync(`${process.env.USERPROFILE ?? process.env.HOME}/.dsh/dsh-ctx-vm/index.sqlite`)
const tables = db.prepare("select name from sqlite_master where type = 'table'").all().map((row) => row.name)
console.log('tables:', tables.join(', '))
const usageTable = tables.includes('usage') ? 'usage' : tables.find((name) => name.includes('usage'))
if (usageTable === undefined) {
  console.log('no usage table')
} else {
  const columns = db.prepare(`pragma table_info(${usageTable})`).all().map((row) => row.name)
  console.log('columns:', columns.join(', '))
  const rows = db
    .prepare(`select * from ${usageTable} where session_id like ? order by seq desc limit ?`)
    .all(`${prefix}%`, limit)
    .reverse()
  for (const row of rows) {
    const total = Number(row.total_input_tokens ?? 0)
    const hit = total > 0 ? ((Number(row.cache_read_tokens ?? 0) / total) * 100).toFixed(1) : '0.0'
    const at = row.observed_at !== undefined ? new Date(Number(row.observed_at)).toISOString().slice(11, 19) : '-'
    console.log(`${at} seq=${row.seq} total=${total} cacheRead=${row.cache_read_tokens} input=${row.input_tokens} hit=${hit}%`)
  }
}
const folds = db.prepare('select id, covered_start_seq, covered_end_seq, token_estimate, created_at from blocks order by created_at').all()
console.log('folds:')
for (const block of folds) {
  console.log(` ${new Date(Number(block.created_at)).toISOString().slice(11, 19)} ${block.id.slice(0, 14)} ${block.covered_start_seq}..${block.covered_end_seq} tokens=${block.token_estimate}`)
}
db.close()
