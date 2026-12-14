/**
 * LOD1: the deterministic fold.
 *
 * Measured on a real 226k token range: reasoning 37.8%, tool results 28.9%, tool
 * call arguments 23.6%, and the prose a human would call "the conversation" 7.6%.
 * So the cheapest fold is not a summary — it is a filter that keeps every word
 * either side actually said, plus a deterministic index of what was done.
 *
 * What survives:
 * - every user message verbatim, minus injected environment reminders;
 * - every assistant message verbatim;
 * - one inline anchor line per turn that changed state, so "it works now" is
 *   never separated from what it was run against;
 * - a deduplicated manifest of read-only exploration;
 * - one placeholder per image, carrying the attachment id needed to get it back.
 *
 * What does not: reasoning, tool results, tool arguments, reminders. All of it
 * stays in the harness log and comes back through `ctx_recall(seq)`.
 */
import { proseBlocks, type ProseBlock } from './prose-transcript.ts'
import { signatureOf } from './tool-index.ts'
import { estimateTokens } from './tokens.ts'
import type { FoldDraft, FoldSource } from './fold.ts'

/** A tool call reduced to what the card needs to say about it. */
export interface OpsCall {
  seq: number
  turn: number
  /** Tool name, so one action can be matched to the line that already reports it. */
  tool: string
  /** `write` changed state, `read` only looked. */
  kind: 'write' | 'read'
  /** Normalised signature, e.g. `patch src/auth.ts` or `$ node --test test/`. */
  signature: string
  /** The model's own statement of intent, when the tool schema offers one. */
  intent?: string
  /** Which resource it touched, when it names one. */
  resource?: string
  /** Outcome marker pulled from the matching tool result: `exit 0`, `failed`, `EOTP`. */
  outcome?: string
}

/** Facts the preview reports, so a fold can be judged before it is committed. */
export interface Lod1Stats {
  rawTokens: number
  cardTokens: number
  /** cardTokens / rawTokens — the compression actually achieved. */
  ratio: number
  userBlocks: number
  assistantBlocks: number
  subagentBlocks: number
  fromAgentBlocks: number
  outgoingBlocks: number
  opsLines: number
  manifestLines: number
  images: number
  /** Reads dropped because a later call touched the same resource. */
  supersededReads: number
  nodes: number
}

export interface Lod1Card {
  text: string
  stats: Lod1Stats
}

/** Tools that only look; everything else is treated as a state change. */
const READ_TOOLS = new Set(['read', 'grep', 'glob', 'ls', 'list_dir', 'list_agents', 'ctx_recall', 'ctx_summary_test', 'ctx_lod_probe'])

/**
 * The whole event range, including events that never reach the surface.
 *
 * A fold replaces a *surface* range, but the evidence behind that range — tool
 * calls, tool results, reasoning — lives in events that are not surface nodes.
 * Reading only surface seqs is why a first attempt found zero tool calls in a
 * range that ran hundreds of them.
 */
function rangeSeqs(draft: FoldDraft): number[] {
  const seqs: number[] = []
  for (let seq = draft.startSeq; seq <= draft.endSeq; seq++) seqs.push(seq)
  return seqs
}

/**
 * Shell commands that only look.
 *
 * Builds and tests are deliberately NOT here: a test run is the evidence behind
 * "it passes now", so it earns an inline anchor rather than a manifest line.
 */
const READ_SHELL = /^(?:cat|head|tail|ls|dir|find|grep|rg|ps|git (?:status|log|diff|show|rev-parse)\b)/i

/** Extract a resource key from a tool call, so supersession can be detected. */
function resourceOf(name: string, args: Record<string, unknown>): string | undefined {
  const str = (value: unknown): string => (typeof value === 'string' ? value : '')
  const path = str(args['path'] ?? args['file_path'])
  if (path.length > 0) return `file:${path.replace(/\\/g, '/').toLowerCase()}`
  if (name === 'apply_patch') {
    const match = /\*\*\* (?:Update|Add|Delete) File: (.+)/.exec(str(args['input']) + str(args['patch']))
    if (match?.[1] !== undefined) return `file:${match[1].trim().replace(/\\/g, '/').toLowerCase()}`
  }
  return undefined
}

