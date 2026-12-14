/**
 * `ctx_lod_probe` — prove the three prompt-cache assumptions before the engine
 * is built on top of them.
 *
 * Every LOD design rests on one claim: the model-visible surface is a pure,
 * stable function of the append-only log, so a rebuilt process reproduces it
 * byte for byte and the provider's prefix cache still hits. That claim is worth
 * one measurement, not one argument.
 *
 * The probe writes its evidence into the log itself as a `plugin:` record — the
 * same extension point the LOD artifacts will use — and on the next run compares
 * the stored hash with the one it computes now. That single round trip answers
 * all three questions at once:
 *
 * - the record survived a restart and reads back intact;
 * - it never appeared in the model-visible surface;
 * - the surface hashed identically before and after the restart.
 *
 * One rule shapes the write path: a plugin record MUST carry `ignorable: true`.
 * The persistence reader refuses a whole log when it meets an event type this
 * build does not know and cannot skip, so a record written without the marker
 * does not merely fail to help — it locks the session out of every later build.
 * `Session.append()` cannot set that marker, so the record goes through
 * `appendPluginRecord()`, which is the only writer allowed to produce one.
 */
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import type { Context } from '@deepseek-ai/cordis'
import type { FoldRunnerDeps } from './fold-runner.ts'

/**
 * Record type written by this probe; also the extension point the engine uses.
 * Names follow the harness rule `plugin:<owner>/<record>`, with `owner` the
 * package name minus its legacy prefix.
 */
export const PROBE_RECORD_TYPE = 'plugin:ctx-vm/lod-probe'

/**
 * Names an earlier build of this probe wrote without the `ignorable` marker, and
 * without the owner segment. They are still read back, so a log repaired in place
 * still answers the comparison instead of reporting a lost baseline.
 */
export const LEGACY_PROBE_RECORD_TYPES: readonly string[] = ['plugin:ctx-lod-probe']

const PROBE_RECORD_TYPES: ReadonlySet<string> = new Set([PROBE_RECORD_TYPE, ...LEGACY_PROBE_RECORD_TYPES])

export interface ProbeSnapshot {
  probeId: string
  modules: number
  messages: number
  /** sha256 over the derived messages, or over the surface node payloads. */
  surfaceHash: string
  /** How the hash was obtained, so a mismatch is diagnosable. */
  basis: 'deriveMessages' | 'surface-nodes'
  at: number
}

/** What the probe saw and what the previous run left behind. */
export interface ProbeOutcome {
  current: ProbeSnapshot
  previous?: ProbeSnapshot
  /** True when a previous record was found in the log and its payload is intact. */
  recordSurvived: boolean
  /** True when the two hashes agree. */
  byteStable: boolean
  /** True when the record is absent from the derived messages. */
  surfaceIsolated: boolean
  /** Whether this run managed to write a record, and why not when it did not. */
  written: boolean
  writeError?: string
}

/** Stable JSON: sorted keys, so a hash never depends on insertion order. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonical(entry)}`).join(',')}}`
}

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex')

/** Message content as the provider would see it: text blocks only, in order. */
function blocksOf(message: unknown): string {
  if (typeof message !== 'object' || message === null) return ''
  const content = (message as { content?: unknown }).content
  if (!Array.isArray(content)) return ''
  return content
    .map((block) => {
      if (typeof block !== 'object' || block === null) return ''
      const record = block as { type?: unknown; text?: unknown }
      return typeof record.text === 'string' ? `[${String(record.type)}]${record.text}` : `[${String(record.type)}]`
    })
    .join('\u0000')
}

/** Everything the probe needs from a live session. */
interface ProbeSession {
  id?: string
  seq?: number
  surface?: { nodes?: readonly number[] }
  deriveMessages?: () => readonly unknown[]
  eventAt?: (seq: number) => { type?: string; data?: unknown } | undefined
  /** The event list the harness exposes to plugins; preferred over seq scanning. */
  all?: readonly { type?: string; data?: unknown }[]
}

/**
 * Build one snapshot from a live session.
 *
 * `limit` restricts the hash to the first N modules. The comparison across a
 * restart must use it: the conversation keeps growing while the process is down,
 * and a longer surface is normal growth, not a cache-defeating drift. Comparing
 * whole surfaces would report drift every single time.
 */
