import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'

const file = join(process.env.USERPROFILE ?? 'C:\\Users\\50526', '.dsh', 'dsh-ctx-vm', 'index.sqlite')
const db = new DatabaseSync(file, { readOnly: true })
const q = (sql, ...args) => db.prepare(sql).all(...args)

for (const id of ['session-1c66b5f7-7ea6-4f4b-b526-2a5ad7ab96a1', 'session-20ec778e-8154-4827-8f2e-10668e1ac2e3']) {
  console.log(`== ${id} ==`)
  for (const row of q('select k, v from stats where session_id = ? order by rowid', id)) console.log(`  ${row.k} = ${row.v}`)
  const blocks = q('select id, covered_start_seq, covered_end_seq, created_at from blocks where session_id = ? order by rowid desc limit 2', id)
  console.log('  blocks:', JSON.stringify(blocks))
  console.log('')
}

console.log('== newest object rows (by rowid) ==')
for (const row of q('select session_id, kind, length(body) as n, created_at from objects order by rowid desc limit 5')) console.log(JSON.stringify(row))

console.log('\n== wal sizes ==')
