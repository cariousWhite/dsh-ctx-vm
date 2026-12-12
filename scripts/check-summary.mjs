import { DatabaseSync } from 'node:sqlite'

const db = new DatabaseSync(`${process.env.USERPROFILE ?? process.env.HOME}/.dsh/dsh-ctx-vm/index.sqlite`)
const tables = db.prepare("select name from sqlite_master where type='table'").all().map((r) => r.name)
console.log('tables:', tables.join(','))

const b = db
  .prepare('select id, instr(text, ?1) as i, instr(text, ?2) as j from blocks order by created_at desc limit 1')
  .get('Files & Symbols', 'Decisions')
console.log('newest block heading hits:', JSON.stringify(b))

db.close()
