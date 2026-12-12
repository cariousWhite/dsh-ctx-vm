import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'

const root = `${process.env.USERPROFILE ?? process.env.HOME}/.dsh/sessions`
const files = []
const walk = (dir) => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name)
    if (entry.isDirectory()) walk(p)
    else if (p.endsWith('.zstd')) files.push({ p, m: statSync(p).mtimeMs })
  }
}
walk(root)
files.sort((a, b) => b.m - a.m)
const target = files[0]
console.log('session file:', target.p, 'size', statSync(target.p).size)

const text = zstdDecompressSync(readFileSync(target.p)).toString('utf8')
const lines = text.split('\n').filter((l) => l.trim().length > 0)
console.log('events:', lines.length)

const hits = []
for (const line of lines) if (line.includes('"id":"ctxvm-')) hits.push(line)
console.log('checkpoint messages:', hits.length)
const pick = hits[hits.length - 1]
if (pick) {
  const obj = JSON.parse(pick)
  const text = obj?.data?.content?.[0]?.text ?? ''
  console.log('seq', obj.seq, 'chars', text.length)
  console.log('--- head ---')
  console.log(text.slice(0, 700))
  console.log('--- summary markers ---')
  for (const k of ['Decisions', 'Files & Symbols', 'Errors & Fixes', 'Open TODOs', 'Constraint']) {
    console.log(k, text.includes(k) ? 'YES' : 'no')
  }
}
