/**
 * Project a real session surface into the planner's snapshot.
 *
 * Everything here reads the authoritative surface (`session.surface.nodes`) and
 * the log (`session.eventAt`). In-memory rolling state must never be used to
 * decide what may be folded: a restored session and a `subagent_fork` child both
 * start with empty in-memory state, while their surfaces are complete.
 *
 * No DSH package is imported at runtime —only structural access —so the
 * plugin keeps working when installed beside a different DSH build.
 */
import { sha256Hex, stableStringify } from './hash.ts'
import { estimateFromCounts, estimateTokens } from './tokens.ts'
import { buildSnapshot, type ProjectionSnapshot, type ProjectedNode, type ZoneId } from './planner.ts'

/** The slice of a DSH session event this module needs. */
export interface ProjectEvent {
  readonly type: string
  readonly seq: number
  readonly data: unknown
  /**
   * Surface marker. Lives on the *event*, not inside `data`
   * (`dsh-session/src/surface.ts:358`): `'append'` or `{ op: 'replace', —}`.
   */
  readonly surfaceOp?: unknown
}

/** Structural view of a session; a real `Session` satisfies it. */
export interface ProjectSource {
  readonly surface: {
    readonly nodes: readonly number[]
    readonly replaceGeneration?: number
    readonly contentGeneration?: number
  }
  eventAt(seq: number): ProjectEvent | undefined
  requestHeader?(): { config?: { provider?: string; model?: string }; tools?: readonly unknown[] } | undefined
}

/** Options for {@link projectSession}. */
export interface ProjectOptions {
  /** Newest turns protected from folding. */
  tailTurns: number
  /** Recent tokens protected as well, whatever the turn count says. */
  retainTokens?: number
}

/** A projection plus the facts a fold decision needs. */
export interface SessionProjection {
  snapshot: ProjectionSnapshot
  /** Rendered system prompt of node 0, when present. */
  zone0Text: string
  /** Sequence where the protected tail starts, when the tail is non-empty. */
  tailStartSeq?: number
  /** Number of nodes in the protected tail. */
  tailNodes: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Whether this event replaced an earlier surface range. */
export function isReplacement(event: ProjectEvent): boolean {
  const op = event.surfaceOp
  return isRecord(op) && op['op'] === 'replace'
}

/**
 * Only our own checkpoint messages form the cold ledger.
 *
 * Other replacements exist in a live session —the host's tool-result pruner
 * rewrites a `tool/result` in place, and the runtime-context layer rewrites a
 * later `system/message` —and promoting those to Zone 1 would break the
 * monotone Zone 0 →1 →2 →3 layout the whole design rests on.
 */
export function isLedgerCheckpoint(event: ProjectEvent): boolean {
  return event.type === 'user/message' && isReplacement(event)
}

/** Number of `tool-call` blocks in one assistant message. */
export function toolCallCount(event: ProjectEvent): number {
  if (event.type !== 'assistant/message' || !isRecord(event.data)) return 0
  const message = event.data['message']
  if (!isRecord(message) || !Array.isArray(message['content'])) return 0
  let count = 0
  for (const block of message['content']) {
    if (isRecord(block) && block['type'] === 'tool-call') count += 1
  }
  return count
}

/** Turn number carried by the event itself, when it has one. */
function ownTurn(event: ProjectEvent): number | undefined {
  if (!isRecord(event.data)) return undefined
  const turn = event.data['turn']
  return typeof turn === 'number' && Number.isSafeInteger(turn) ? turn : undefined
}

/** Plain text of a message payload, used for the Zone 0 hash. */
export function textOfEvent(event: ProjectEvent): string {
  if (!isRecord(event.data)) return ''
  const message = event.type === 'user/message' ? event.data : event.data['message']
  if (!isRecord(message)) {
    try {
      return JSON.stringify(event.data) ?? ''
    } catch {
      return ''
    }
  }
  const content = message['content']
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (isRecord(block) && block['type'] === 'text' && typeof block['text'] === 'string') parts.push(block['text'])
  }
  return parts.join('\n')
}

/**
 * Token estimate of the *whole* event, not just its text.
 *
 * An assistant message that says one sentence and then asks to write 20 KB
 * carries thousands of tokens in its `tool-call` arguments; counting only text
 * would under-report the foldable region by orders of magnitude.
 */
