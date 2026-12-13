/**
 * Deterministic folding.
 *
 * Two hard-won properties:
 *
 * 1. The fold consumes the **entire** Zone 2 run up to the protected tail. A
 *    partial fold at the head leaves everything behind it in the busted suffix,
 *    so the replacement costs a full-price re-read of the conversation.
 * 2. The checkpoint must carry *semantic* landmarks, not just counts. A pure
 *    `turn 3: 38 messages` line is near-zero entropy: the model cannot tell that
 *    a constraint, a decision or an error ever happened, so it never calls
 *    `ctx_recall` —silent amnesia. Every folded turn therefore contributes its
 *    user intent, its final conclusion, the files it touched and its errors.
 */
import { sha256Hex, shortHandle } from './hash.ts'
import { estimateTokens } from './tokens.ts'
import { blockIdFor, type MemberKind } from './store.ts'
import type { ProjectEvent, SessionProjection } from './project.ts'
import type { ProjectedNode } from './planner.ts'
import { textOfEvent } from './project.ts'

/** One planned index line, before any archive handle exists. */
export interface FoldDraftEntry {
  seq: number
  /** Turn this entry belongs to, back-filled right-to-left like the projector. */
  turn: number
  label: string
  bytes: number
  role: 'user' | 'assistant' | 'tool' | 'developer' | 'other'
  /** User intent (first 80 chars) or assistant conclusion (last 120 chars). */
  excerpt: string
  /** Tool-call arguments flattened to text: the only place a subagent name lives. */
  detail: string
  files: string[]
  error: boolean
}

/** How the checkpoint body is rendered. */
export type FoldMode = 'index' | 'aggregate'

/** A planned range with no side effects yet. */
export interface FoldDraft {
  startSeq: number
  endSeq: number
  shadowedSeqs: number[]
  nodeCount: number
  groups: number[]
  entries: FoldDraftEntry[]
  mode: FoldMode
  /** Estimated size of what actually replaces the range. */
  estimatedTokens: number
  /** Old Zone 1 checkpoints absorbed by this fold (replaced by one-line pointers). */
  absorbedLines: string[]
  /**
   * Bodies of the absorbed checkpoints. A summary is merged, never re-told: an
   * LLM re-summarising an old summary is a game of telephone, and after three
   * consolidations the facts are gone.
   */
  absorbedTexts: string[]
  /** Block ids of the absorbed checkpoints, for lineage. */
  absorbedBlockIds: string[]
  /** Agents named by the absorbed checkpoints; their state must survive. */
  carriedAgents: Set<string>
}

/** A materialised replacement, ready to commit. */
export interface FoldPlan {
  startSeq: number
  endSeq: number
  shadowedSeqs: number[]
  nodeCount: number
  groups: number[]
  mode: FoldMode
  /** Body that goes into the checkpoint message. */
  text: string
  /** Full per-message index, stored as the block body for `ctx_recall`. */
  fullIndex: string
  /** Deterministic id of the T1 block that will hold the full index. */
  blockId: string
  tokens: number
  objectHandles: string[]
  /** Old blocks absorbed into this checkpoint, for lineage bookkeeping. */
  absorbedBlockIds: string[]
  /** True when the body came from the LLM summary rather than the directory. */
  summarised?: boolean
  /** One-line description of what the body holds; folded into the notice label. */
  summaryLabel: string
  /**
   * How the briefing was produced, as a closed set. A receipt reads this
   * instead of parsing `summaryLabel`: the label is prose for a human, and
   * prose that has to be parsed is prose that silently mislabels a fold the day
   * someone rewords it.
   */
  summaryState: 'ai' | 'ai-truncated' | 'directory' | 'failed'
  /** Why the briefing is missing, when `summaryState` is `failed`. */
  summaryFailure?: string
}

/** Structural read side a fold caller needs. */
export interface FoldSource {
  eventAt(seq: number): ProjectEvent | undefined
}

/** Options for {@link planFoldDraft}. */
export interface FoldPlanOptions {
  /** Above this, the checkpoint switches to the per-turn aggregate form. */
  maxIndexTokens: number
  /** Smallest useful fold. */
  minNodes: number
  /**
   * Zone 1 above this many tokens is absorbed into the next fold. Each absorbed
   * checkpoint collapses to a one-line pointer: its detail already lives in the
   * block it cites, so nothing is lost while the ledger stops growing.
   */
  consolidateTokens?: number
}

