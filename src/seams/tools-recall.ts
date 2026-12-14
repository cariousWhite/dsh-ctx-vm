/**
 * `ctx_recall` —the read side of the archive.
 *
 * Paged on purpose: the tool must be able to hand back a 200 KB build log
 * without ever putting 200 KB back into the live context in one call.
 */
import type { Context } from '@deepseek-ai/cordis'
import { shortHandle } from '../core/hash.ts'
import type { StoreRegistry } from '../core/store.ts'
import { projectSession } from '../core/project.ts'
import { buildSidecarOptions, runSidecar } from '../core/sidecar.ts'
import { pendingState, requestSummaryRetry } from '../core/pending.ts'
import type { Logger } from '../log.ts'

/** Default page size, in lines. */
const DEFAULT_LIMIT = 120
/** Hard cap so one call cannot flood the context. */
const MAX_LIMIT = 400

/** Description shown to the model. */
const DESCRIPTION = `Retrieve the exact original bytes of an archived tool output, or search every archived output and frozen block.
Use id "obj:<hash>" (from an object card) to page the original text, or query keywords to find which archive matched.
Add grep with an id to locate text inside one handle (literal, case-insensitive) instead of paging towards it.
Use list to see the handles this session archived, newest first, when a card handle was lost.
Use status for the live zone breakdown and fold counters.
Paging uses 1-based offset and a line limit; the response reports the total line count and whether it was truncated.
For plain objects the page header counts archive positions; a \`read\` object keeps its <path>/<type>/<content> header, and the page says by how many lines it shifts the file's own numbering.`

export const PARAMETERS: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: [],
  properties: {
    id: { type: 'string', description: 'Handle from an object card: "obj:<hash>" or a block id "blk_<hash>".' },
    seq: { type: 'string', description: 'Raw event sequence or range, e.g. "19741" or "17093..17100". Returns the original events verbatim, including reasoning and tool output that a fold dropped, and returns real image blocks for image events.' },
    query: { type: 'string', description: 'Keywords, a file path, a symbol or an error code to search the archive.' },
    offset: { type: 'integer', description: '1-based first line of the page. Defaults to 1.' },
    limit: { type: 'integer', description: `Lines per page. Defaults to ${DEFAULT_LIMIT}, maximum ${MAX_LIMIT}.` },
    status: { type: 'boolean', description: 'Return the live zone breakdown and fold counters instead of a page.' },
    retry: { type: 'string', enum: ['summary'], description: 'Queue a retry of the AI briefing for the last checkpoint that shipped a directory. It runs in the next idle window.' },
    list: { type: 'boolean', description: 'List the handles archived in this session, newest first, one line each. Use it when a card handle was lost.' },
    grep: { type: 'string', description: 'Literal text to find inside one handle (case-insensitive). Use together with id.' },
    before: { type: 'integer', description: 'Context lines before each grep match. Defaults to 2, maximum 10.' },
    after: { type: 'integer', description: 'Context lines after each grep match. Defaults to 4, maximum 10.' },
    kind: { type: 'string', description: 'With list: keep only objects whose kind starts with this prefix, e.g. "tool:bash".' },
  },
}

const OUTPUT_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['kind', 'id', 'lines', 'totalLines', 'truncated', 'text'],
  properties: {
    kind: { type: 'string' },
    id: { type: 'string' },
    lines: { type: 'integer' },
    totalLines: { type: 'integer' },
    truncated: { type: 'boolean' },
    text: { type: 'string' },
  },
}

/** Normalized arguments. */
export interface RecallArgs {
  id?: string
  /** Raw event sequence or range; the only entry point that needs no archive. */
  seq?: string
  query?: string
  offset?: number
  /** Return the live zone breakdown and fold counters instead of a page. */
  status?: boolean
  /** List this session's handles instead of returning a page. */
  list?: boolean
  /** Queue a briefing retry: only `summary` is accepted. */
  retry?: string
  /** Literal, case-insensitive text to locate inside one handle. */
  grep?: string
  before?: number
  after?: number
  /** With `list`: filter by object kind prefix. */
  kind?: string
  limit?: number
}

/** Result handed back to the model. */
export interface RecallValue {
  kind: string
  id: string
  lines: number
  totalLines: number
  truncated: boolean
  text: string
  /** Real image attachments carried by a seq recall, so vision survives the fold. */
  images?: SeqImage[]
}