/** `file:D:/repo/src/core/lod1.ts` -> `lod1.ts`; keeps an anchor line short. */
function shortTarget(resource: string): string {
  const parts = resource.replace(/^file:/, '').split('/').filter((part) => part.length > 0)
  return parts.length === 0 ? resource : parts.slice(-2).join('/')
}

/** Classify one tool call. */
export function classifyCall(name: string, args: Record<string, unknown>): 'write' | 'read' {
  if (READ_TOOLS.has(name)) return 'read'
  if (name === 'pwsh' || name === 'bash' || name === 'shell') {
    const command = String(args['command'] ?? '').replace(/^\s*cd\s+[^;\n]*;\s*/i, '').trim()
    return READ_SHELL.test(command) ? 'read' : 'write'
  }
  if (name === 'apply_patch' || name === 'edit' || name === 'write') return 'write'
  // Unknown tools default to `write`: an extra anchor line is cheap, a dangling
  // conclusion is not.
  return 'write'
}

/** Outcome marker for one call, from its paired tool result when present. */
/**
 * Outcome of one call, from its paired result.
 *
 * The harness marks failures explicitly (`isError`), so the text is only mined
 * for *which* failure. Guessing from text alone matched ordinary words: a doc
 * listing once came back as `-> ENVIRONMENT` because it starts with E.
 */
function outcomeOf(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined
  let text = raw
  let isError = false
  try {
    const parsed = JSON.parse(raw) as { text?: unknown; isError?: unknown }
    text = typeof parsed.text === 'string' ? parsed.text : ''
    isError = parsed.isError === true
  } catch {
    // Old shape: plain text without the flag.
  }
  const exit = /exit code:?\s*(-?\d+)/i.exec(text)
  if (exit?.[1] !== undefined) return `exit ${exit[1]}`
  if (!isError) return undefined
  const code = /\b(E[A-Z]{1,6}\d{0,3})\b/.exec(text)
  if (code?.[1] !== undefined) return code[1]
  return 'failed'
}

/** Every tool call of the range, in order, with its outcome. */
export function callsOf(source: FoldSource, draft: FoldDraft): OpsCall[] {
  const results = new Map<string, string>()
  // Scan the raw sequence range, not `shadowedSeqs`: the latter holds surface
  // nodes, and a `tool/call` is never a surface node — the harness renders only
  // the result. Reading the range is the only way to see what was actually run.
  for (const seq of rangeSeqs(draft)) {
    const event = source.eventAt(seq)
    if (event?.type !== 'tool/result') continue
    const data = event.data as { message?: { content?: unknown }; content?: unknown; toolCallId?: unknown }
    const content = data.message?.content ?? data.content
    const text = Array.isArray(content)
      ? content.map((block) => (typeof block === 'object' && block !== null && typeof (block as { text?: unknown }).text === 'string' ? (block as { text: string }).text : '')).join(' ')
      : ''
    // The harness stores the pairing id on the message, not on the envelope:
    // reading the envelope alone silently produced an empty outcome map.
    const message = (data as { message?: { toolCallId?: unknown } }).message
    const rawId = data.toolCallId ?? message?.toolCallId
    const id = typeof rawId === 'string' ? rawId : undefined
    if (id !== undefined) results.set(id, JSON.stringify({ text, isError: (data.message as { isError?: unknown } | undefined)?.isError === true }))
  }
  const calls: OpsCall[] = []
  for (const seq of rangeSeqs(draft)) {
    const event = source.eventAt(seq)
    if (event?.type !== 'tool/call') continue
    const data = event.data as { name?: unknown; arguments?: unknown; callId?: unknown }
    const name = typeof data.name === 'string' ? data.name : '?'
    let args: Record<string, unknown> = {}
    try {
      const parsed: unknown = typeof data.arguments === 'string' ? JSON.parse(data.arguments) : data.arguments
      if (typeof parsed === 'object' && parsed !== null) args = parsed as Record<string, unknown>
    } catch {
      args = {}
    }
    const signature = signatureOf(name, args)
    if (signature === undefined) continue
    // The model usually says why it is calling a shell command; that sentence is
    // both more accurate and shorter than anything a regex can reconstruct from
    // the script itself. Structured tools (patch/read/write) carry no such field
    // — their tool name plus path already is the description.
    const intentRaw = args['description'] ?? args['purpose'] ?? args['intent'] ?? args['summary']
    const intent = typeof intentRaw === 'string' && intentRaw.trim().length > 0 ? intentRaw.trim().replace(/\s+/g, ' ') : undefined
    const rawCall = (event.data as { callId?: unknown }).callId ?? (event.data as { message?: { toolCallId?: unknown } }).message?.toolCallId
    const outcome = typeof rawCall === 'string' ? outcomeOf(results.get(rawCall)) : undefined
    const resource = resourceOf(name, args)
    calls.push({
      seq,
      turn: Number((event.data as { turn?: unknown }).turn ?? 0),
      tool: name,
      kind: classifyCall(name, args),
      signature,
      ...(intent === undefined ? {} : { intent }),
      ...(resource === undefined ? {} : { resource }),
      ...(outcome === undefined ? {} : { outcome }),
    })
  }
  return calls
}