/** Content blocks of an assistant message, when present. */
function assistantContent(event: ProjectEvent): unknown[] | undefined {
  if (event.data === null || typeof event.data !== 'object') return undefined
  const content = (event.data as { message?: { content?: unknown[] } }).message?.content
  return Array.isArray(content) ? content : undefined
}

/** One-line summary of an event, deterministic and bounded. */
export function describeEvent(event: ProjectEvent, limit = 64): string {
  const text = textOfEvent(event).replace(/\s+/g, ' ').trim()
  const short = text.length === 0 ? '' : text.length <= limit ? text : `${text.slice(0, limit - 1)}…`
  switch (event.type) {
    case 'user/message':
      return `user: "${short}"`
    case 'assistant/message': {
      const content = assistantContent(event)
      const toolCalls = Array.isArray(content) ? content.filter((block) => block !== null && typeof block === 'object' && (block as { type?: string }).type === 'tool-call').length : 0
      if (toolCalls > 0) return `assistant: ${toolCalls} tool call${toolCalls === 1 ? '' : 's'}${short.length > 0 ? `, "${short}"` : ''}`
      return `assistant: "${short}"`
    }
    case 'tool/result':
      return `tool result: ${short.length > 0 ? `"${short}"` : '(empty)'}`
    case 'developer/message':
      return `developer: "${short}"`
    default:
      return `${event.type}: "${short}"`
  }
}

/** Files an assistant message asked a tool to touch. */
function filesOf(event: ProjectEvent): string[] {
  const content = assistantContent(event)
  if (content === undefined) return []
  const found = new Set<string>()
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    if ((block as { type?: string }).type !== 'tool-call') continue
    const args = (block as { arguments?: unknown }).arguments
    const raw = typeof args === 'string' ? args : ''
    for (const match of raw.matchAll(/"(?:path|file_path|filePath|filename|file|target)"\s*:\s*"([^"]{1,240})"/g)) {
      const value = match[1]
      if (value !== undefined) found.add(value)
    }
  }
  return [...found].slice(0, 6)
}

/** Turn carried by the event itself, when it has one. */
function turnOf(event: ProjectEvent): number | undefined {
  if (event.data === null || typeof event.data !== 'object') return undefined
  const turn = (event.data as { turn?: unknown }).turn
  return typeof turn === 'number' && Number.isSafeInteger(turn) ? turn : undefined
}

/** Whether a tool result reported a failure. */
function isErrorEvent(event: ProjectEvent): boolean {
  if (event.type !== 'tool/result' || event.data === null || typeof event.data !== 'object') return false
  const message = (event.data as { message?: { isError?: unknown } }).message
  return message?.isError === true
}

/** Per-message index body. Pure function of the entries. */
export function renderFoldIndex(
  entries: ReadonlyArray<{ seq: number; label: string; handle: string }>,
  firstSeq: number,
  lastSeq: number,
): string {
  const head = `[ctx-vm] folded ${entries.length} message${entries.length === 1 ? '' : 's'} (seq ${firstSeq}..${lastSeq}); the originals are archived verbatim and reversible`
  const lines = entries.map((entry, index) => `${index + 1}. seq ${entry.seq} ${entry.label} -> ${entry.handle}`)
  const foot = 'retrieve: ctx_recall({ id: "<obj handle>" }) returns one original message; ctx_recall({ query: "<keywords>" }) searches all of them.'
  return [head, ...lines, foot].join('\n')
}

/** Shorten an excerpt without cutting mid-word where possible. */
function clip(text: string, limit: number): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  if (flat.length <= limit) return flat
  return `${flat.slice(0, limit - 1)}…`
}

/**
 * Per-turn semantic directory: what was asked, what was concluded, which files
 * were touched and what failed. This is the anti-amnesia payload —it tells the
 * model *that* something worth recalling exists, which a count never does.
 */