export function estimateEventTokens(event: ProjectEvent): number {
  let ascii = 0
  let wide = 0
  const count = (text: string): void => {
    for (const char of text) {
      const code = char.codePointAt(0) ?? 0
      if (code < 0x80) ascii += 1
      else wide += 1
    }
  }
  const add = (value: unknown): void => {
    if (typeof value === 'string') {
      count(value)
      return
    }
    if (value === undefined || value === null) return
    try {
      const json = JSON.stringify(value)
      if (typeof json === 'string') count(json)
    } catch {
      // Unserializable payloads contribute nothing rather than throwing.
    }
  }
  if (!isRecord(event.data)) return 0
  const message = event.type === 'user/message' ? event.data : event.data['message']
  if (!isRecord(message)) {
    add(event.data)
    return Math.max(1, estimateFromCounts(ascii, wide))
  }
  const content = message['content']
  if (typeof content === 'string') add(content)
  else if (Array.isArray(content)) {
    for (const block of content) {
      if (!isRecord(block)) continue
      if (block['type'] === 'text') add(block['text'])
      else if (block['type'] === 'reasoning') add(block['text'])
      else if (block['type'] === 'tool-call') {
        add(block['name'])
        add(block['arguments'])
      } else add(block)
    }
  }
  if (message['reasoning'] !== undefined) add(message['reasoning'])
  // Characters are counted, never materialised: the estimate must stay cheap.
  // Both classes count here exactly as they do in `estimateTokens`, so a CJK
  // message is not silently billed at a quarter of its real cost.
  return Math.max(1, estimateFromCounts(ascii, wide))
}

/** Stable identity of one event, independent of object key order. */
export function canonicalEventHash(event: ProjectEvent): string {
  return sha256Hex(stableStringify({ type: event.type, surfaceOp: event.surfaceOp ?? null, data: event.data }))
}

/**
 * Assign atomic groups.
 *
 * A `tool/call` never appears in the surface, so pairing must count the
 * `tool-call` blocks of an assistant message against the `tool/result` nodes
 * that follow (`dsh-compaction/src/tool-pairing.ts`). While a call is open,
 * *every* node —results, an interleaved `developer/message`, even a queued
 * `user/message` —joins the active group, so each group is one contiguous
 * range that a replacement can never split.
 */
export function assignGroups(events: ReadonlyArray<ProjectEvent>): number[] {
  const groups: number[] = []
  let group = 0
  let open = 0
  let activeGroup = 0
  for (const event of events) {
    if (open > 0) {
      // A new tool-calling assistant message always opens a fresh group: an
      // aborted turn can leave a tool call that never gets a result, and without
      // this seal every later message would join one giant group — which makes
      // the whole session unfoldable (the right edge drops the entire run). A
      // queued user message still belongs to the open group, so it must not seal.
      if (event.type === 'assistant/message') {
        open = 0
      } else {
        groups.push(activeGroup)
        if (event.type === 'tool/result') open -= 1
        continue
      }
    }
    group += 1
    groups.push(group)
    const requested = toolCallCount(event)
    if (requested > 0) {
      open = requested
      activeGroup = group
    }
  }
  return groups
}

/** Newest turn that any event states explicitly. */
export function newestOwnTurn(events: ReadonlyArray<ProjectEvent>): number {
  let newest = 0
  for (const event of events) {
    const turn = ownTurn(event)
    if (turn !== undefined && turn > newest) newest = turn
  }
  return newest
}

/**
 * Effective turn per node.
 *
 * `user/message` carries no `turn` field at all (`UserMessage` is just
 * `{ id, role, content, source }`), so the turn must be inherited from the
 * nearest later node that has one. A user message with nothing after it is the
 * live question and is assigned `newestTurn + 1`, which keeps it inside Zone 3.
 */
export function effectiveTurns(events: ReadonlyArray<ProjectEvent>): number[] {
  const own = events.map(ownTurn)
  const newest = newestOwnTurn(events)
  const result = new Array<number>(events.length).fill(0)
  let next = -1
  for (let index = events.length - 1; index >= 0; index--) {
    const value = own[index]
    if (value !== undefined) {
      next = value
      result[index] = value
      continue
    }
    result[index] = next >= 0 ? next : newest + 1
  }
  return result
}

/**
 * Build the projection for one session.
 * @param source - structural session view.
 * @param options - tail protection.
 */