/** Image placeholders found in the range, in order. */
export function imagesOf(source: FoldSource, draft: FoldDraft): Array<{ seq: number; attachmentId: string; mime: string }> {
  const found: Array<{ seq: number; attachmentId: string; mime: string }> = []
  for (const seq of rangeSeqs(draft)) {
    const event = source.eventAt(seq)
    if (event === undefined) continue
    const data = event.data as { message?: { content?: unknown }; content?: unknown }
    const content = data.message?.content ?? data.content
    if (!Array.isArray(content)) continue
    for (const block of content) {
      if (typeof block !== 'object' || block === null) continue
      const record = block as { type?: unknown; attachment?: { attachmentId?: unknown; mimeType?: unknown; mediaType?: unknown } }
      if (record.type !== 'image') continue
      const id = record.attachment?.attachmentId
      if (typeof id !== 'string') continue
      const mime = record.attachment?.mimeType ?? record.attachment?.mediaType ?? 'image/*'
      found.push({ seq, attachmentId: id, mime: String(mime) })
    }
  }
  return found
}

/**
 * Text the assistant sent *out* of the conversation: a brief to a subagent, a
 * follow-up to one already running, or a prompt parked for a later run.
 *
 * These are prose, not tool plumbing: the answer alone is unreadable without the
 * question. Measured on the parent session, 7 subagent briefs came to 6,639
 * tokens while their answers arrived as user-role messages — dropping the briefs
 * keeps the reply and loses the reason for it.
 *
 * `workflow` is deliberately absent: its payload is a program, not a message.
 */
export function outgoingOf(source: FoldSource, draft: FoldDraft): OutgoingBlock[] {
  const out: OutgoingBlock[] = []
  for (const seq of rangeSeqs(draft)) {
    const event = source.eventAt(seq)
    if (event?.type !== 'tool/call') continue
    const name = (event.data as { name?: unknown }).name
    if (typeof name !== 'string') continue
    let args: Record<string, unknown> = {}
    try {
      const parsed: unknown = (event.data as { arguments?: unknown }).arguments
      const value = typeof parsed === 'string' ? JSON.parse(parsed) : parsed
      if (typeof value === 'object' && value !== null) args = value as Record<string, unknown>
    } catch {
      continue
    }
    const str = (value: unknown): string => (typeof value === 'string' ? value.trim() : '')
    if (name === 'subagent' || name === 'subagent_fork') {
      const text = str(args['prompt'])
      if (text.length === 0) continue
      out.push({ seq, kind: 'subagent', name: str(args['name']) || '(unnamed)', text })
      continue
    }
    if (name === 'send_message') {
      const text = str(args['message'])
      if (text.length === 0) continue
      out.push({ seq, kind: 'message', name: str(args['agent']) || '(unknown)', text })
      continue
    }
    if (name === 'schedule_create') {
      const text = str(args['prompt'])
      if (text.length === 0) continue
      out.push({ seq, kind: 'schedule', name: str(args['title']) || '(untitled)', text })
    }
  }
  return out
}

/** One outgoing message, rendered as a labelled block. */
export interface OutgoingBlock {
  seq: number
  kind: 'subagent' | 'message' | 'schedule'
  name: string
  text: string
}

/** Canonical, stable text for one stats/range header. */
function header(startSeq: number, endSeq: number, nodes: number, omitted: readonly string[], imageCount: number): string {
  return `<lod1 seq="${startSeq}..${endSeq}" nodes="${nodes}" omitted="${omitted.join(',')}" recall="ctx_recall(seq)">`
}