export function renderFoldAggregate(
  entries: ReadonlyArray<{ turn: number; role: FoldDraftEntry['role']; excerpt: string; detail?: string; files: string[]; error: boolean }>,
  firstSeq: number,
  lastSeq: number,
  blockId: string,
  absorbedLines: readonly string[] = [],
  carriedAgents?: Iterable<string>,
): string {
  interface Bucket { count: number; users: string[]; last?: string; files: Set<string>; errors: number }
  const turns = new Map<number, Bucket>()
  for (const entry of entries) {
    const bucket = turns.get(entry.turn) ?? { count: 0, users: [], files: new Set<string>(), errors: 0 }
    bucket.count += 1
    // Notices — a finished subagent, a background job — arrive as extra
    // user-role messages in the same turn. Keeping only the first one is how a
    // fold lost the name of a standing reviewer agent.
    if (entry.role === 'user' && entry.excerpt.length > 0 && bucket.users.length < 3) bucket.users.push(entry.excerpt)
    if (entry.role === 'assistant' && entry.excerpt.length > 0) bucket.last = entry.excerpt
    for (const file of entry.files) bucket.files.add(file)
    if (entry.error) bucket.errors += 1
    turns.set(entry.turn, bucket)
  }

  const head = `[ctx-vm] folded ${entries.length} messages (seq ${firstSeq}..${lastSeq}) into this checkpoint; every original is archived and reversible`
  const lines: string[] = []
  const allFiles = new Map<string, number>()
  for (const [turn, bucket] of [...turns.entries()].sort((left, right) => left[0] - right[0])) {
    const parts = [`- t${turn}: ${bucket.count} msg`]
    if (bucket.users.length > 0) parts.push(`user: ${bucket.users.map((text) => `"${text}"`).join(' / ')}`)
    if (bucket.files.size > 0) {
      const files = [...bucket.files].slice(0, 4)
      parts.push(`files: ${files.join(', ')}${bucket.files.size > 4 ? ` +${bucket.files.size - 4}` : ''}`)
      for (const file of bucket.files) allFiles.set(file, (allFiles.get(file) ?? 0) + 1)
    }
    if (bucket.errors > 0) parts.push(`errors: ${bucket.errors}`)
    if (bucket.last !== undefined) parts.push(`last: "${bucket.last}"`)
    lines.push(parts.join(' | '))
  }

  const landmarks = [...allFiles.entries()]
    .sort((left, right) => right[1] - left[1])
    .slice(0, 10)
    .map(([file]) => file)
  // The deterministic fallback has to obey a budget too: a 200-turn session
  // would otherwise render thousands of lines and the "cheap" path would be the
  // expensive one.
  const body = capLines(lines, MAX_AGGREGATE_LINES_TOKENS)
  const foot = [
    standingStateLine(entries, carriedAgents),
    landmarks.length > 0 ? `files touched across the folded range: ${landmarks.join(', ')}` : undefined,
    ...renderFoldFooter(blockId),
  ].filter((line) => line !== undefined)
  return [head, ...absorbedLines, ...body, ...foot].join('\n')
}

/** Token budget for the per-turn lines of one deterministic directory. */
const MAX_AGGREGATE_LINES_TOKENS = 2000

/** Keep the leading lines that fit the budget, then say what was dropped. */
function capLines(lines: readonly string[], maxTokens: number): string[] {
  if (estimateTokens(lines.join('\n')) <= maxTokens) return [...lines]
  const kept: string[] = []
  let used = 0
  for (const line of lines) {
    const cost = estimateTokens(line) + 1
    if (used + cost > maxTokens) break
    kept.push(line)
    used += cost
  }
  const omitted = lines.length - kept.length
  if (omitted > 0) kept.push(`… ${omitted} more turns omitted from this directory; the originals are paged with ctx_recall`)
  return kept
}

/** Retrieval footer that every checkpoint carries. */
export function renderFoldFooter(blockId: string): string[] {
  return [
    `full per-message index: ctx_recall({ id: "${blockId}" })`,
    'search: ctx_recall({ query: "<path, symbol, error code or wording from the turns above>" })',
    'the per-message handles inside that index page the exact original bytes',
  ]
}

/**
 * Durable facts a digest alone would bury: the names of standing agents.
 *
 * A fold once dropped the name of a long-running reviewer subagent, and the next
 * turn spawned a duplicate because nothing in the checkpoint said one already
 * existed. This line is deterministic on purpose — it is appended even when the
 * body comes from the LLM summary, so a model that ignores the instruction still
 * sees the name.
 */
/** Words that follow "subagent" in prose but are never an agent name. */
const STANDING_STOPWORDS = new Set([
  'is', 'to', 'that', 'the', 'for', 'with', 'in', 'on', 'of', 'a', 'an', 'has', 'was', 'will',
  'can', 'did', 'not', 'and', 'or', 'but', 'it', 'this', 'these', 'those', 'were', 'are', 'be',
  'been', 'at', 'by', 'from', 'as', 'we', 'you', 'they', 'its',
])