/**
 * Hard cap on one page. An archived event is single-line JSON, so a line-based
 * `limit` cannot bound it: without this a recall of one folded message could
 * push hundreds of kilobytes back into the context window.
 */
const MAX_PAGE_CHARS = 16 * 1024

/**
 * One line-splitting rule for the whole tool: a trailing newline is not a line.
 * The pager and `grep` used to disagree by one, so a `grep` heading reported
 * 229 lines for an object the pager called 228.
 */
function linesOf(text: string): string[] {
  const all = text.split('\n')
  if (all.length > 0 && all[all.length - 1] === '') all.pop()
  return all
}

function page(text: string, offset: number, limit: number): { text: string; lines: number; totalLines: number; truncated: boolean } {
  const all = linesOf(text)
  const start = Math.max(0, offset - 1)
  const slice = all.slice(start, start + limit)
  // Accumulate whole lines so the reported count is the count actually emitted:
  // a page that says "120 lines" while carrying 32 makes the next `offset: 121`
  // silently skip 88 lines.
  const kept: string[] = []
  let used = 0
  let singleLineCut = false
  for (const line of slice) {
    const cost = (kept.length === 0 ? 0 : 1) + line.length
    if (used + cost > MAX_PAGE_CHARS) {
      if (kept.length === 0) {
        // One line larger than a whole page: return its head, never nothing.
        kept.push(line.slice(0, MAX_PAGE_CHARS))
        singleLineCut = true
      }
      break
    }
    kept.push(line)
    used += cost
  }
  return {
    text: kept.join('\n'),
    lines: kept.length,
    totalLines: all.length,
    truncated: start + kept.length < all.length || singleLineCut,
  }
}

/**
 * Search prints handles this function must accept back. Object hits are indexed
 * under the full hash, blocks under their `blk_` id, so the display form is
 * chosen here and both spellings are tolerated on the way back in.
 */
const GREP_CONTEXT_MAX = 10

/**
 * A `read` object keeps the `<path>`/`<type>`/`<content>` wrapper, so archive
 * line N is file line N-(wrapper length). The page itself shows each line with
 * the file's own number, so without this note the header and the body disagree
 * and a citation like `#L1180` becomes ambiguous.
 */
function envelopeNote(text: string): string {
  const lines = text.split('\n')
  if (!/^<path>/.test(lines[0] ?? '')) return ''
  const index = lines.findIndex((line) => /^<content>\s*$/.test(line))
  if (index < 0) return ''
  const wrapper = index + 1
  return `(archive keeps a ${wrapper}-line <path>/<type>/<content> header: archive line N = file line N-${wrapper}; each line shows the file's own number)\n`
}

/**
 * Locate literal text inside one handle.
 *
 * Matching is a case-insensitive substring, never a regular expression: a
 * model-supplied pattern with nested quantifiers would block the host's single
 * thread, and the plugin must not be able to stall the agent loop. Output obeys
 * the same page cap as any other read.
 */
function grepWithin(text: string, needle: string, before: number, after: number): RecallValue {
  const lines = linesOf(text)
  const lower = needle.toLowerCase()
  const keep = new Set<number>()
  let matches = 0
  for (let index = 0; index < lines.length; index++) {
    if (!(lines[index] ?? '').toLowerCase().includes(lower)) continue
    matches++
    const from = Math.max(0, index - before)
    const to = Math.min(lines.length - 1, index + after)
    for (let cursor = from; cursor <= to; cursor++) keep.add(cursor)
  }
  if (matches === 0) {
    return { kind: 'grep', id: '', lines: 0, totalLines: lines.length, truncated: false, text: `No line contains "${needle}" (searched ${lines.length} lines).` }
  }
  const out: string[] = [`${matches} match${matches === 1 ? '' : 'es'} for "${needle}" of ${lines.length} lines:`]
  let used = 0
  let previous = -2
  for (const index of [...keep].sort((left, right) => left - right)) {
    if (previous >= 0 && index > previous + 1) out.push('  …')
    const row = `${index + 1} | ${lines[index] ?? ''}`
    if (used + row.length + 1 > MAX_PAGE_CHARS) {
      out.push(`  … capped at ${MAX_PAGE_CHARS} chars; ${keep.size} lines matched in total …`)
      break
    }
    out.push(row)
    used += row.length + 1
    previous = index
  }
  return { kind: 'grep', id: '', lines: out.length, totalLines: lines.length, truncated: out.length < keep.size + 1, text: out.join('\n') }
}

