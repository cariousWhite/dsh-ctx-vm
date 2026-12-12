// Decode DSH's concatenated-zstd JSONL session log: split on zstd frame magic,
// decompress each frame, print event types (and matching events when filtered).
// Usage: node decode-session-log.mjs <file.zstd> [typeFilter]
import fs from 'node:fs';
import zlib from 'node:zlib';

const [file, filter] = process.argv.slice(2);
const buf = fs.readFileSync(file);
const magic = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
const offsets = [];
let from = 0;
for (;;) {
  const at = buf.indexOf(magic, from);
  if (at < 0) break;
  offsets.push(at);
  from = at + 4;
}
let text = '';
let ok = 0, failed = 0;
for (let i = 0; i < offsets.length; i++) {
  const start = offsets[i];
  const end = i + 1 < offsets.length ? offsets[i + 1] : buf.length;
  try {
    text += zlib.zstdDecompressSync(buf.subarray(start, end)).toString('utf8');
    ok++;
  } catch {
    failed++;
  }
}
const lines = text.split('\n').filter((l) => l.trim() !== '');
console.log(`frames ${offsets.length}, ok ${ok}, failed ${failed}, records ${lines.length}`);
const types = {};
const parsed = [];
for (const line of lines) {
  try {
    const rec = JSON.parse(line);
    types[rec.type ?? rec.recordType ?? '<none>'] = (types[rec.type ?? rec.recordType ?? '<none>'] ?? 0) + 1;
    parsed.push(rec);
  } catch {
    types['<unparsed>'] = (types['<unparsed>'] ?? 0) + 1;
  }
}
console.log(JSON.stringify(types, null, 1));
if (filter) {
  for (const rec of parsed) {
    if (JSON.stringify(rec).includes(filter)) console.log(JSON.stringify(rec).slice(0, 500));
  }
}
