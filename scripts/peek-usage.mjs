/**
 * Print the raw `usage` a provider reported on the newest archived assistant
 * messages, so the plugin's token accounting can be checked against reality.
 *
 * Usage: node scripts/peek-usage.mjs [count]
 */
import { DatabaseSync } from 'node:sqlite'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'

const dir = join(homedir(), '.dsh', 'dsh-ctx-vm')
const db = new DatabaseSync(join(dir, 'index.sqlite'), { readOnly: true })
const count = Number(process.argv[2] ?? 4)

const rows = db
  .prepare(
    `select hash, bytes, created_at from objects
     where kind = 'node:assistant/message' order by created_at desc limit ?`,
  )
  .all(count)

for (const row of rows) {
  const file = join(dir, 'objects', row.hash.slice(0, 2), `${row.hash}.bin`)
  let parsed
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'))
  } catch (error) {
    console.log(row.hash.slice(0, 12), '(unreadable)', String(error).slice(0, 60))
    continue
  }
  const usage = parsed?.data?.usage ?? parsed?.usage
  console.log(`\n${row.created_at}  ${row.hash.slice(0, 12)}  bytes=${row.bytes}`)
  console.log('  usage:', JSON.stringify(usage))
  if (usage) {
    const sum = (usage.inputTokens ?? 0) + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)
    console.log(`  input+cacheRead+cacheWrite = ${sum}`)
  }
}