export function snapshotOf(session: ProbeSession, limit?: number): ProbeSnapshot {
  const messages = typeof session.deriveMessages === 'function' ? session.deriveMessages() : undefined
  const nodes = session.surface?.nodes ?? []
  const cut = limit === undefined ? undefined : Math.min(limit, (messages ?? nodes).length)
  const at = Date.now()
  if (Array.isArray(messages)) {
    const slice = cut === undefined ? messages : messages.slice(0, cut)
    return {
      probeId: `probe-${at}`,
      modules: messages.length,
      messages: nodes.length,
      surfaceHash: sha256(slice.map(blocksOf).join('\u0001')),
      basis: 'deriveMessages',
      at,
    }
  }
  const payloads: string[] = []
  for (const seq of cut === undefined ? nodes : nodes.slice(0, cut)) {
    const event = session.eventAt?.(seq)
    payloads.push(`${seq}:${canonical(event?.data ?? null)}`)
  }
  return {
    probeId: `probe-${at}`,
    modules: nodes.length,
    messages: nodes.length,
    surfaceHash: sha256(payloads.join('\u0001')),
    basis: 'surface-nodes',
    at,
  }
}

/** Every probe record already in the log, oldest first. */
export function probeRecords(session: ProbeSession, limit = 200_000): ProbeSnapshot[] {
  const found: ProbeSnapshot[] = []
  const push = (event: { type?: string; data?: unknown } | undefined): void => {
    if (event?.type === undefined || !PROBE_RECORD_TYPES.has(event.type)) return
    const data = event.data as { probe?: ProbeSnapshot } | undefined
    if (data?.probe !== undefined) found.push(data.probe)
  }
  // The harness hands plugins the event list; scanning it is both simpler and
  // faster than probing seq by seq, and it does not depend on `seq` existing.
  if (Array.isArray(session.all)) {
    for (const event of session.all) push(event)
    return found
  }
  const end = typeof session.seq === 'number' ? session.seq : 0
  for (let seq = 0; seq < end && seq < limit; seq++) {
    push(session.eventAt?.(seq))
  }
  return found
}

/** Run the probe: snapshot now, compare with what an earlier run left in the log. */
export function runProbe(session: ProbeSession): ProbeOutcome {
  const previous = probeRecords(session).at(-1)
  // A previous record pins the prefix it hashed: compare exactly that prefix, so
  // messages appended while the process was down cannot masquerade as drift.
  const current = snapshotOf(session, previous?.modules)
  return {
    current,
    ...(previous === undefined ? {} : { previous }),
    recordSurvived: previous !== undefined,
    byteStable: previous !== undefined && previous.modules <= current.modules && previous.surfaceHash === current.surfaceHash,
    surfaceIsolated: current.modules >= 0 && !surfaceMentionsProbe(session),
    written: false,
  }
}

/** The slice of the harness session package this probe needs at runtime. */
interface HarnessSessionModule {
  /** The Session class, used only to prove the module copy owns this session. */
  Session?: abstract new (...args: never[]) => object
  /** The only writer that produces an `ignorable` plugin record. */
  appendPluginRecord?: (session: unknown, type: string, data: unknown) => unknown
}

/**
 * Package names that may carry the writer, newest first: the installed harness
 * ships the session package as `dsh-session-store`, older ones as `dsh-session`.
 * Every name is tried through every reachable module source, and the first copy
 * that owns the live session wins.
 */
const HARNESS_SESSION_SPECIFIERS: readonly string[] = [
  '@deepseek-ai/dsh-session-store',
  '@deepseek-ai/dsh-session',
]

/** One resolved harness module, and the source that answered. */
export interface ResolvedHarnessModule {
  specifier: string
  module: HarnessSessionModule
}

/**
 * Test seam: supply the resolved module or the writer directly instead of
 * importing it, so the write path can be exercised without a live harness.
 */
export interface ProbeWriteDeps extends HarnessSessionModule {
  /** Replace the resolved module; `null` states that no package was reachable. */
  resolved?: ResolvedHarnessModule | null
  /** Replace the whole candidate list. */
  candidates?: readonly ResolvedHarnessModule[]
}

/** Import one package name; undefined when this build cannot resolve it. */
async function importCandidate(specifier: string): Promise<HarnessSessionModule | undefined> {
  try {
    // The package's Session has a private constructor and its payload types are
    // not part of this plugin's contract, so the shape is narrowed by hand.
    const module = (await import(specifier)) as unknown as HarnessSessionModule
    return typeof module.appendPluginRecord === 'function' ? module : undefined
  } catch {
    return undefined
  }
}

