/**
 * Entry defence: repeat-read interception, then birth-point externalization.
 *
 * Three hard-won rules, each verified against DSH 0.2.2-rc.5:
 *
 * 1. **The payload lives in `result`, not in `decision`.** `pipeline.ts:495-498`
 *    resolves `next()` with a bare `{ kind: 'accept' }`, and only at `:528-532`
 *    does it merge `decision.content ?? result.content`. A listener that reads
 *    the decision alone sees nothing in production.
 * 2. **Plain registration, never `prepend`.** `dsh-spill-policy` prepends itself
 *    and is therefore the outer layer; registering plainly keeps us inside it,
 *    where the raw untruncated output is still visible.
 * 3. **Anything we cannot represent is passed through untouched** — PTC inner
 *    calls, `value`-replacing decisions, failed results for the ledger, and the
 *    plugin's own tools (a `ctx_recall` page must never be re-archived, or the
 *    model can loop forever).
 */
import type { Context } from '@deepseek-ai/cordis'
import type { PostToolDecision, ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import { renderObjectCard, summarizeArgs } from '../core/card.ts'
import { sha256Hex, shortHandle } from '../core/hash.ts'
import type { CtxStore, StoreRegistry } from '../core/store.ts'
import { countLines } from '../core/tokens.ts'
import type { CtxVmConfig } from '../config.ts'
import type { Logger } from '../log.ts'

/** Tools whose output must stay byte-exact: re-archiving them invites a loop. */
// Skill bodies are instructions the model must follow verbatim: a card that
// hides the middle of a rulebook is worse than the tokens it saves.
const EXEMPT_TOOLS = new Set(['ctx_recall', 'ctx_pin', 'ctx_vm', 'skill'])

/** Collaborators needed by the tool-result pipeline. */
export interface EntryDefenceDeps {
  config: CtxVmConfig
  registry: StoreRegistry
  log: Logger
  /** Current log head for one session; `fallback` comes from the live session. */
  headSeqOf(sessionId: string, fallback: number): number
}

/** Text-only content extraction; anything exotic is left untouched. */
function textOf(content: readonly unknown[] | undefined): string | undefined {
  if (!Array.isArray(content)) return undefined
  const parts: string[] = []
  for (const block of content) {
    const candidate = block as { type?: string; text?: unknown }
    if (candidate.type !== 'text' || typeof candidate.text !== 'string') return undefined
    parts.push(candidate.text)
  }
  return parts.join('\n')
}

/** Best-effort `path`: the normalized result wins over the raw argument. */
function readPathOf(result: ToolExecutionResult, args: unknown): string | undefined {
  const value = (result as { value?: unknown }).value
  if (value !== null && typeof value === 'object') {
    const candidate = (value as Record<string, unknown>)['path']
    if (typeof candidate === 'string' && candidate.length > 0) return candidate
  }
  if (args === null || typeof args !== 'object') return undefined
  const record = args as Record<string, unknown>
  const candidate = record['path'] ?? record['file_path'] ?? record['filePath']
  return typeof candidate === 'string' && candidate.length > 0 ? candidate : undefined
}

/**
 * Ledger suffix for a partial read.
 *
 * A range read used to skip the ledger outright, so the same 65 lines read three
 * times produced a full card three times. Two different ranges must not claim to
 * be "unchanged" relative to each other, but one range is byte-identical to
 * itself — so the range belongs in the key rather than in a veto.
 */
function readRangeKey(args: unknown): string {
  if (args === null || typeof args !== 'object') return ''
  const record = args as Record<string, unknown>
  const offset = record['offset']
  const limit = record['limit']
  if (offset === undefined && limit === undefined) return ''
  return `@${String(offset ?? 1)}:${String(limit ?? 'end')}`
}

/** Replace text content while preserving every other decision field. */
function withText(decision: Extract<PostToolDecision, { kind: 'accept' }>, text: string): PostToolDecision {
  const contexts = decision.additionalContexts
  return {
    kind: 'accept',
    content: [{ type: 'text', text }],
    ...(contexts === undefined || contexts.length === 0 ? {} : { additionalContexts: contexts }),
  }
}

/** One-line tombstone for a read whose bytes are still above in the context. */
export function unchangedNotice(path: string, hash: string, bytes: number, lines: number, sample = ''): string {
  // The sample matters: a model that re-reads a file 40 turns later usually wants
  // the lines back inside its recency window, not a pointer to turn 3. Three lines
  // keep that cheap while still anchoring the edit.
  const head = sample.length === 0 ? '' : `\nfirst lines:\n${sample}`
  return `[ctx-vm] unchanged: ${path} — ${bytes} bytes / ${lines} lines, sha256:${shortHandle(hash, 12)}. Identical content is already in the context above; nothing new to read. To bring the bytes back into the recent window, read a different range (\`offset\`/\`limit\`) — that always materializes.${head}`
}

/** First lines of a file, clipped, for the tombstone sample. */
export function sampleLines(text: string, count: number): string {
  return text
    .split('\n')
    .slice(0, count)
    .map((line) => (line.length > 120 ? `${line.slice(0, 117)}...` : line))
    .join('\n')
}

/** Applied when a file changed but its previous version is still resident. */
export function changedNotice(path: string, previousBytes: number, bytes: number, lines: number): string {
  return `[ctx-vm] changed: ${path} — previous version above was ${previousBytes} bytes; current on-disk content is ${bytes} bytes / ${lines} lines.`
}

/**
 * Repeat read of a file that was externalized into a card.
 *
 * Its bytes never entered the conversation, so the only correct answer names the
 * archive handle instead of pointing at content that is not there.
 */
export function externalizedNotice(path: string, handle: string): string {
  return `[ctx-vm] unchanged: ${path} — the same content was archived as ${handle} when it was read. It was never printed in full; fetch it with ctx_recall({ id: "${handle}" }).`
}

/** Outcome of the repeat-read rule. */
export type DedupeOutcome = { kind: 'unchanged'; notice: string } | { kind: 'changed'; notice: string }

/**
 * Repeat-read rule: identical bytes plus a still-resident earlier read means
 * the model already has them, so the result collapses to one line. A *changed*
 * file keeps its full new content — the notice only annotates it, because
 * dropping bytes the model has not seen would be lossy.
 */
export function applyDedupe(
  store: CtxStore,
  path: string,
  text: string,
  headSeq: number,
  activeWindow: number,
  handle?: string,
  /** Ledger key; a range read carries its range so ranges never collide. */
  ledgerKey: string = path,
): DedupeOutcome | undefined {
  const bytes = Buffer.byteLength(text, 'utf8')
  const hash = sha256Hex(text)
  const previous = store.getRead(ledgerKey)
  store.setRead(ledgerKey, hash, headSeq, bytes, handle)
  if (previous === undefined) return undefined
  // The earlier read was externalized into a card, so those bytes never entered
  // the conversation. Claiming "already above" would send the model hunting for
  // text it has never seen; point at the archive instead.
  if (previous.contentHash === hash && previous.handle !== undefined) {
    store.bumpStat('dedupe_hits')
    store.bumpStat('dedupe_bytes_saved', bytes)
    return { kind: 'unchanged', notice: externalizedNotice(path, previous.handle) }
  }
  // A fold may have replaced the earlier read with a checkpoint: the model no
  // longer has those bytes above, so the distance heuristic alone would claim
  // "unchanged" and send it looking for text that is no longer there.
  const resident = headSeq - previous.eventSeq <= activeWindow && !store.isFolded(previous.eventSeq)
  if (previous.contentHash === hash) {
    if (!resident) return undefined
    store.bumpStat('dedupe_hits')
    store.bumpStat('dedupe_bytes_saved', bytes)
    return { kind: 'unchanged', notice: unchangedNotice(path, hash, bytes, countLines(text), sampleLines(text, 3)) }
  }
  if (resident) return { kind: 'changed', notice: changedNotice(path, previous.bytes, bytes, countLines(text)) }
  return undefined
}

/**
 * Birth-point externalization: archive the raw output, return a dense card.
 * Leaves small results, first-time small reads and anything already compact
 * untouched.
 */
export function applyObjectify(
  store: CtxStore,
  tool: string,
  args: unknown,
  text: string,
  config: CtxVmConfig,
  preamble?: string,
  ok?: boolean,
): string | undefined {
  const bytes = Buffer.byteLength(text, 'utf8')
  const rules = config.objectify
  if (!rules.enabled) return undefined
  if (EXEMPT_TOOLS.has(tool)) return undefined
  if (tool === 'read' && bytes <= rules.exemptReadMaxBytes) return undefined
  // Size is the only trigger. A line count used to trigger on its own, which
  // externalized output like 3.4KB of `git log --shortstat` (61 blank-padded
  // lines): cheap to send, and a recall round trip costs more than it saves.
  if (bytes < rules.minBytes) return undefined

  const object = store.putObject({ kind: `tool:${tool}`, media: 'text/plain', body: Buffer.from(text, 'utf8'), text })
  // Keep the archive bounded. One SUM over an index is cheap; the expensive part
  // (unlinking ~10% of the archive) only runs once the high watermark is crossed.
  store.gc(config.store, object.hash)
  const card = renderObjectCard(
    { tool, argsLabel: summarizeArgs(args), text, bytes: object.bytes, lines: object.lines, hash: object.hash, ok },
    { headLines: rules.headLines, tailLines: rules.tailLines, errorFrames: rules.errorFrames, maxLineChars: 160 },
  )
  const full = preamble === undefined ? card : `${preamble}\n${card}`
  // A card that is not clearly smaller would cost more context than it saves.
  if (Buffer.byteLength(full, 'utf8') * 2 > bytes) return undefined
  // Stats are booked by the caller, and only for the card it actually returns:
  // a repeat read that this call externalizes but then dedupes away must not be
  // counted as both an externalization and a dedupe hit.
  return full
}

/** Decide what the model actually sees for one finished tool call. */
export function transformToolResult(
  deps: EntryDefenceDeps,
  exec: Pick<ToolExecution, 'name'> & { arguments?: unknown; parent?: unknown },
  sessionId: string,
  result: ToolExecutionResult,
  decision: PostToolDecision,
  fallbackHeadSeq = 0,
): PostToolDecision {
  if (decision.kind !== 'accept') return decision
  // A `value` replacement replaces the machine payload; leaving it alone keeps
  // the schema contract intact and is simply not our business.
  if (Object.hasOwn(decision, 'value')) return decision
  // PTC inner calls never reach the conversation surface and must stay pristine.
  if (exec.parent !== undefined) return decision
  if (EXEMPT_TOOLS.has(exec.name)) return decision

  const content = decision.content ?? result.content
  const text = textOf(content)
  if (text === undefined || text.length === 0) return decision

  try {
    const store = deps.registry.get(sessionId)
    const headSeq = deps.headSeqOf(sessionId, fallbackHeadSeq)

    // Externalize first: the card decides whether the model ever saw these
    // bytes, and the dedupe ledger must record that same answer.
    const card = applyObjectify(store, exec.name, exec.arguments, text, deps.config, undefined, result.isError === false)
    const handle = card === undefined ? undefined : /handle (obj:[0-9a-f]{16})/.exec(card)?.[1]
    // Book the saving only for a card that is actually shown to the model.
    const deliver = (payload: string): string => {
      store.bumpStat('objects_externalized')
      store.bumpStat('bytes_externalized', Math.max(0, Buffer.byteLength(text, 'utf8') - Buffer.byteLength(payload, 'utf8')))
      return payload
    }

    if (deps.config.dedupe.enabled && exec.name === 'read' && !result.isError) {
      const path = readPathOf(result, exec.arguments)
      if (path !== undefined) {
        const outcome = applyDedupe(store, path, text, headSeq, deps.config.dedupe.activeWindowEvents, handle, path + readRangeKey(exec.arguments))
        if (outcome?.kind === 'unchanged') return withText(decision, outcome.notice)
        if (outcome?.kind === 'changed') {
          const full = `${outcome.notice}\n\n${text}`
          return withText(decision, card === undefined ? full : deliver(`${outcome.notice}\n${card}`))
        }
      }
    }

    if (card !== undefined) return withText(decision, deliver(card))
  } catch (error) {
    // Fail open: any archive failure must leave the tool result exactly as the
    // tool produced it. A thrown post-execute is reported to the model as a
    // failed tool call, which is strictly worse than losing the optimization.
    deps.log.error('entry defence skipped; passing the original result through', error)
  }
  return decision
}

/** Mount the post-execute listener. Returns the disposer. */
export function installEntryDefence(ctx: Context, deps: EntryDefenceDeps): () => void {
  return ctx.on('tools/post-execute', async (exec, result, next): Promise<PostToolDecision> => {
    const downstream = await next()
    try {
      const session = exec.agent?.session
      if (session === undefined) return downstream
      return transformToolResult(deps, exec, String(session.id), result, downstream, Number(session.seq))
    } catch (error) {
      deps.log.error('post-execute crashed; passing the original result through', error)
      return downstream
    }
  })
}
