import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'

const file = join(process.env.USERPROFILE ?? 'C:\\Users\\50526', '.dsh', 'dsh-ctx-vm', 'index.sqlite')
const db = new DatabaseSync(file, { readOnly: true })

const q = (sql, ...args) => db.prepare(sql).all(...args)

console.log('== speculation counters ==')
const spec = q("select session_id, k, v from stats where k like 'fold_speculation%' or k like 'fold_summary_retry%'")
console.log(spec.length === 0 ? '(none)' : spec.map((r) => `${r.session_id} ${r.k}=${r.v}`).join('\n'))

console.log('\n== newest blocks ==')
for (const row of q('select session_id, id, tier, covered_start_seq, covered_end_seq, length(text) as n, created_at from blocks order by rowid desc limit 5')) {
  console.log(JSON.stringify(row))
}

console.log('\n== recent sessions ==')
for (const row of q('select session_id, count(*) as counters, max(rowid) as last from stats group by session_id order by last desc limit 4')) {
  console.log(JSON.stringify(row))
}

const latest = q('select session_id from stats order by rowid desc limit 1')[0]?.session_id
console.log(`\n== all counters for ${latest} ==`)
for (const row of q('select k, v from stats where session_id = ? order by rowid', latest)) console.log(`${row.k} = ${row.v}`)