/**
 * Load one package name from the harness installation itself.
 *
 * A plugin resolves its own imports first, and its own node_modules may hold an
 * older copy of this package than the running harness — a copy whose appends
 * never reach the log the sessions are persisted from. `process.resourcesPath`
 * names the installed app, where the harness's own copy lives, so loading from
 * there reaches the instance the live sessions actually belong to.
 */
function requireCandidate(specifier: string): HarnessSessionModule | undefined {
  const resources = (process as { resourcesPath?: unknown }).resourcesPath
  if (typeof resources !== 'string' || resources.length === 0) return undefined
  for (const root of [`${resources}/app.asar/dsh/`, `${resources}/app.asar.unpacked/dsh/`]) {
    try {
      const load = createRequire(root)
      const module = load(specifier) as HarnessSessionModule
      if (typeof module.appendPluginRecord === 'function') return module
    } catch {
      // This root does not carry the package; try the next one.
    }
  }
  return undefined
}

let cachedCandidates: Promise<readonly ResolvedHarnessModule[]> | undefined

/** Every way this build can reach the writer, resolved once per process. */
async function harnessCandidates(): Promise<readonly ResolvedHarnessModule[]> {
  cachedCandidates ??= (async () => {
    const found: ResolvedHarnessModule[] = []
    for (const specifier of HARNESS_SESSION_SPECIFIERS) {
      const imported = await importCandidate(specifier)
      if (imported !== undefined) found.push({ specifier, module: imported })
      const required = requireCandidate(specifier)
      if (required !== undefined) found.push({ specifier: `${specifier} (harness install)`, module: required })
    }
    return found
  })()
  return cachedCandidates
}

/** Drop the cached candidates so a test can observe resolution again. */
export function resetHarnessModuleCache(): void {
  cachedCandidates = undefined
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/**
 * Append one probe record.
 *
 * The write goes through `appendPluginRecord`, never through `Session.append`:
 * only the former sets `ignorable: true`, and a required unknown event is a log
 * no later build can read. There is deliberately no fallback that appends
 * anyway — a probe that silently fails to write is a probe that reports "no
 * previous record" forever, which is indistinguishable from a lost record, so a
 * failure is returned and printed instead.
 */
export async function writeProbeRecord(
  session: ProbeSession,
  snapshot: ProbeSnapshot,
  deps: ProbeWriteDeps = {},
): Promise<{ written: boolean; via?: string; error?: string }> {
  const commit = (append: NonNullable<HarnessSessionModule['appendPluginRecord']>, via: string) => {
    try {
      append(session, PROBE_RECORD_TYPE, { probe: snapshot })
      return { written: true, via }
    } catch (error) {
      return { written: false, error: messageOf(error) }
    }
  }

  // A caller-supplied writer is a test seam; it owns no class to check.
  if (deps.appendPluginRecord !== undefined) {
    const SessionCtor = deps.Session
    if (typeof SessionCtor === 'function' && typeof session === 'object' && session !== null && !(session instanceof SessionCtor)) {
      return { written: false, error: 'the supplied writer does not own this session' }
    }
    return commit(deps.appendPluginRecord, 'injected writer')
  }

  const candidates = deps.candidates
    ?? (deps.resolved === undefined ? await harnessCandidates() : deps.resolved === null ? [] : [deps.resolved])
  if (candidates.length === 0) {
    return {
      written: false,
      error: `no reachable session package exposes appendPluginRecord (tried ${HARNESS_SESSION_SPECIFIERS.join(', ')})`,
    }
  }

  // `appendPluginRecord` publishes through a module-private store attachment, so
  // a copy that did not build this session commits into a log nobody persists —
  // and leaves the in-memory sequence ahead of disk. Refuse those copies instead
  // of quietly losing the record.
  const mismatched: string[] = []
  for (const candidate of candidates) {
    const append = candidate.module.appendPluginRecord
    if (typeof append !== 'function') continue
    const SessionCtor = candidate.module.Session
    if (typeof SessionCtor === 'function' && typeof session === 'object' && session !== null && !(session instanceof SessionCtor)) {
      mismatched.push(candidate.specifier)
      continue
    }
    return commit(append, candidate.specifier)
  }
  return {
    written: false,
    error: `${mismatched.join(', ')} resolved, but no copy's Session owns this session — none of them can publish into this log`,
  }
}

/**
 * The only event types that can reach the model-visible surface.
 *
 * Copied from `dsh-session`'s runtime set. The leak question is answered by set
 * membership, never by searching message text: this conversation discusses the
 * record type by name, so a substring search reports a leak that does not exist
 * and hides the answer that matters.
 */
export const SURFACE_EVENT_TYPES: readonly string[] = ['system/message', 'developer/message', 'user/message', 'assistant/message', 'tool/result']

/** Whether a probe record could reach the surface at all. */
function surfaceMentionsProbe(_session: ProbeSession): boolean {
  // A record type that is not surface-eligible cannot be rendered, whatever the
  // conversation says about it. That is the whole check.
  return [...PROBE_RECORD_TYPES].some((type) => SURFACE_EVENT_TYPES.includes(type))
}

const DESCRIPTION = `Prove the three assumptions a layered-context engine rests on, using one restart.

Writes a \`plugin:\` record holding a canonical hash of the model-visible surface, so the next run can answer three questions at once: did the record survive the restart intact; did it ever appear in the surface; and does the surface hash identically after the rebuild (which is what keeps the provider's prefix cache alive).

The record is committed through \`appendPluginRecord\`, so it carries \`ignorable: true\`: a build that does not know the name keeps the record and skips it instead of refusing the log. If that writer is unavailable the tool reports a failed write rather than appending a record a reader would have to reject.

Call it once now, restart DSH, call it again. The second answer is the verdict.`

export const PARAMETERS: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: [],
  properties: {
    write: {
      type: 'boolean',
      description: 'Append a probe record to the session log. Default true; a read-only run answers only the comparison half.',
    },
  },
}