function displayHandle(kind: string, id: string): string {
  return kind === 'object' ? `obj:${shortHandle(id, 16)}` : id
}

/** Resolve one handle to its archived text. */
export function resolveHandle(registry: StoreRegistry, sessionId: string, handle: string): { kind: string; id: string; text: string } | undefined {
  const store = registry.get(sessionId)
  // Older search output and a few hand-written notes use the long spellings.
  const normalized = handle.startsWith('object:')
    ? `obj:${handle.slice('object:'.length)}`
    : handle.startsWith('block:')
      ? handle.slice('block:'.length)
      : handle
  if (normalized.startsWith('obj:')) {
    const prefix = normalized.slice(4)
    const found = store.getObjectBodyByPrefix(prefix)
    if (found === undefined) return undefined
    return { kind: 'object', id: `obj:${shortHandle(found.hash, 16)}`, text: found.body.toString('utf8') }
  }
  const block = store.getBlock(normalized)
  if (block === undefined) return undefined
  return { kind: `block:tier${block.tier}`, id: block.id, text: block.text }
}

/** Execute one recall call against the archive. */
export function recall(registry: StoreRegistry, sessionId: string, args: RecallArgs, sessionView?: unknown, zone?: { tailTurns: number; retainTokens: number }, getLlm?: () => unknown, configView?: () => Record<string, unknown>, promptView?: (sessionId: string) => { lastPrompt: number; ceiling: number } | undefined): RecallValue {
  const limit = Math.min(Math.max(1, Math.floor(args.limit ?? DEFAULT_LIMIT)), MAX_LIMIT)
  const offset = Math.max(1, Math.floor(args.offset ?? 1))
  // Four mutually exclusive entry points. Silently picking one used to look
  // like pagination doing nothing, so a second entry key is an explicit error.
  const hasId = typeof args.id === 'string' && args.id.length > 0
  const hasQuery = typeof args.query === 'string' && args.query.length > 0
  const hasRetry = args.retry === 'summary'
  const hasSeq = typeof args.seq === 'string' && args.seq.trim().length > 0
  const entries = [hasId, hasQuery, hasSeq, args.status === true, args.list === true, hasRetry].filter(Boolean).length
  if (entries > 1) {
    return { kind: 'invalid', id: '', lines: 0, totalLines: 0, truncated: false, text: 'Pass exactly one of: id, query, seq, status, list, retry.' }
  }
  // grep and its context knobs address one handle; without an id there is
  // nothing to search, and the generic message would hide that.
  if (!hasId && !hasQuery && args.status !== true && args.list !== true && (typeof args.grep === 'string' || args.before !== undefined || args.after !== undefined)) {
    return { kind: 'invalid', id: '', lines: 0, totalLines: 0, truncated: false, text: 'grep, before and after need an id: pass the handle from a card together with grep.' }
  }
  if (entries === 0) {
    return { kind: 'invalid', id: '', lines: 0, totalLines: 0, truncated: false, text: 'Pass one of: id (a handle), query (keywords), status (zone report) or list (recent handles).' }
  }
  if (hasRetry) {
    // The retry runs in the next idle window: a checkpoint is a surface write,
    // and surface writes do not happen mid-turn.
    const queued = requestSummaryRetry(sessionId)
    return {
      kind: 'retry',
      id: '',
      lines: 0,
      totalLines: 0,
      truncated: false,
      text: queued
        ? 'Briefing retry queued. It runs in the next idle window and replaces the checkpoint that shipped a directory; nothing else is needed.'
        : 'No checkpoint in this session is waiting for a briefing retry.',
    }
  }
  if (typeof args.id === 'string' && args.id.length > 0) {
    const resolved = resolveHandle(registry, sessionId, args.id)
    if (resolved === undefined) {
      // The bytes existed once and were reclaimed by the size cap. Saying so beats
      // the generic miss: otherwise the model keeps trying neighbouring handles
      // and concludes the archive is broken.
      const bare = args.id.replace(/^obj:/, '').toLowerCase()
      if (args.id.startsWith('obj:') && registry.get(sessionId).isEvictedPrefix(bare)) {
        return {
          kind: 'evicted',
          id: args.id,
          lines: 0,
          totalLines: 0,
          truncated: false,
          text: `"${args.id}" was reclaimed by the archive size cap (store.maxBytes). The bytes are gone; the card that named it still describes what it held. Raise store.maxBytes to keep more history.`,
        }
      }
      return {
        kind: 'missing',
        id: args.id,
        lines: 0,
        totalLines: 0,
        truncated: false,
        text: `No archived object or block matches "${args.id}". Use ctx_recall({ query: "<keywords>" }) to locate it.`,
      }
    }
    if (typeof args.grep === 'string' && args.grep.length > 0) {
      const before = Math.min(Math.max(0, Math.floor(args.before ?? 2)), GREP_CONTEXT_MAX)
      const after = Math.min(Math.max(0, Math.floor(args.after ?? 4)), GREP_CONTEXT_MAX)
      return { ...grepWithin(resolved.text, args.grep, before, after), id: resolved.id }
    }
    const paged = page(resolved.text, offset, limit)
    return { kind: resolved.kind, id: resolved.id, ...paged, text: `${envelopeNote(resolved.text)}${paged.text}` }
  }
  if (args.list === true) {
    const rows = registry.get(sessionId).listObjects(limit, typeof args.kind === 'string' && args.kind.length > 0 ? args.kind : undefined)
    if (rows.length === 0) {
      return { kind: 'list', id: '', lines: 0, totalLines: 0, truncated: false, text: 'This session has archived nothing yet. Lower objectify.minBytes to archive more, or check that objectify.enabled is on.' }
    }
    const lines = rows.map((row) => {
      const stamp = new Date(row.createdAt).toISOString().slice(0, 16).replace('T', ' ')
      return `obj:${shortHandle(row.hash, 16)} | ${row.kind} | ${row.bytes}B ${row.lines}L | ${stamp} UTC | ${row.preview ?? ''}`
    })
    return { kind: 'list', id: '', lines: lines.length, totalLines: rows.length, truncated: false, text: lines.join('\n') }
  }
  if (args.status === true) {
    const store = registry.get(sessionId)
    const stats = store.stats()
    const requestContext = (sessionView as { requestContext?: () => Record<string, unknown> } | undefined)?.requestContext?.() ?? {}
    const lines = [
      `folds applied=${stats['folds_applied'] ?? 0} declined=${stats['folds_declined'] ?? 0} forced=${stats['folds_forced'] ?? 0} aggregate=${stats['folds_aggregate_mode'] ?? 0} summarised=${stats['folds_summarised'] ?? 0}`,
      `speculation started=${stats['fold_speculation_started'] ?? 0} committed=${stats['fold_speculation_committed'] ?? 0} discarded=${stats['fold_speculation_discarded'] ?? 0} failed=${stats['fold_speculation_failed'] ?? 0} wasted tokens (est)=${Math.round(Number(stats['fold_speculation_wasted_tokens'] ?? 0))} retried=${stats['fold_summary_retried'] ?? 0}`,
      (() => {
        const state = pendingState(sessionId)
        const parts = [`pending=${state.state ?? 'none'}`]
        if (state.retryReady) parts.push('retry=available')
        if (state.retryQueued) parts.push('retry=queued')
        return parts.join(' ')
      })(),
      `saved tokens (est)=${Math.round(Number(stats['fold_saved_tokens_est'] ?? 0))} checkpoint tokens (est)=${Math.round(Number(stats['folded_tokens_est'] ?? 0))} sidecar tokens (est)=${Math.round(Number(stats['fold_sidecar_tokens_est'] ?? 0))}`,
      `objects=${store.countObjects()}  archive=${(store.archiveBytes() / 1048576).toFixed(1)}MB`,
      // Echo the values the seams actually read. Without this a settings write
      // that never reached the running plugin looks exactly like one that did.
      ...(configView === undefined
        ? []
        : [`config ${Object.entries(configView()).map(([key, value]) => `${key}=${String(value)}`).join(' ')}`]),
      // Surface why summaries degrade: the reason counter is the only place a
      // provider rejection or an empty stream is recorded.
      ...Object.entries(stats)
        .filter(([key, value]) => key.startsWith('fold_sidecar_fail:') && Number(value) > 0)
        .map(([key, value]) => `${key}=${value}`),
      `sidecar llm=${getLlm?.() === undefined ? 'absent' : 'available'} provider=${String(requestContext['provider'] ?? '-')} model=${String(requestContext['model'] ?? '-')} window=${String(requestContext['contextWindow'] ?? '-')} maxOut=${String(requestContext['maxTokens'] ?? '-')}`,
    ]
    const session = sessionView as { surface?: { nodes?: readonly number[] }; eventAt?: (seq: number) => unknown } | undefined
    if (session?.surface?.nodes !== undefined && typeof session.eventAt === 'function') {
      const projection = projectSession(session as never, { tailTurns: zone?.tailTurns ?? 2, retainTokens: zone?.retainTokens ?? 0 })
      const totals = new Map<number, { nodes: number; tokens: number }>()
      for (const node of projection.snapshot.nodes) {
        const bucket = totals.get(node.zone) ?? { nodes: 0, tokens: 0 }
        bucket.nodes += 1
        bucket.tokens += node.estTokens
        totals.set(node.zone, bucket)
      }
      const zones = [0, 1, 2, 3]
        .map((zone) => {
          const bucket = totals.get(zone) ?? { nodes: 0, tokens: 0 }
          return `zone${zone}=${bucket.tokens}tok/${bucket.nodes}nodes`
        })
        .join(' ')
      lines.unshift(zones)
      // The cap can only govern the events the plugin is able to fold. When a
      // profile carries a large tool surface, the static base alone can approach
      // or exceed the cap, and a bare "over the ceiling" reading would look like
      // a broken plugin instead of an unreachable target.
      const prompt = promptView?.(sessionId)
      if (prompt !== undefined && prompt.lastPrompt > 0) {
        const events = [...totals.values()].reduce((sum, bucket) => sum + bucket.tokens, 0)
        const overhead = Math.max(0, prompt.lastPrompt - events)
        const heavy = overhead >= prompt.ceiling * 0.7 && prompt.ceiling > 0 ? ' base-heavy' : ''
        lines.unshift(`prompt last=${prompt.lastPrompt} events=${events} overhead=${overhead} ceiling=${prompt.ceiling}${heavy}`)
      }
    }
    return { kind: 'status', id: '', lines: lines.length, totalLines: lines.length, truncated: false, text: lines.join('\n') }
  }
  if (typeof args.query === 'string' && args.query.length > 0) {
    const hits = registry.get(sessionId).search(args.query, 5)
    if (hits.length === 0) {
      return { kind: 'search', id: '', lines: 0, totalLines: 0, truncated: false, text: `No archived entry matches "${args.query}".` }
    }
    const lines = hits.map((hit) => `${displayHandle(hit.refKind, hit.refId)}${hit.path.length > 0 ? ` (${hit.path})` : ''} —${hit.snippet.trim()}`)
    return { kind: 'search', id: '', lines: lines.length, totalLines: hits.length, truncated: false, text: lines.join('\n') }
  }
  return { kind: 'invalid', id: '', lines: 0, totalLines: 0, truncated: false, text: 'Pass either id or query.' }
}