/**
 * Render the card.
 *
 * Order is the conversation's order, because that is the only order a reader can
 * follow. The manifest goes last: it is an index, not a turn.
 */
export function buildLod1Card(source: FoldSource, draft: FoldDraft): Lod1Card {
  const blocks = proseBlocks(source, draft)
  const calls = callsOf(source, draft)
  const images = imagesOf(source, draft)

  // Supersession: a read is dropped when a later call touched the same resource.
  const lastTouch = new Map<string, number>()
  for (const call of calls) if (call.resource !== undefined) lastTouch.set(call.resource, call.seq)
  const superseded = calls.filter((call) => call.kind === 'read' && call.resource !== undefined && (lastTouch.get(call.resource) ?? 0) > call.seq)
  const supersededSeqs = new Set(superseded.map((call) => call.seq))

  /**
   * Anchors are built from event order, not from turn numbers.
   *
   * `turn` is absent on plenty of events (results, splices, injected records),
   * and grouping by it collapsed 312 events into a single anchor line. Order is
   * the one attribute every event has: accumulate the write-class calls that
   * happened since the last assistant reply, then print them directly above it.
   */
  const anchorOf = (list: readonly OpsCall[]): string => {
    const first = list[0] as OpsCall
    const last = list[list.length - 1] as OpsCall
    const span = first.seq === last.seq ? 'seq=' + first.seq : `seq=${first.seq}..${last.seq}`
    // One line per distinct operation, not per call: five patches to the same
    // file are one fact ("lod1.ts changed four times"), not five.
    const grouped = new Map<string, { count: number; outcome?: string }>()
    for (const call of list) {
      // Intent wins over a reconstructed signature: it says *why*, in the
      // model's own words, and it is usually shorter than the command line.
      const label = call.intent === undefined ? call.signature : call.intent
      // The target is only worth printing when the label came from intent: a
      // reconstructed signature (`patch src/auth.ts`) already names the file.
      const target = call.intent === undefined || call.resource === undefined ? '' : ` [${shortTarget(call.resource)}]`
      const key = `${label}${target}`
      const entry = grouped.get(key) ?? { count: 0 }
      entry.count += 1
      if (call.outcome !== undefined) entry.outcome = call.outcome
      grouped.set(key, entry)
    }
    const parts = [...grouped.entries()].slice(0, 4).map(([label, entry]) => {
      const times = entry.count > 1 ? ` (×${entry.count})` : ''
      const outcome = entry.outcome === undefined ? '' : ` -> ${entry.outcome}`
      return `${label}${times}${outcome}`
    })
    const more = grouped.size > 4 ? ` +${grouped.size - 4} more` : ''
    const line = `[ops ${span}: ${parts.join('; ')}${more}]`
    return line.length <= 240 ? line : `${line.slice(0, 237)}…]`
  }

  // Manifest: read-only calls, deduplicated by signature, with their seqs.
  const reads = new Map<string, number[]>()
  for (const call of calls) {
    if (call.kind !== 'read' || supersededSeqs.has(call.seq)) continue
    const seqs = reads.get(call.signature) ?? []
    seqs.push(call.seq)
    reads.set(call.signature, seqs)
  }

  const lines: string[] = []
  const imageLines = new Map<number, string[]>()
  for (const image of images) {
    const target = imageLines.get(image.seq) ?? []
    target.push(`[image seq=${image.seq} attachmentId="${image.attachmentId}" mime="${image.mime}" | omitted; ctx_recall(seq=${image.seq})]`)
    imageLines.set(image.seq, target)
  }

  let userBlocks = 0
  let assistantBlocks = 0
  let subagentBlocks = 0
  let fromAgentBlocks = 0
  let outgoingBlocks = 0
  const outgoing = outgoingOf(source, draft)
  type Slot = { seq: number; block?: ProseBlock; outgoing?: OutgoingBlock }
  const timeline: Slot[] = [
    ...blocks.map((block): Slot => ({ seq: block.seq, block })),
    ...outgoing.map((item): Slot => ({ seq: item.seq, outgoing: item })),
  ].sort((a, b) => a.seq - b.seq || (a.block === undefined ? -1 : 1))
  const emittedImages = new Set<number>()
  // Write-class calls that arrived since the last assistant reply.
  const pendingOps: OpsCall[] = []
  // Tools whose text already appears as a [To-*] line must not also become an
  // anchor: one action, one line.
  const SENT = new Set(['subagent', 'subagent_fork', 'send_message', 'schedule_create'])
  const writes = calls.filter((call) => call.kind === 'write' && !SENT.has(call.tool))
  let writeCursor = 0
  for (const item of timeline) {
    const block = item.block
    if (block === undefined) {
      const sent = item.outgoing as OutgoingBlock
      outgoingBlocks += 1
      const label = sent.kind === 'subagent' ? `To-Subagent#${sent.seq} ${sent.name}`
        : sent.kind === 'message' ? `To-Agent#${sent.seq} ${sent.name}`
        : `To-Schedule#${sent.seq} ${sent.name}`
      lines.push(`[${label}] ${sent.text}`)
      continue
    }
    while (writeCursor < writes.length && (writes[writeCursor] as OpsCall).seq < block.seq) {
      pendingOps.push(writes[writeCursor] as OpsCall)
      writeCursor += 1
    }
    const pending = imageLines.get(block.seq)
    if (pending !== undefined) {
      lines.push(...pending)
      emittedImages.add(block.seq)
    }
    if (block.role === 'user') {
      userBlocks += 1
      lines.push(`[User#${block.seq}] ${block.text}`)
      continue
    }
    if (block.role === 'from-agent') {
      // A brief from the parent agent: the subagent's context, labelled as what
      // it is.
      fromAgentBlocks += 1
      const who = block.agent === undefined ? '' : ` ${block.agent}`
      lines.push(`[From-Agent#${block.seq}${who}] ${block.text}`)
      continue
    }
    if (block.role === 'subagent') {
      // Labelled as the reviewer, never as the user: the answer is the point,
      // misattributing it is not.
      subagentBlocks += 1
      const who = block.agent === undefined ? '' : ` ${block.agent}`
      lines.push(`[Subagent#${block.seq}${who}] ${block.text}`)
      continue
    }
    assistantBlocks += 1
    if (pendingOps.length > 0) {
      lines.push(anchorOf(pendingOps.splice(0, pendingOps.length)))
    }
    lines.push(`[Assistant#${block.seq}] ${block.text}`)
  }
  // Images in turns that produced no prose still deserve a line.
  for (const [seq, pending] of imageLines) if (!emittedImages.has(seq)) lines.push(...pending)
  // Operations after the last assistant reply still happened: an unflushed tail
  // is a whole batch of state changes that silently left the card.
  while (writeCursor < writes.length) {
    pendingOps.push(writes[writeCursor] as OpsCall)
    writeCursor += 1
  }
  if (pendingOps.length > 0) lines.push(anchorOf(pendingOps.splice(0, pendingOps.length)))

  const manifest = [...reads.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([signature, seqs]) => `- ${signature} (${seqs.join(',')})`)

  const readCalls = calls.filter((call) => call.kind === 'read').length
  const headerLine = header(draft.startSeq, draft.endSeq, draft.nodeCount, ['reasoning', 'tool_io', ...(images.length === 0 ? [] : [`images:${images.length}`])], images.length)
  const tail =
    manifest.length === 0
      ? ''
      : `\n<manifest reads="${readCalls}->${reads.size}">\n${manifest.join('\n')}\n</manifest>`
  const text = `${headerLine}\n${lines.join('\n')}${tail}\n</lod1>`

  const rawTokens = draft.entries.reduce((total, entry) => total + estimateTokens('x'.repeat(Math.max(0, entry.bytes))), 0)
  const cardTokens = estimateTokens(text)
  return {
    text,
    stats: {
      rawTokens,
      cardTokens,
      ratio: rawTokens === 0 ? 0 : cardTokens / rawTokens,
      userBlocks,
      assistantBlocks,
      subagentBlocks,
      fromAgentBlocks,
      outgoingBlocks,
      opsLines: calls.filter((call) => call.kind === 'write').length,
      manifestLines: reads.size,
      images: images.length,
      supersededReads: superseded.length,
      nodes: draft.nodeCount,
    },
  }
}
