/**
 * Lossless archive: content-addressed objects on disk, fold blocks with
 * recursive lineage, a code-aware FTS5 index and the read ledger.
 *
 * Three deliberate choices, each forced by how DSH actually runs:
 *
 * 1. **Object bytes live in content-addressed sidecar files**, not in SQLite.
 *    Once a result is externalized the session log only keeps the card, so the
 *    archive holds the *only* copy of the original bytes. `.sqlite` is excluded
 *    from the desktop profile's hot backup (avoiding WAL copy corruption), so
 *    bytes in SQLite would simply not be backed up — and an index corrupting
 *    itself would lose them for good. Files fix both, and shrink the database.
 * 2. **One shared database for the whole harness home**, not one file per
 *    session. `subagent_fork` copies the parent's prefix — including object
 *    cards naming `obj:<sha>` — into a *new* session id; a per-session archive
 *    would make those handles unresolvable in the child.
 * 3. **Two-level bucketing** (`objects/ab/abcdef….bin`) keeps a directory under
 *    a few thousand entries even after tens of thousands of tool outputs, which
 *    matters for enumeration and for backup scanners.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, unlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { sha256Hex, shortHandle, stableHash } from './hash.ts'
import { countLines, estimateTokens } from './tokens.ts'

/** One archived byte blob. */
export interface ObjectRecord {
  hash: string
  bytes: number
  lines: number
  kind: string
  media: string
  text: string
}

/** Lineage member of a fold block. */
export type MemberKind = 'seq' | 'object' | 'block'

/** One frozen fold block (T1 = first generation, T2 = merged generation). */
export interface BlockRecord {
  id: string
  tier: 1 | 2
  text: string
  tokens: number
  createdAt: number
  fingerprint: string
  /** Lowest source sequence covered; the only legal ordering key for Zone 1. */
  startSeq: number
  /** Highest source sequence covered. */
  endSeq: number
}

/** A search hit from the FTS index. */
export interface SearchHit {
  refKind: string
  refId: string
  path: string
  snippet: string
  score: number
}

/** Application id stamped into `PRAGMA application_id`. */
const APPLICATION_ID = 0x4354_564d // "CTVM"
/** Schema version for `PRAGMA user_version`. */
export const SCHEMA_VERSION = 3
/** Index file name inside the archive directory. */
export const INDEX_FILE = 'index.sqlite'
/** Sidecar directory name. */
export const OBJECT_DIR = 'objects'

const DDL = `
CREATE TABLE IF NOT EXISTS meta (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS objects (
  hash TEXT PRIMARY KEY,
  bytes INTEGER NOT NULL,
  lines INTEGER NOT NULL,
  kind TEXT NOT NULL,
  media TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS blocks (
  session_id TEXT NOT NULL,
  id TEXT NOT NULL,
  tier INTEGER NOT NULL,
  text TEXT NOT NULL,
  token_estimate INTEGER NOT NULL,
  fingerprint TEXT NOT NULL,
  covered_start_seq INTEGER NOT NULL DEFAULT 0,
  covered_end_seq INTEGER NOT NULL DEFAULT 0,
  merged_into TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, id)
);
CREATE TABLE IF NOT EXISTS block_members (
  session_id TEXT NOT NULL,
  block_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  value TEXT NOT NULL,
  PRIMARY KEY (session_id, block_id, kind, value)
);
CREATE TABLE IF NOT EXISTS read_ledger (
  session_id TEXT NOT NULL,
  path TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  event_seq INTEGER NOT NULL,
  bytes INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, path)
);
CREATE TABLE IF NOT EXISTS session_objects (
  session_id TEXT NOT NULL,
  hash TEXT NOT NULL,
  PRIMARY KEY (session_id, hash)
);
CREATE TABLE IF NOT EXISTS stats (
  session_id TEXT NOT NULL,
  k TEXT NOT NULL,
  v REAL NOT NULL,
  PRIMARY KEY (session_id, k)
);
`

const FTS_DDL = `
CREATE VIRTUAL TABLE IF NOT EXISTS fts USING fts5(
  session_id UNINDEXED,
  ref_kind UNINDEXED,
  ref_id UNINDEXED,
  path,
  text,
  tokenize = "unicode61 tokenchars '._-/'\"
);
`