/** Mount the tool; returns its disposer. */
export function installRecallTool(ctx: Context, deps: { registry: StoreRegistry; log: Logger; zone?: { tailTurns: number; retainTokens: number }; getLlm?: () => unknown; configView?: () => Record<string, unknown>; promptView?: (sessionId: string) => { lastPrompt: number; ceiling: number } | undefined }): () => void {
  const tools = ctx.get('tools')
  if (tools === undefined) {
    deps.log.info('tools service unavailable; ctx_recall not registered')
    return () => {}
  }
  return tools.register({
    name: 'ctx_recall',
    description: DESCRIPTION,
    parameters: PARAMETERS,
    output: {
      schema: OUTPUT_SCHEMA,
      render: (args: unknown, value: unknown) => {
        const result = value as RecallValue
        // Naming the page and the next offset turns a silent truncation into an
        // instruction; the caller no longer has to do the arithmetic from `lines`.
        const asked = (args as { offset?: unknown } | undefined)?.offset
        const start = typeof asked === 'number' ? asked : 1
        const next = start + result.lines
        const header = `${result.kind} ${result.id} —lines ${result.lines}/${result.totalLines}${result.truncated ? ` (page ${start}-${next - 1}; next offset=${next})` : ''}`
        const blocks: Array<Record<string, unknown>> = [{ type: 'text', text: `${header}\n${result.text}` }]
        // An image comes back as an image: a description of a screenshot is not a screenshot.
        for (const image of result.images ?? []) {
          blocks.push({ type: 'image', attachment: { attachmentId: image.attachmentId, mediaType: image.mediaType } })
        }
        return blocks as never
      },
    },
    execute: async (args: unknown, exec: { agent?: { session?: { id: unknown } } }): Promise<RecallValue> => {
      const session = exec.agent?.session
      if (session === undefined) throw new Error('ctx_recall requires an owning agent session')
      const run = (query: string): RecallValue =>
        recall(deps.registry, String(session.id), { ...((args ?? {}) as RecallArgs), query }, session, deps.zone, deps.getLlm, deps.configView, deps.promptView)
      const askedSeq = (args as { seq?: unknown } | undefined)?.seq
      if (typeof askedSeq === 'string' && askedSeq.trim().length > 0) {
        // Raw history by sequence: the harness log is the source of truth, so this
        // needs no archive, no block and no fold.
        const read = readSeq(session, askedSeq, MAX_LIMIT)
        const body = read.events.map((event) => `seq=${event.seq} ${event.type}\n${event.text}`).join('\n\n')
        const notes: string[] = []
        if (read.missing.length > 0) notes.push(`not in this session: ${read.missing.join(', ')}`)
        if (read.images.length > 0) notes.push(`${read.images.length} image attachment(s) returned as images`)
        return {
          kind: read.events.length > 0 ? 'seq' : 'missing',
          id: askedSeq,
          lines: read.events.length,
          totalLines: read.events.length,
          truncated: false,
          text: [body, ...notes].filter((part) => part.length > 0).join('\n\n'),
          ...(read.images.length === 0 ? {} : { images: read.images }),
        }
      }
      const value = recall(deps.registry, String(session.id), (args ?? {}) as RecallArgs, session, deps.zone, deps.getLlm, deps.configView, deps.promptView)
      // A lexical index answers identifiers perfectly and concepts badly. Only a
      // zero-hit search is worth one small side request: a hit already succeeded,
      // and a wrong expansion would cost more than the miss.
      const asked = (args ?? {}) as RecallArgs
      if (value.kind !== 'search' || value.lines !== 0 || deps.getLlm === undefined || typeof asked.query !== 'string') return value
      if (deps.registry.get(String(session.id)).countObjects() === 0) return value
      const llm = deps.getLlm() as { stream(options: Record<string, unknown>): AsyncIterable<unknown> } | undefined
      if (llm === undefined) return value
      const expanded = await expandQuery(llm, session, asked.query)
      if (expanded === undefined) return value
      const retry = run(expanded)
      if (retry.kind !== 'search' || retry.lines === 0) return value
      return { ...retry, text: `(expanded from "${asked.query}" to "${expanded}")\n${retry.text}` }
    },
  })
}