export function projectSession(source: ProjectSource, options: ProjectOptions): SessionProjection {
  const seqs = source.surface?.nodes ?? []
  const events: ProjectEvent[] = []
  for (const seq of seqs) {
    const event = source.eventAt(seq)
    if (event !== undefined) events.push(event)
  }

  const groups = assignGroups(events)
  const turns = effectiveTurns(events)
  // The protected window is measured against the newest *stated* turn; the
  // live question's synthetic `newest + 1` must never widen it.
  const newestTurn = newestOwnTurn(events)
  const tailTurns = Math.max(0, options.tailTurns ?? 2)
  let tailFrom = tailTurns === 0 ? newestTurn + 1 : newestTurn - tailTurns + 1

  // Dual lower bound for the protected tail: at least `tailTurns` turns *and* at
  // least `retainTokens` of recent content. Two short turns after a big working
  // block would otherwise fold the very files the model just read and wrote.
  const retain = options.retainTokens ?? 0
  let retainCut = events.length
  if (retain > 0) {
    let accumulated = 0
    let cut = events.length
    for (let index = events.length - 1; index >= 0; index--) {
      const event = events[index] as ProjectEvent
      if (index === 0 && event.type === 'system/message') break
      if (isLedgerCheckpoint(event)) break
      accumulated += estimateEventTokens(event)
      cut = index
      if (accumulated >= retain) break
    }
    // Align to the atomic group instead of the turn start: a single 20k coding
    // turn would otherwise drag its whole turn into the tail and blow the budget
    // (and with it the fold gate's headroom).
    while (cut > 1 && groups[cut - 1] === groups[cut]) cut -= 1
    retainCut = cut
  }

  let openCalls = 0
  // With tailTurns 0 the protected tail is only the live turn. Keep the newest
  // atomic group intact anyway: a turn that ends in one huge tool result would
  // otherwise be folded away whole, leaving the retry with nothing to work from.
  const lastGroup = groups.length === 0 ? undefined : groups[groups.length - 1]
  const nodes: Array<Omit<ProjectedNode, 'index' | 'prefixHash'>> = []
  let zone0Text = ''
  let tailStartSeq: number | undefined
  let tailNodes = 0

  for (let index = 0; index < events.length; index++) {
    const event = events[index] as ProjectEvent
    const text = textOfEvent(event)
    let zone: ZoneId
    if (index === 0 && event.type === 'system/message') {
      zone = 0
      zone0Text = text
    } else if (isLedgerCheckpoint(event)) {
      zone = 1
    } else {
      const inTail = (turns[index] ?? 0) >= tailFrom || index >= retainCut || (tailTurns === 0 && lastGroup !== undefined && groups[index] === lastGroup)
      zone = inTail ? 3 : 2
      if (inTail) {
        tailNodes += 1
        tailStartSeq ??= event.seq
      }
    }

    const requested = toolCallCount(event)
    openCalls += requested
    if (event.type === 'tool/result' && openCalls > 0) openCalls -= 1

    const op = event.surfaceOp
    const covered = isRecord(op) ? { startSeq: Number(op['startSeq']), endSeq: Number(op['endSeq']) } : undefined
    const source = isRecord(event.data) ? event.data['source'] : undefined
    const blockId = isRecord(source) && typeof source['blockId'] === 'string' ? source['blockId'] : undefined

    nodes.push({
      seq: event.seq,
      zone,
      atomicGroupId: groups[index] ?? index,
      estTokens: estimateEventTokens(event),
      canonicalHash: canonicalEventHash(event),
      ...(zone === 1 && covered !== undefined && Number.isFinite(covered.startSeq) ? { coveredRange: covered } : {}),
      ...(blockId === undefined ? {} : { blockId }),
    })
  }

  const header = source.requestHeader?.()
  const zone0HeaderHash = sha256Hex(
    stableStringify({
      system: zone0Text,
      tools: header?.tools ?? [],
      provider: header?.config?.provider ?? null,
      model: header?.config?.model ?? null,
    }),
  )

  const snapshot = buildSnapshot({
    sessionId: String((source as { id?: unknown }).id ?? ''),
    surfaceGeneration: source.surface?.contentGeneration ?? source.surface?.replaceGeneration ?? 0,
    zone0HeaderHash,
    nodes,
    hasOpenToolCall: openCalls > 0,
  })

  return {
    snapshot,
    zone0Text,
    ...(tailStartSeq === undefined ? {} : { tailStartSeq }),
    tailNodes,
  }
}