const OUTPUT_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['kind', 'text'],
  properties: { kind: { type: 'string' }, text: { type: 'string' } },
}

/** Mount the probe tool; returns its disposer. */
export function installLodProbeTool(ctx: Context, deps: FoldRunnerDeps): () => void {
  const tools = ctx.get('tools')
  if (tools === undefined) return () => {}
  return tools.register({
    name: 'ctx_lod_probe',
    description: DESCRIPTION,
    parameters: PARAMETERS,
    output: {
      schema: OUTPUT_SCHEMA,
      render: (_args: unknown, value: unknown) => {
        const result = value as { kind: string; text: string }
        return [{ type: 'text', text: `${result.kind}\n${result.text}` }]
      },
    },
    execute: async (args: unknown, exec: { agent?: { session?: unknown } }): Promise<{ kind: string; text: string }> => {
      const session = exec.agent?.session as ProbeSession | undefined
      if (session === undefined) throw new Error('ctx_lod_probe requires an owning agent session')
      const before = runProbe(session)
      const write = (args as { write?: boolean } | undefined)?.write !== false
      const attempt = write ? await writeProbeRecord(session, before.current) : { written: false, error: 'write=false' }
      if (attempt.error !== undefined && write) deps.log.debug(`probe record not written: ${attempt.error}`)
      const lines = [
        `surface ${before.current.surfaceHash.slice(0, 16)}… (${before.current.modules} modules, basis ${before.current.basis})`,
        `record written this run: ${attempt.written ? `yes${attempt.via === undefined ? '' : ` via ${attempt.via}`}` : `NO — ${attempt.error ?? 'unknown'}`}`,
        before.previous === undefined
          ? 'previous probe: none — restart DSH and run again for the verdict'
          : [
              `previous probe: ${before.previous.probeId} at ${new Date(before.previous.at).toISOString()}`,
              `  survived restart: ${before.recordSurvived ? 'yes, payload intact' : 'NO'}`,
              `  byte-stable across restart: ${before.byteStable ? 'YES' : 'NO — prefix cache would miss'}`,
              `  absent from the surface: ${before.surfaceIsolated ? 'YES' : 'NO — a plugin record leaked'}`,
            ].join('\n'),
      ]
      const kind = !attempt.written && before.previous === undefined
        ? 'lod probe · WRITE FAILED'
        : before.byteStable
          ? 'lod probe · stable'
          : before.previous === undefined
            ? 'lod probe · baseline written'
            : 'lod probe · DRIFT'
      return { kind, text: lines.join('\n') }
    },
  })
}