/** Expansion budget: short enough to sit inside an ordinary tool call. */
const EXPAND_TIMEOUT_MS = 3_000

/** One original event, rendered for a model that will read it. */
export interface SeqEventView {
  seq: number
  type: string
  text: string
}

/** An image carried by a recalled event, handed back as a real attachment. */
export interface SeqImage {
  seq: number
  attachmentId: string
  mediaType: string
}

/**
 * Parse `"17"`, `"17..25"` or `"17,19"` into a bounded list of seqs.
 *
 * A recall is a deliberate read of history, so the range is clamped rather than
 * trusted: one call must never page a hundred thousand events into the context.
 */
export function parseSeqSpec(spec: string, max = MAX_LIMIT): number[] {
  const seqs: number[] = []
  for (const part of spec.split(',')) {
    const piece = part.trim()
    if (piece.length === 0) continue
    const range = /^(\d+)\s*\.\.\s*(\d+)$/.exec(piece)
    if (range !== null) {
      const from = Number(range[1])
      const to = Number(range[2])
      if (!Number.isFinite(from) || !Number.isFinite(to) || to < from) continue
      for (let seq = from; seq <= to && seqs.length < max; seq++) seqs.push(seq)
      continue
    }
    const single = Number(piece)
    if (Number.isFinite(single) && single >= 0 && seqs.length < max) seqs.push(single)
  }
  return seqs
}

