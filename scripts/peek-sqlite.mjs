import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'

const file = join(process.env.USERPROFILE ?? 'C:\\Users\\50526', '.dsh', 'dsh-ctx-vm', 'index.sqlite')
const db = new DatabaseSync(file, { readOnly: true })
const tables = db.prepare("select name from sqlite_master where type='table'").all().map((row) => row.name)
console.log('tables:', tables.join(', '))

for (const table of tables) {
  if (!/stat|session|meta/i.test(table)) continue
  const columns = db.prepare(`pragma table_info(${table})`).all().map((row) => row.name)
  console.log(`\n== ${table} (${columns.join(', ')}) ==`)
  const rows = db.prepare(`select * from ${table} limit 60`).all()
  for (const row of rows) console.log(JSON.stringify(row))
}