/**
 * Index text plus a split-camel/snake variant, so `BACKOFF` finds
 * `MAX_BACKOFF_MS` and `Messages` finds `deriveMessages`.
 */
export function normalizeForIndex(text: string): string {
  const boundary = text.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_\-./\\:]+/g, ' ')
  return `${text}\n${boundary}`
}

/** FTS5 treats several characters as operators; quote every term instead. */
export function sanitizeMatch(query: string): string {
  const cleaned = query.replace(/["'^*():]/g, ' ').trim()
  if (cleaned.length === 0) return ''
  const terms = cleaned.split(/\s+/).filter((term) => term.length > 0).slice(0, 16)
  return terms.map((term) => `"${term}"*`).join(' OR ')
}

/** Guard against a session id escaping the archive directory. */
export function sanitizeSessionId(sessionId: string): string {
  const safe = sessionId.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120)
  return safe.length > 0 ? safe : 'session'
}

/** Relative path of one object's bytes inside the archive. */
/** First meaningful line, clipped: the one-line hint a listing can afford. */
function previewOf(text: string): string {
  let scanned = 0
  for (const line of text.split('\n')) {
    if (++scanned > 40) break
    const trimmed = line.trim()
    if (trimmed.length === 0) continue
    // A JSON body opens with `{` or `[`: that line says nothing about the object.
    if (/^[[\]{}]+$/.test(trimmed)) continue
    return trimmed.length <= 80 ? trimmed : `${trimmed.slice(0, 79)}…`
  }
  return ''
}

export function objectRelativePath(hash: string): string {
  return join(OBJECT_DIR, hash.slice(0, 2), `${hash}.bin`)
}

interface SharedIndex {
  db: DatabaseSync
  refs: number
}

/** Open handles keyed by absolute index path, so many sessions share one file. */
const SHARED = new Map<string, SharedIndex>()

/** Distinguishes concurrent temp files written by this process. */
let tempCounter = 0

/** Move any pre-sidecar `body` column into files, keeping every metadata row. */
function migrateBodiesToFiles(db: DatabaseSync, dir: string): void {
  const columns = db.prepare('PRAGMA table_info(objects)').all() as Array<{ name: string }>
  if (!columns.some((column) => column.name === 'body')) return
  const rows = db.prepare('SELECT hash, body FROM objects WHERE body IS NOT NULL').all() as Array<{ hash: string; body: Uint8Array }>
  for (const row of rows) {
    const target = join(dir, objectRelativePath(row.hash))
    if (existsSync(target)) continue
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, Buffer.from(row.body))
  }
  // Rebuild the table without `body`, carrying the metadata rows across: dropping
  // and recreating it empty would orphan every archived handle.
  db.exec('BEGIN')
  try {
    db.exec('ALTER TABLE objects RENAME TO objects_legacy')
    db.exec(`CREATE TABLE objects (
      hash TEXT PRIMARY KEY,
      bytes INTEGER NOT NULL,
      lines INTEGER NOT NULL,
      kind TEXT NOT NULL,
      media TEXT NOT NULL,
      created_at INTEGER NOT NULL
    )`)
    db.exec('INSERT INTO objects(hash, bytes, lines, kind, media, created_at) SELECT hash, bytes, lines, kind, media, created_at FROM objects_legacy')
    db.exec('DROP TABLE objects_legacy')
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

/** Add a column that a database created before it existed is missing. */
function ensureColumn(db: DatabaseSync, table: string, column: string, type: string): void {
  try {
    const columns = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]
    if (columns.some((row) => row.name === column)) return
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`)
  } catch {
    // Fail open: without the column the dedupe notice degrades, nothing breaks.
  }
}

function openIndex(file: string, dir: string): DatabaseSync {
  const existing = SHARED.get(file)
  if (existing !== undefined) {
    existing.refs += 1
    return existing.db
  }
  mkdirSync(dir, { recursive: true })
  const db = new DatabaseSync(file)
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA synchronous = NORMAL')
  db.exec('PRAGMA busy_timeout = 4000')
  db.exec(`PRAGMA application_id = ${APPLICATION_ID}`)
  db.exec(DDL)
ensureColumn(db, 'read_ledger', 'handle', 'TEXT')
// `preview` lets `list` show a one-line hint without opening twenty files.
ensureColumn(db, 'objects', 'preview', 'TEXT')
  migrateBodiesToFiles(db, dir)
  db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
  let fts = true
  try {
    db.exec(FTS_DDL)
  } catch {
    fts = false
  }
  db.prepare('INSERT INTO meta(k, v) VALUES(?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run('fts', fts ? '1' : '0')
  SHARED.set(file, { db, refs: 1 })
  return db
}

function releaseIndex(file: string): void {
  const entry = SHARED.get(file)
  if (entry === undefined) return
  entry.refs -= 1
  if (entry.refs > 0) return
  SHARED.delete(file)
  try {
    entry.db.close()
  } catch {
    // A handle the runtime already reclaimed is not an error.
  }
}

/**
 * Deterministic id of a block, computed without writing it.
 *
 * Lets a caller commit the checkpoint first and only then persist the block, so
 * a refused commit never leaves an orphan row in the ledger.
 */
export function blockIdFor(tier: 1 | 2, text: string, members: Array<{ kind: MemberKind; value: string }>): string {
  const sorted = [...members].sort((left, right) =>
    left.kind === right.kind ? (left.value < right.value ? -1 : left.value > right.value ? 1 : 0) : left.kind < right.kind ? -1 : 1,
  )
  return `blk_${shortHandle(stableHash({ tier, text, members: sorted }), 16)}`
}

/** Session-scoped view over the shared archive. */
export class CtxStore {
  readonly file: string
  readonly dir: string
  readonly sessionId: string
  private readonly db: DatabaseSync
  private closed = false

  constructor(options: { dir: string; sessionId: string }) {
    this.dir = options.dir
    this.file = join(options.dir, INDEX_FILE)
    this.sessionId = sanitizeSessionId(options.sessionId)
    this.db = openIndex(this.file, options.dir)
  }

  /** Whether the FTS5 index is usable. */
  get ftsEnabled(): boolean {
    const row = this.db.prepare('SELECT v FROM meta WHERE k = ?').get('fts') as { v?: string } | undefined
    return row?.v === '1'
  }

  /** Whether {@link close} already ran. */
  get isClosed(): boolean {
    return this.closed
  }

  /** Release this view; the file closes when the last view is gone. */
  close(): void {
    if (this.closed) return
    this.closed = true
    releaseIndex(this.file)
  }

  // ----------------------------------------------------------------- objects

  /** Absolute path of one archived object. */
  objectPath(hash: string): string {
    return join(this.dir, objectRelativePath(hash))
  }

  /** Archive bytes and return the content address. Idempotent and shared. */
  /** Sum of the live objects' bytes, from the index rather than the filesystem. */
  archiveBytes(): number {
    const row = this.db.prepare('SELECT COALESCE(SUM(bytes), 0) AS total FROM objects').get() as { total: number }
    return Number(row.total)
  }

  /**
   * Size-cap eviction, oldest first. Not a TTL.
   *
   * The archive is content-addressed and otherwise grows without a bound: one
   * real session reached 3,611 objects and 86 MB. Two watermarks keep the cost
   * amortized — nothing happens below `highWatermark` (0.9 of the cap), crossing
   * it evicts until usage is back under `lowWatermark` (0.8), so a session that
   * writes constantly pays for eviction once per 10% of the cap instead of on
   * every object.
   *
   * An evicted object's handle stops resolving. That is deliberate: the card
   * still names it, and `ctx_recall` answers "evicted by the size cap" instead of
   * pretending the bytes are there.
   */
  gc(policy: { maxBytes: number; highWatermark: number; lowWatermark: number }, protectHash?: string): {
    evicted: number
    freedBytes: number
    totalBytes: number
  } {
    const cap = Math.floor(policy.maxBytes)
    if (!Number.isFinite(cap) || cap <= 0) return { evicted: 0, freedBytes: 0, totalBytes: this.archiveBytes() }
    // A low watermark at or above the high one would evict nothing and leave the
    // archive permanently over the cap, charging a full table scan on every write.
    const high = Math.floor(cap * policy.highWatermark)
    const target = Math.min(Math.floor(cap * policy.lowWatermark), high - 1)
    // Cheap read-only check on the common path: gc runs after every archived
    // object, and most calls must cost one aggregate, not a write transaction.
    if (this.archiveBytes() <= high) return { evicted: 0, freedBytes: 0, totalBytes: this.archiveBytes() }

    this.db.exec('CREATE TABLE IF NOT EXISTS evicted_objects (hash TEXT PRIMARY KEY, evicted_at INTEGER NOT NULL)')
    const dropObject = this.db.prepare('DELETE FROM objects WHERE hash = ?')
    const dropOwner = this.db.prepare('DELETE FROM session_objects WHERE hash = ?')
    const dropRead = this.db.prepare('DELETE FROM read_ledger WHERE handle = ?')
    const remember = this.db.prepare('INSERT OR IGNORE INTO evicted_objects(hash, evicted_at) VALUES(?, ?)')
    // The FTS table only exists when FTS5 was available at open time. Probing once
    // is cheaper than threading the flag through, and keeps this method usable on
    // a store built without the index.
    let dropFts: ReturnType<CtxStore['db']['prepare']> | undefined
    try {
      dropFts = this.db.prepare("DELETE FROM fts WHERE ref_kind = 'object' AND ref_id = ?")
    } catch {
      dropFts = undefined
    }

    let evicted = 0
    let freedBytes = 0
    let total = 0
    const gone: string[] = []
    // Immediate: this takes the write lock up front instead of failing halfway
    // through the lock upgrade when two processes evict at once.
    this.db.exec('BEGIN IMMEDIATE')
    try {
      total = this.archiveBytes()
      const rows = this.db.prepare('SELECT hash, bytes FROM objects ORDER BY created_at ASC, hash ASC').all() as Array<{
        hash: string
        bytes: number
      }>
      for (const row of rows) {
        if (total <= target) break
        // The object just written must survive the eviction it may have triggered.
        if (protectHash !== undefined && row.hash === protectHash) continue
        dropObject.run(row.hash)
        dropOwner.run(row.hash)
        dropRead.run(`obj:${shortHandle(row.hash, 16)}`)
        if (dropFts !== undefined) {
          try {
            dropFts.run(row.hash)
          } catch {
            // An FTS row that was never indexed is not an error.
          }
        }
        remember.run(row.hash, Date.now())
        total -= Number(row.bytes)
        freedBytes += Number(row.bytes)
        evicted++
        gone.push(row.hash)
      }
      this.db
        .prepare('INSERT INTO meta(k, v) VALUES(?, ?) ON CONFLICT(k) DO UPDATE SET v = CAST(CAST(v AS INTEGER) + CAST(excluded.v AS INTEGER) AS TEXT)')
        .run('gc_evicted_total', String(evicted))
      this.db.prepare('INSERT INTO meta(k, v) VALUES(?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run('gc_at', String(Date.now()))
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
    // Files go after the index commits: an unlink failure leaves an orphan file
    // that costs nothing but disk, while the reverse would leave a row promising
    // bytes that are already gone.
    for (const hash of gone) {
      try {
        unlinkSync(this.objectPath(hash))
      } catch {
        // Already gone, or held by another process; the index is authoritative.
      }
    }
    return { evicted, freedBytes, totalBytes: total }
  }

  /** Whether a handle names an object the size cap already reclaimed. */
  isEvictedPrefix(prefix: string): boolean {
    if (prefix.length < 8) return false
    try {
      const row = this.db.prepare('SELECT 1 AS hit FROM evicted_objects WHERE substr(hash, 1, ?) = ? LIMIT 1').get(prefix.length, prefix)
      return row !== undefined
    } catch {
      return false
    }
  }

  putObject(entry: { kind: string; media: string; body: Uint8Array; text: string }): ObjectRecord {
    const hash = sha256Hex(entry.body)
    const bytes = entry.body.byteLength
    const lines = countLines(entry.text)
    const target = this.objectPath(hash)
    if (!existsSync(target)) {
      mkdirSync(dirname(target), { recursive: true })
      // Write-then-rename keeps a half-written file from ever being mistaken for
      // the real object: the name only appears once the bytes are complete. The
      // counter keeps two writers in this process from sharing one temp name.
      const temp = `${target}.tmp.${process.pid}.${tempCounter++}`
      try {
        writeFileSync(temp, entry.body)
        renameSync(temp, target)
      } catch (error) {
        // A racing writer may have published the same content first; that is a
        // success for an immutable, content-addressed store.
        try {
          unlinkSync(temp)
        } catch {
          // Best effort; the rename is the only step that publishes the object.
        }
        if (!existsSync(target)) throw error
      }
    }
    const insert = this.db
      .prepare('INSERT INTO objects(hash, bytes, lines, kind, media, created_at, preview) VALUES(?, ?, ?, ?, ?, ?, ?) ON CONFLICT(hash) DO NOTHING')
      .run(hash, bytes, lines, entry.kind, entry.media, Date.now(), previewOf(entry.text))
    // Bytes are shared by content hash, but each session needs its own index
    // row: when session B re-reads a file session A already archived, the
    // `objects` insert reports `changes === 0`, and B would never be able to
    // search its own archive. `session_objects` records first touch per session.
    // Ownership is bookkeeping, not search: `list` must work with the FTS index
    // off, so the row is always recorded and only indexing is guarded.
    const owned = this.db
      .prepare('INSERT OR IGNORE INTO session_objects(session_id, hash) VALUES(?, ?)')
      .run(this.sessionId, hash)
    if (this.ftsEnabled && Number(owned.changes ?? 0) > 0) this.indexText('object', hash, entry.kind, entry.text)
    return { hash, bytes, lines, kind: entry.kind, media: entry.media, text: entry.text }
  }

  /**
   * Handles archived by *this* session, newest first.
   *
   * The `objects` table is shared by every session in the profile, so the join
   * through `session_objects` is the isolation boundary: a listing built on
   * `objects` alone would leak another conversation's first lines.
   */
  listObjects(limit: number, kind?: string): Array<{ hash: string; kind: string; bytes: number; lines: number; createdAt: number; preview: string | null }> {
    const rows = (kind === undefined
      ? this.db
          .prepare(
            `SELECT o.hash, o.kind, o.bytes, o.lines, o.created_at AS createdAt, o.preview
               FROM session_objects s JOIN objects o ON o.hash = s.hash
              WHERE s.session_id = ?
              ORDER BY o.created_at DESC, o.hash DESC
              LIMIT ?`,
          )
          .all(this.sessionId, limit)
      : this.db
          .prepare(
            `SELECT o.hash, o.kind, o.bytes, o.lines, o.created_at AS createdAt, o.preview
               FROM session_objects s JOIN objects o ON o.hash = s.hash
              WHERE s.session_id = ? AND o.kind LIKE ?
              ORDER BY o.created_at DESC, o.hash DESC
              LIMIT ?`,
          )
          .all(this.sessionId, `${kind}%`, limit)) as Array<{ hash: string; kind: string; bytes: number; lines: number; createdAt: number; preview: string | null }>
    return rows
  }

  /** True when a fold already replaced this event in the visible surface. */
  isFolded(seq: number): boolean {
    const row = this.db
      .prepare(
        'SELECT 1 AS hit FROM blocks WHERE session_id = ? AND covered_start_seq > 0 AND covered_end_seq > 0 AND ? BETWEEN covered_start_seq AND covered_end_seq LIMIT 1',
      )
      .get(this.sessionId, seq) as { hit: number } | undefined
    return row !== undefined
  }

  /** Exact original bytes, or undefined when the object is unknown. */
  getObjectBody(hash: string): Buffer | undefined {    const target = this.objectPath(hash)
    if (!existsSync(target)) return undefined
    try {
      return readFileSync(target)
    } catch {
      return undefined
    }
  }

  /** Resolve by handle prefix (cards show 16 hex chars). */
  getObjectBodyByPrefix(prefix: string): { hash: string; body: Buffer } | undefined {
    // The handle is hex; anything else is either a typo or an attempt to reach
    // an object with SQL wildcards (`_` is a LIKE wildcard, `%` is caught below).
    // 12 hex chars minimum: a 4-char prefix spans only 65k values, so a short
    // string is a collision rather than a handle (cards always print 16).
    const sanitized = prefix.replace(/%/g, '').trim().toLowerCase()
    if (!/^[0-9a-f]{12,64}$/i.test(sanitized)) return undefined
    const row = this.db
      .prepare('SELECT hash FROM objects WHERE substr(hash, 1, ?1) = ?2 LIMIT 1')
      .get(sanitized.length, sanitized) as { hash: string } | undefined
    if (row === undefined) return undefined
    const body = this.getObjectBody(row.hash)
    return body === undefined ? undefined : { hash: row.hash, body }
  }

  /** Metadata without the body. */
  getObject(hash: string): ObjectRecord | undefined {
    const row = this.db.prepare('SELECT hash, bytes, lines, kind, media FROM objects WHERE hash = ?').get(hash) as
      | { hash: string; bytes: number; lines: number; kind: string; media: string }
      | undefined
    if (row === undefined) return undefined
    return { ...row, text: '' }
  }

  /** Number of archived objects (shared across sessions). */
  countObjects(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS n FROM objects').get() as { n: number }
    return Number(row.n)
  }

  // ------------------------------------------------------------------ blocks

  /** Freeze one block together with its lineage. Returns the record. */
  putBlock(entry: { tier: 1 | 2; text: string; members: Array<{ kind: MemberKind; value: string }>; covered?: { startSeq: number; endSeq: number } }): BlockRecord {
    const members = [...entry.members].sort((left, right) =>
      left.kind === right.kind ? (left.value < right.value ? -1 : left.value > right.value ? 1 : 0) : left.kind < right.kind ? -1 : 1,
    )
    const seqValues = members.filter((member) => member.kind === 'seq').map((member) => Number(member.value)).filter((value) => Number.isFinite(value))
    const coveredStart = entry.covered?.startSeq ?? (seqValues.length > 0 ? Math.min(...seqValues) : 0)
    const coveredEnd = entry.covered?.endSeq ?? (seqValues.length > 0 ? Math.max(...seqValues) : coveredStart)
    const fingerprint = stableHash({ tier: entry.tier, text: entry.text, members })
    const id = blockIdFor(entry.tier, entry.text, members)
    const tokens = estimateTokens(entry.text)
    const createdAt = Date.now()
    const insertBlock = this.db.prepare(
      'INSERT INTO blocks(session_id, id, tier, text, token_estimate, fingerprint, covered_start_seq, covered_end_seq, merged_into, created_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?, NULL, ?) ON CONFLICT(session_id, id) DO NOTHING',
    )
    const insertMember = this.db.prepare('INSERT INTO block_members(session_id, block_id, kind, value) VALUES(?, ?, ?, ?) ON CONFLICT DO NOTHING')
    this.db.exec('BEGIN')
    let inserted = 0
    try {
      const result = insertBlock.run(this.sessionId, id, entry.tier, entry.text, tokens, fingerprint, coveredStart, coveredEnd, createdAt)
      inserted = Number(result.changes ?? 0)
      for (const member of members) insertMember.run(this.sessionId, id, member.kind, member.value)
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
    if (inserted > 0 && this.ftsEnabled) this.indexText('block', id, `tier${entry.tier}`, entry.text)
    return { id, tier: entry.tier, text: entry.text, tokens, createdAt, fingerprint, startSeq: coveredStart, endSeq: coveredEnd }
  }

  /** Read one block with its lineage members. */
  getBlock(id: string): (BlockRecord & { members: Array<{ kind: MemberKind; value: string }> }) | undefined {
    const row = this.db
      .prepare('SELECT id, tier, text, token_estimate, fingerprint, covered_start_seq, covered_end_seq, created_at FROM blocks WHERE session_id = ? AND id = ?')
      .get(this.sessionId, id) as
      | { id: string; tier: number; text: string; token_estimate: number; fingerprint: string; covered_start_seq: number; covered_end_seq: number; created_at: number }
      | undefined
    if (row === undefined) return undefined
    const members = this.db
      .prepare('SELECT kind, value FROM block_members WHERE session_id = ? AND block_id = ? ORDER BY kind, value')
      .all(this.sessionId, id) as Array<{ kind: MemberKind; value: string }>
    return {
      id: row.id,
      tier: row.tier === 2 ? 2 : 1,
      text: row.text,
      tokens: Number(row.token_estimate),
      createdAt: Number(row.created_at),
      fingerprint: row.fingerprint,
      startSeq: Number(row.covered_start_seq),
      endSeq: Number(row.covered_end_seq),
      members: members.map((member) => ({ kind: member.kind, value: member.value })),
    }
  }

  /** Blocks that were merged into a later generation. */
  markMerged(ids: string[], into: string): void {
    const statement = this.db.prepare('UPDATE blocks SET merged_into = ? WHERE session_id = ? AND id = ?')
    this.db.exec('BEGIN')
    try {
      for (const id of ids) statement.run(into, this.sessionId, id)
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  /** Live (unmerged) blocks, oldest first by covered log position. */
  listBlocks(tier?: 1 | 2): BlockRecord[] {
    const sql =
      tier === undefined
        ? 'SELECT id, tier, text, token_estimate, fingerprint, covered_start_seq, covered_end_seq, created_at FROM blocks WHERE session_id = ? AND merged_into IS NULL ORDER BY covered_start_seq, tier, id'
        : 'SELECT id, tier, text, token_estimate, fingerprint, covered_start_seq, covered_end_seq, created_at FROM blocks WHERE session_id = ? AND merged_into IS NULL AND tier = ? ORDER BY covered_start_seq, tier, id'
    const rows = (tier === undefined ? this.db.prepare(sql).all(this.sessionId) : this.db.prepare(sql).all(this.sessionId, tier)) as Array<{
      id: string
      tier: number
      text: string
      token_estimate: number
      fingerprint: string
      covered_start_seq: number
      covered_end_seq: number
      created_at: number
    }>
    return rows.map((row) => ({
      id: row.id,
      tier: row.tier === 2 ? 2 : 1,
      text: row.text,
      tokens: Number(row.token_estimate),
      createdAt: Number(row.created_at),
      fingerprint: row.fingerprint,
      startSeq: Number(row.covered_start_seq),
      endSeq: Number(row.covered_end_seq),
    }))
  }

  /** Recursively expand a block into every sequence and object it covers. */
  expandBlock(id: string, seen = new Set<string>()): { seqs: number[]; objects: string[] } {
    if (seen.has(id)) return { seqs: [], objects: [] }
    seen.add(id)
    const block = this.getBlock(id)
    if (block === undefined) return { seqs: [], objects: [] }
    const seqs = new Set<number>()
    const objects = new Set<string>()
    for (const member of block.members) {
      if (member.kind === 'seq') seqs.add(Number(member.value))
      else if (member.kind === 'object') objects.add(member.value)
      else {
        const nested = this.expandBlock(member.value, seen)
        for (const seq of nested.seqs) seqs.add(seq)
        for (const object of nested.objects) objects.add(object)
      }
    }
    return { seqs: [...seqs].sort((left, right) => left - right), objects: [...objects].sort() }
  }

  // ---------------------------------------------------------------- read ledger

  /** Remember the last content hash this session saw for one path. */
  setRead(path: string, contentHash: string, eventSeq: number, bytes: number, handle?: string): void {
    this.db
      .prepare(
        'INSERT INTO read_ledger(session_id, path, content_hash, event_seq, bytes, handle, updated_at) VALUES(?, ?, ?, ?, ?, ?, ?) ON CONFLICT(session_id, path) DO UPDATE SET content_hash = excluded.content_hash, event_seq = excluded.event_seq, bytes = excluded.bytes, handle = excluded.handle, updated_at = excluded.updated_at',
      )
      .run(this.sessionId, path, contentHash, eventSeq, bytes, handle ?? null, Date.now())
  }

  /**
   * Last ledger entry for one path in this session.
   *
   * `handle` is set when the read was externalized into a card: the bytes never
   * entered the conversation, so a repeat read must point at the archive instead
   * of claiming the content is already above.
   */
  getRead(path: string): { contentHash: string; eventSeq: number; bytes: number; handle?: string } | undefined {
    const row = this.db.prepare('SELECT content_hash, event_seq, bytes, handle FROM read_ledger WHERE session_id = ? AND path = ?').get(this.sessionId, path) as
      | { content_hash: string; event_seq: number; bytes: number; handle: string | null }
      | undefined
    if (row === undefined) return undefined
    return {
      contentHash: row.content_hash,
      eventSeq: Number(row.event_seq),
      bytes: Number(row.bytes),
      handle: row.handle ?? undefined,
    }
  }

  // ------------------------------------------------------------------ search

  /** Index one text under a reference. Objects are global so forked children inherit them. */
  indexText(refKind: string, refId: string, path: string, text: string, global = false): void {
    if (!this.ftsEnabled) return
    const statement = this.db.prepare('INSERT INTO fts(session_id, ref_kind, ref_id, path, text) VALUES(?, ?, ?, ?, ?)')
    statement.run(global ? '' : this.sessionId, refKind, refId, path, normalizeForIndex(text))
  }

  /** Full-text search, strictly inside this session. */
  search(query: string, limit = 5): SearchHit[] {
    if (!this.ftsEnabled) return []
    const match = sanitizeMatch(query)
    if (match.length === 0) return []
    try {
      const rows = this.db
        .prepare(
          "SELECT ref_kind, ref_id, path, snippet(fts, 4, '', '', '…', 12) AS snip, bm25(fts) AS score FROM fts WHERE fts MATCH ? AND session_id = ? ORDER BY score LIMIT ?",
        )
        .all(match, this.sessionId, limit) as Array<{ ref_kind: string; ref_id: string; path: string; snip: string; score: number }>
      return rows.map((row) => ({
        refKind: row.ref_kind,
        refId: row.ref_id,
        path: row.path,
        snippet: row.snip,
        score: Number(row.score),
      }))
    } catch {
      return []
    }
  }

  // -------------------------------------------------------------------- stats

  /** Increment a session counter. */
  bumpStat(key: string, delta = 1): void {
    this.db
      .prepare('INSERT INTO stats(session_id, k, v) VALUES(?, ?, ?) ON CONFLICT(session_id, k) DO UPDATE SET v = v + excluded.v')
      .run(this.sessionId, key, delta)
  }

  /** Read every counter for this session. */
  stats(): Record<string, number> {
    const rows = this.db.prepare('SELECT k, v FROM stats WHERE session_id = ?').all(this.sessionId) as Array<{ k: string; v: number }>
    const result: Record<string, number> = {}
    for (const row of rows) result[row.k] = Number(row.v)
    return result
  }
}

/** Lazily opens and disposes one session view. */
export class StoreRegistry {
  private readonly stores = new Map<string, CtxStore>()
  private readonly dir: string

  constructor(dir: string) {
    this.dir = dir
  }

  /** Directory holding the shared index and the object sidecars. */
  get directory(): string {
    return this.dir
  }

  /** Get or open the view for one session. */
  get(sessionId: string): CtxStore {
    const existing = this.stores.get(sessionId)
    if (existing !== undefined && !existing.isClosed) return existing
    const store = new CtxStore({ dir: this.dir, sessionId })
    this.stores.set(sessionId, store)
    return store
  }

  /** Peek without opening. */
  peek(sessionId: string): CtxStore | undefined {
    return this.stores.get(sessionId)
  }

  /** Close one session's view. */
  close(sessionId: string): void {
    const store = this.stores.get(sessionId)
    if (store === undefined) return
    store.close()
    this.stores.delete(sessionId)
  }

  /** Close every open view. */
  closeAll(): void {
    for (const store of this.stores.values()) store.close()
    this.stores.clear()
  }
}

/** Resolve the archive directory for a configured override. */
export function resolveArchiveDir(configured: string, home: string): string {
  if (configured.trim().length > 0) return configured
  return join(home, 'dsh-ctx-vm')
}