/**
 * Flatten an event's tool-call arguments to text.
 *
 * A subagent name lives only in the arguments of the `subagent` call, and the
 * text excerpt is cut to the last 120 characters of the assistant message, so
 * scanning excerpts alone finds a name only by luck.
 */
function agentCallsOf(event: unknown): string {
  let raw: string
  try {
    raw = JSON.stringify(event) ?? ''
  } catch {
    return ''
  }
  // Arguments may be a JSON *string*, which double-escapes every quote.
  const flat = raw.replace(/\\"/g, '"')
  const names: string[] = []
  for (const match of flat.matchAll(/"agent"\s*:\s*"([\w.-]{2,32})"/g)) names.push(match[1] ?? '')
  // Rendered in the form the scanner below understands, so one regex serves both
  // prose excerpts and call arguments.
  return names.filter((name) => name.length > 0).map((name) => `agent:"${name}"`).join(' ').slice(0, 200)
}

export function standingStateLine(entries: ReadonlyArray<{ excerpt: string; detail?: string }>, extra?: Iterable<string>): string | undefined {
  const agents = new Set<string>()
  const add = (raw: string | undefined): void => {
    const name = raw?.toLowerCase()
    if (name === undefined || name.length < 2 || STANDING_STOPWORDS.has(name)) return
    agents.add(name)
  }
  for (const entry of entries) {
    const hay = entry.detail === undefined || entry.detail.length === 0 ? entry.excerpt : `${entry.excerpt}\n${entry.detail}`
    for (const match of hay.matchAll(/subagent\s+([\w-]{2,32})/gi)) add(match[1])
    // Matches both prose (`agent: "x"`) and the flattened form (`"agent":"x"`).
    for (const match of hay.matchAll(/agent"?\s*:\s*"?([\w-]{2,32})/gi)) add(match[1])
  }
  // A checkpoint being absorbed carries the only surviving copy of that state.
  for (const name of extra ?? []) add(name)
  return agents.size === 0 ? undefined : `standing state (auto): agents=[${[...agents].join(', ')}]`
}

/**
 * Plan one fold over the **whole** Zone 2 run, side-effect free.
 *
 * Both edges are aligned to atomic groups: a range that starts or ends inside an
 * `assistant(toolCalls)` group would orphan the other half and the provider
 * rejects the next request. A group that reaches into the protected tail is
 * dropped entirely.
 */
export function planFoldDraft(source: FoldSource, projection: SessionProjection, options: FoldPlanOptions): FoldDraft | undefined {
  const nodes = projection.snapshot.nodes
  const firstZone2 = nodes.findIndex((node) => node.zone === 2)
  if (firstZone2 < 0) return undefined

  // Zone 1 consolidation: once the ledger itself grows past the threshold, the
  // next fold absorbs it. Each absorbed checkpoint collapses to a pointer line —  // its detail already lives in the block it cites.
  const zone1Nodes = nodes.filter((node) => node.zone === 1)
  const zone1Tokens = zone1Nodes.reduce((total, node) => total + node.estTokens, 0)
  const consolidate = zone1Nodes.length > 0 && zone1Tokens > (options.consolidateTokens ?? Number.POSITIVE_INFINITY)
  const absorbedSeqs: number[] = []
  const absorbedLines: string[] = []
  const absorbedTexts: string[] = []
  const absorbedBlockIds: string[] = []
  // Consolidation replaces an old checkpoint with a one-line pointer, so its
  // `standing state` line disappears unless it is lifted into the new one.
  const carriedAgents = new Set<string>()
  let start = firstZone2
  if (consolidate) {
    start = nodes.findIndex((node) => node.zone === 1)
    const floor = nodes[0]?.zone === 0 ? 1 : 0
    while (start > floor && nodes[start - 1]?.atomicGroupId === nodes[start]?.atomicGroupId) start -= 1
    for (let cursor = start; cursor < firstZone2; cursor++) {
      const node = nodes[cursor]
      if (node === undefined || node.zone !== 1) continue
      const event = source.eventAt(node.seq)
      const text = event === undefined ? '' : textOfEvent(event)
      const fromSummary = event !== undefined && event.data !== null && typeof event.data === 'object' ? (event.data as { source?: { summary?: unknown } }).source?.summary : undefined
      const folded = typeof fromSummary === 'string' && fromSummary.length > 0 ? fromSummary.replace(/^folded /, '').replace(/ messages?$/, '') : (/folded (\d+) message/.exec(text)?.[1] ?? '?')
      absorbedSeqs.push(node.seq)
      if (node.blockId !== undefined) absorbedBlockIds.push(node.blockId)
      // Only a checkpoint that carries a structured summary is worth merging;
      // a one-line pointer has nothing to contribute. Anchored at line start:
      // a single-section summary begins with `## ` on the first line.
      if (/^## /m.test(text)) absorbedTexts.push(text)
      for (const match of text.matchAll(/standing state \(auto\): agents=\[([^\]]*)\]/g)) {
        for (const name of (match[1] ?? '').split(',')) {
          const trimmed = name.trim()
          if (trimmed.length > 0) carriedAgents.add(trimmed)
        }
      }
      absorbedLines.push(`- earlier fold (seq ${node.seq}, ${folded} msgs) →ctx_recall({ id: "${node.blockId ?? 'unknown'}" })`)
    }
  }

  // Left edge: if the range starts inside a group that began earlier, take the
  // whole group (never the system node at index 0). Moving *forward* instead
  // would drop the entire run when a group spans it.
  while (start > 1 && nodes[start - 1]?.atomicGroupId === nodes[start]?.atomicGroupId) start -= 1
  if (start >= nodes.length) return undefined

  interface Collected extends FoldDraftEntry {
    ownTurn: number | undefined
  }
  const collected: Collected[] = []
  let index = start
  while (index < nodes.length) {
    const node = nodes[index] as ProjectedNode
    // Absorbed ledger checkpoints are part of the range but contribute a pointer
    // line, not a directory entry.
    if (node.zone === 1 && absorbedSeqs.includes(node.seq)) {
      index += 1
      continue
    }
    if (node.zone !== 2) break
    const event = source.eventAt(node.seq)
    if (event === undefined) break
    const text = textOfEvent(event)
    const role: FoldDraftEntry['role'] =
      event.type === 'user/message' ? 'user' : event.type === 'assistant/message' ? 'assistant' : event.type === 'tool/result' ? 'tool' : event.type === 'developer/message' ? 'developer' : 'other'
    const excerpt = role === 'user' ? clip(text, 80) : role === 'assistant' ? clip(text.slice(-400), 120) : ''
    collected.push({
      seq: node.seq,
      turn: 0,
      ownTurn: turnOf(event),
      label: describeEvent(event),
      bytes: Buffer.byteLength(text, 'utf8'),
      role,
      excerpt,
      detail: role === 'assistant' ? agentCallsOf(event) : '',
      files: role === 'assistant' ? filesOf(event) : [],
      error: isErrorEvent(event),
    })
    index += 1
  }

  // Drop a trailing partial group: the run ends inside a group whose results sit
  // in the protected tail.
  while (collected.length > 0 && index < nodes.length && nodes[index]?.atomicGroupId === nodes[index - 1]?.atomicGroupId) {
    collected.pop()
    index -= 1
  }

  if (collected.length < Math.max(1, options.minNodes)) return undefined

  // Turn attribution mirrors the projector: back-fill right-to-left so a user
  // message at the head of a turn belongs to that turn, not the previous one.
  let nextTurn = 0
  for (let cursor = collected.length - 1; cursor >= 0; cursor--) {
    const entry = collected[cursor]
    if (entry === undefined) continue
    if (entry.ownTurn !== undefined) nextTurn = entry.ownTurn
    entry.turn = nextTurn
  }
  let carried = collected[0]?.turn ?? 0
  for (const entry of collected) {
    if (entry.turn === 0) entry.turn = carried
    else carried = entry.turn
  }

  const entries: FoldDraftEntry[] = collected.map(({ ownTurn: _ownTurn, ...rest }) => rest)
  const firstSeq = nodes[start]?.seq ?? 0
  const lastSeq = entries[entries.length - 1]?.seq ?? 0
  const indexEstimate = estimateTokens(
    renderFoldIndex(
      entries.map((entry) => ({ seq: entry.seq, label: entry.label, handle: 'obj:0000000000000000' })),
      entries[0]?.seq ?? firstSeq,
      lastSeq,
    ),
  )
  const mode: FoldMode = indexEstimate > options.maxIndexTokens ? 'aggregate' : 'index'
  const estimatedTokens =
    mode === 'index'
      ? indexEstimate
      : estimateTokens(renderFoldAggregate(entries, entries[0]?.seq ?? firstSeq, lastSeq, 'blk_0000000000000000', absorbedLines, carriedAgents))

  const groups: number[] = []
  for (const entry of entries) {
    const node = nodes.find((candidate) => candidate.seq === entry.seq)
    if (node !== undefined && !groups.includes(node.atomicGroupId)) groups.push(node.atomicGroupId)
  }

  return {
    startSeq: firstSeq,
    endSeq: lastSeq,
    shadowedSeqs: [...absorbedSeqs, ...entries.map((entry) => entry.seq)],
    nodeCount: entries.length + absorbedSeqs.length,
    groups,
    entries,
    mode,
    estimatedTokens,
    absorbedLines,
    absorbedTexts,
    carriedAgents,
    absorbedBlockIds,
  }
}

/**
 * Archive the planned range and render the final checkpoint.
 *
 * The full per-message index always lands in the block body (so `ctx_recall`
 * can page it); the checkpoint itself carries either that index or the compact
 * per-turn directory, depending on the planned mode.
 */
export function materializeFold(
  source: FoldSource,
  draft: FoldDraft,
  archive: (event: ProjectEvent) => string,
  options?: { summary?: string; summaryUnavailable?: string; summaryTruncated?: boolean },
): FoldPlan | undefined {
  const entries: Array<{ seq: number; turn: number; label: string; handle: string; bytes: number }> = []
  const objectHandles: string[] = []
  for (const entry of draft.entries) {
    const event = source.eventAt(entry.seq)
    if (event === undefined) return undefined
    const handle = archive(event)
    if (handle.length === 0) return undefined
    entries.push({ seq: entry.seq, turn: entry.turn, label: entry.label, handle, bytes: entry.bytes })
    objectHandles.push(handle)
  }
  const baseIndex = renderFoldIndex(entries, draft.startSeq, draft.endSeq)
  const fullIndex = draft.absorbedLines.length > 0 ? [...draft.absorbedLines, '', baseIndex].join('\n') : baseIndex
  const members: Array<{ kind: MemberKind; value: string }> = [
    ...draft.shadowedSeqs.map((seq) => ({ kind: 'seq' as const, value: String(seq) })),
    ...objectHandles.map((handle) => ({ kind: 'object' as const, value: handle.slice(4) })),
    ...draft.absorbedBlockIds.map((id) => ({ kind: 'block' as const, value: id })),
  ]
  // The block id is a pure function of its content, so the checkpoint can cite
  // it before the row exists: commit first, persist second.
  const blockId = blockIdFor(1, fullIndex, members)
  const summary = options?.summary?.trim() ?? ''
  const absorbed = draft.absorbedLines.length > 0 ? [...draft.absorbedLines] : []
  const standing = standingStateLine(draft.entries, draft.carriedAgents)
  // A directory that could not be summarised must say so. This applies to both
  // renderings: the `index` mode keeps every message but only 64 characters of
  // each, which loses the middle of a long message even harder than the
  // aggregate does.
  const unavailableBanner =
    options?.summaryUnavailable === undefined
      ? []
      : [
          `[ctx-vm] summary: unavailable (${options.summaryUnavailable}); directory only — verify procedures and decisions with ctx_recall({ id: "${blockId}" }) before acting`,
        ]
  const text =
    summary.length > 0
      ? [summary, '', ...(standing === undefined ? [] : [standing]), ...absorbed, ...renderFoldFooter(blockId)].join('\n')
      : draft.mode === 'index'
        ? [...unavailableBanner, fullIndex].join('\n')
        : [
            ...unavailableBanner,
            renderFoldAggregate(draft.entries, draft.startSeq, draft.endSeq, blockId, absorbed, draft.carriedAgents),
          ].join('\n')
  // The notice above the checkpoint is the only place a user can see what the
  // fold did, and whether the briefing they are relying on actually exists.
  const summaryState: 'ai' | 'ai-truncated' | 'directory' | 'failed' =
    summary.length > 0
      ? options?.summaryTruncated === true
        ? 'ai-truncated'
        : 'ai'
      : options?.summaryUnavailable === undefined
        ? 'directory'
        : 'failed'
  const summaryLabel =
    summaryState === 'ai'
      ? 'AI 摘要'
      : summaryState === 'ai-truncated'
        ? 'AI 摘要（截断）'
        : summaryState === 'directory'
          ? '目录'
          : `目录（摘要失败：${options?.summaryUnavailable}）`
  return {
    startSeq: draft.startSeq,
    endSeq: draft.endSeq,
    shadowedSeqs: [...draft.shadowedSeqs],
    nodeCount: draft.nodeCount,
    groups: [...draft.groups],
    mode: draft.mode,
    text,
    fullIndex,
    blockId,
    tokens: estimateTokens(text),
    objectHandles,
    absorbedBlockIds: [...draft.absorbedBlockIds],
    summarised: summary.length > 0,
    summaryLabel,
    summaryState,
    ...(summaryState === 'failed' && options?.summaryUnavailable !== undefined
      ? { summaryFailure: options.summaryUnavailable }
      : {}),
  }
}

/** Plan and materialise in one call (tests and one-shot callers). */
export function planDeterministicFold(
  source: FoldSource,
  projection: SessionProjection,
  options: FoldPlanOptions & { archive(event: ProjectEvent, text: string): string },
): FoldPlan | undefined {
  const draft = planFoldDraft(source, projection, options)
  if (draft === undefined) return undefined
  return materializeFold(source, draft, (event) => options.archive(event, textOfEvent(event)))
}

/** Structural write side a fold needs; a real `Session` satisfies it. */
export interface FoldSession {
  readonly surface: { readonly nodes: readonly number[]; readonly contentGeneration?: number }
  append(type: string, data: unknown, meta: unknown): unknown
}

/** Surface facts captured before planning. */
export interface FoldBaseline {
  contentGeneration: number
  nodeCount: number
}

/** Capture the facts a later commit must re-verify. */
export function captureBaseline(session: FoldSession): FoldBaseline {
  return { contentGeneration: session.surface.contentGeneration ?? 0, nodeCount: session.surface.nodes.length }
}

/** Outcome of a commit attempt. */
export interface FoldCommitResult {
  applied: boolean
  reason?: string
}

/**
 * Two-phase commit: verify the surface did not move, then append exactly one
 * checkpoint event that replaces the planned range.
 */
export function commitFold(
  session: FoldSession,
  plan: FoldPlan,
  baseline: FoldBaseline,
  signal?: { readonly aborted: boolean },
  label?: string,
): FoldCommitResult {
  if (signal?.aborted === true) return { applied: false, reason: 'aborted' }
  const nodes = session.surface.nodes
  // A plain append does not bump `contentGeneration`
  // (dsh-session/src/surface.ts:573-583); only a replace or a projection does.
  // So this test still catches a concurrent rewrite, while a plan made mid-turn
  // can commit after the turn appended more messages.
  if ((session.surface.contentGeneration ?? 0) !== baseline.contentGeneration) {
    return { applied: false, reason: 'surface generation moved' }
  }
  // The range is the invariant, not the length: a speculative fold is planned
  // mid-turn and committed at the turn boundary, so the surface always grows in
  // between. Shrinking means something replaced history, which the slice check
  // below would catch anyway.
  if (nodes.length < baseline.nodeCount) return { applied: false, reason: 'surface shrank' }

  const startIndex = nodes.indexOf(plan.startSeq)
  const endIndex = nodes.indexOf(plan.endSeq)
  if (startIndex < 0 || endIndex < 0) return { applied: false, reason: 'range left the surface' }
  if (endIndex - startIndex + 1 !== plan.shadowedSeqs.length) return { applied: false, reason: 'range is no longer contiguous' }
  for (let offset = 0; offset < plan.shadowedSeqs.length; offset++) {
    if (nodes[startIndex + offset] !== plan.shadowedSeqs[offset]) return { applied: false, reason: 'range contents changed' }
  }

  session.append(
    'user/message',
    {
      id: `ctxvm-${shortHandle(sha256Hex(plan.text), 16)}`,
      role: 'user',
      content: [{ type: 'text', text: plan.text }],
      source: { kind: 'ctxvm-checkpoint', form: 'notice', summary: label ?? plan.summaryLabel, blockId: plan.blockId },
    },
    {
      surfaceOp: { op: 'replace', startSeq: plan.startSeq, endSeq: plan.endSeq },
      sourceEventSeqs: [...plan.shadowedSeqs],
    },
  )
  return { applied: true }
}
