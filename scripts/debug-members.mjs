// Debug helper: inspect block membership and the FTS store.
import { DatabaseSync } from 'node:sqlite'

const db = new DatabaseSync(`${process.env.USERPROFILE ?? process.env.HOME}/.dsh/dsh-ctx-vm/index.sqlite`)
const block = db.prepare("select id from blocks where id like 'blk_dbb25d8934%'").get()
console.log('block:', block?.id)
const kinds = db.prepare('select kind, count(*) as c from block_members where block_id = ? group by kind').all(block.id)
console.log('members by kind:', JSON.stringify(kinds))
const sample = db.prepare("select kind, value from block_members where block_id = ? and kind = 'object' limit 1").get(block.id)
console.log('sample object member:', JSON.stringify(sample))
const refKinds = db.prepare('select ref_kind, count(*) as c from fts group by ref_kind').all()
console.log('fts by ref_kind:', JSON.stringify(refKinds))
if (sample !== undefined) {
  const hit = db.prepare('select ref_kind, ref_id, path, length(text) as len from fts where ref_id = ?').get(sample.value)
  console.log('fts row for that member:', JSON.stringify(hit))
}
const bySession = db.prepare("select session_id, count(*) as c from fts group by session_id").all()
console.log('fts by session:', JSON.stringify(bySession))
db.close()
