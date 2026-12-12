// Print lineage members of one fold block.
// Usage: node scripts/block-members.mjs <blockId> [limit]
import { DatabaseSync } from 'node:sqlite'

const [blockId, limitArg] = process.argv.slice(2)
const limit = Number(limitArg ?? 6)
const db = new DatabaseSync(`${process.env.USERPROFILE ?? process.env.HOME}/.dsh/dsh-ctx-vm/index.sqlite`)
const rows = db.prepare('SELECT kind, value FROM block_members WHERE block_id = ? ORDER BY kind, value LIMIT ?').all(blockId, limit)
for (const row of rows) console.log(`${row.kind}\t${row.value}`)
const objects = db.prepare("SELECT COUNT(*) AS c FROM block_members WHERE block_id = ? AND kind = 'object'").get(blockId)
const seqs = db.prepare("SELECT COUNT(*) AS c FROM block_members WHERE block_id = ? AND kind = 'seq'").get(blockId)
console.log(`totals: objects=${objects.c} seqs=${seqs.c}`)
db.close()