/** Text of one event's message content, including blocks a fold would have dropped. */
function eventText(data: unknown): string {
  if (typeof data !== 'object' || data === null) return ''
  const record = data as { message?: { content?: unknown }; content?: unknown }
  const content = record.message?.content ?? record.content
  if (!Array.isArray(content)) return JSON.stringify(data).slice(0, 2_000)
  const parts: string[] = []
  for (const block of content) {
    if (typeof block !== 'object' || block === null) continue
    const typed = block as { type?: unknown; text?: unknown }
    const label = typeof typed.type === 'string' ? typed.type : 'block'
    if (typeof typed.text === 'string' && typed.text.length > 0) parts.push(`[${label}] ${typed.text}`)
    else parts.push(`[${label}]`)
  }
  return parts.join('\n')
}

/**
 * Read raw events by seq — the load-bearing half of "nothing is ever lost".
 *
 * A fold removes events from the model's view, never from the harness log. This
 * is how a reader gets them back: verbatim reasoning, verbatim tool output, and
 * image attachments as attachments rather than as a description of themselves.
 */
export function readSeq(session: unknown, spec: string, limit = MAX_LIMIT): { events: SeqEventView[]; images: SeqImage[]; missing: number[] } {
  const view = session as { eventAt?: (seq: number) => { type?: unknown; data?: unknown } | undefined }
  const seqs = parseSeqSpec(spec, limit)
  const events: SeqEventView[] = []
  const images: SeqImage[] = []
  const missing: number[] = []
  for (const seq of seqs) {
    const event = view.eventAt?.(seq)
    if (event === undefined) {
      missing.push(seq)
      continue
    }
    const type = typeof event.type === 'string' ? event.type : '?'
    events.push({ seq, type, text: eventText(event.data) })
    const data = event.data as { message?: { content?: unknown }; content?: unknown } | undefined
    const content = data?.message?.content ?? data?.content
    if (!Array.isArray(content)) continue
    for (const block of content) {
      if (typeof block !== 'object' || block === null) continue
      const record = block as { type?: unknown; attachment?: { attachmentId?: unknown; mimeType?: unknown; mediaType?: unknown } }
      if (record.type !== 'image') continue
      const id = record.attachment?.attachmentId
      if (typeof id !== 'string') continue
      images.push({ seq, attachmentId: id, mediaType: String(record.attachment?.mimeType ?? record.attachment?.mediaType ?? 'image/png') })
    }
  }
  return { events, images, missing }
}

/**
 * Rewrite a query that matched nothing into a few lexical alternatives.
 *
 * Silent by construction: a timeout, a refusal, a provider error or an unusable
 * answer all degrade to the original empty result, because a failed expansion must
 * never be worse than having not tried.
 */
async function expandQuery(
  llm: { stream(options: Record<string, unknown>): AsyncIterable<unknown> },
  session: unknown,
  query: string,
): Promise<string | undefined> {
  const context = (session as { requestContext?: () => Record<string, unknown> } | undefined)?.requestContext?.() ?? {}
  const provider = context['provider']
  const model = context['model']
  if (provider === undefined || model === undefined) return undefined
  try {
    const options = buildSidecarOptions({
      provider: String(provider),
      model: String(model),
      prefix: [],
      instruction: `Rewrite the search below into 3-6 alternative search terms for a lexical index. Output the terms on one line, space separated, no explanation. Keep identifiers verbatim and add both Chinese and English wording where both are plausible.\n${query}`,
      maxTokens: 80,
    })
    // Its own short deadline: a search must not inherit the fold sidecar's 15s.
    const result = await runSidecar(llm, options, EXPAND_TIMEOUT_MS)
    if (!result.ok) return undefined
    const term = result.text.replace(/\s+/g, ' ').trim()
    return term.length === 0 || term.length > 400 ? undefined : term
  } catch {
    return undefined
  }
}
