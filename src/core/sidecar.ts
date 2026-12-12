/**
 * Hot-prefix side-chain summarization (Step 2).
 *
 * The request replays the conversation prefix from node 0 and only then appends
 * the folding instruction, which is what makes the provider's warm prefix cache
 * apply. Verified against DSH's own summarizer
 * (`dsh-compaction-basic/src/summarizer.ts:109-163`).
 *
 * Deliberately *not* frozen: `dsh-compaction-effort-inherit` mutates
 * `options.reasoningEffort` in place for `purpose === 'compaction'`.
 */
import type { ProjectEvent } from './project.ts'

/** Inputs to {@link buildSidecarOptions}. */
export interface SidecarInput {
  provider: string
  model: string
  /**
   * Conversation prefix, starting at surface node 0. Pass the real message
   * objects (`toolCallId`, `isError`, `source` included) — stripping them makes
   * any tool result unusable upstream and invalidates the cached prefix.
   */
  prefix: readonly unknown[]
  /** Tool schemas of the live request; omitting them guarantees a cache miss. */
  tools?: readonly unknown[]
  toolHistory?: unknown
  instruction: string
  maxTokens: number
  sessionId?: string
  reasoningEffort?: string
  signal?: AbortSignal
}

/**
 * Build the `GenerateOptions` for a side-chain request.
 * @param input - prefix, instruction and routing metadata.
 * @returns a mutable options object (never frozen on purpose).
 */
export function buildSidecarOptions(input: SidecarInput): Record<string, unknown> {
  const messages = [...input.prefix, { role: 'user', content: [{ type: 'text', text: input.instruction }] }]
  return {
    provider: input.provider,
    model: input.model,
    messages,
    ...(input.tools === undefined || input.tools.length === 0 ? {} : { tools: [...input.tools] }),
    ...(input.toolHistory === undefined ? {} : { toolHistory: input.toolHistory }),
    ...(input.reasoningEffort === undefined ? {} : { reasoningEffort: input.reasoningEffort }),
    ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
    ...(input.signal === undefined ? {} : { signal: input.signal }),
    maxTokens: input.maxTokens,
    // Keeps `dsh-compaction-effort-inherit` engaged, exactly like the host's own
    // summarizer, without pretending to be a compaction record.
    purpose: 'compaction',
  }
}

/** Default side-chain deadline: never block the user's next turn for longer. */
export const SIDECAR_TIMEOUT_MS = 15_000

/** One collected summary. */
export interface SidecarResult {
  ok: boolean
  text: string
  reason?: string
}

/**
 * Text carried by one stream chunk.
 *
 * Real DSH streams deltas (`text-delta`), not whole text blocks, and reports
 * failure as a terminal `finish` chunk instead of throwing
 * (`dsh-llm/src/types.ts:496-508`).
 */
function chunkText(chunk: unknown): string {
  if (chunk === null || typeof chunk !== 'object') return ''
  const record = chunk as { type?: string; text?: string }
  return record.type === 'text-delta' && typeof record.text === 'string' ? record.text : ''
}

/** Terminal failure reason of a `finish` chunk, if any. */
function finishFailure(chunk: unknown): string | undefined {
  if (chunk === null || typeof chunk !== 'object') return undefined
  const record = chunk as { type?: string; reason?: { kind?: string } }
  if (record.type !== 'finish') return undefined
  const kind = record.reason?.kind
  if (kind === undefined || kind === 'stop') return undefined
  // DSH has no `length` kind; a truncated answer surfaces as `max-tokens` and
  // must be treated as a failure, exactly like the host summarizer does.
  return kind
}

/**
 * Run one side-chain request with a hard deadline that also covers a hung
 * first byte: the timer aborts the request itself, it does not merely stop
 * waiting for the next chunk.
 */
export async function runSidecar(
  llm: { stream(options: Record<string, unknown>): AsyncIterable<unknown> },
  options: Record<string, unknown>,
  limitMs = SIDECAR_TIMEOUT_MS,
  parent?: AbortSignal,
): Promise<SidecarResult> {
  // A parent that is already aborted must not spend a request at all.
  const parentAborted = (): boolean => parent?.aborted === true
  if (parentAborted()) return { ok: false, text: '', reason: 'aborted' }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), limitMs)
  const forward = (): void => controller.abort()
  parent?.addEventListener('abort', forward, { once: true })
  options.signal = controller.signal

  let text = ''
  let iterator: AsyncIterator<unknown> | undefined
  let finished = false
  try {
    iterator = llm.stream(options)[Symbol.asyncIterator]()
    // Race every step against the deadline: a provider that ignores `signal`
    // would otherwise keep the maintenance window blocked for the whole timeout.
    const abortReject = new Promise<never>((_resolve, reject) => {
      const onAbort = (): void => reject(new Error('aborted'))
      if (controller.signal.aborted) onAbort()
      else controller.signal.addEventListener('abort', onAbort, { once: true })
    })
    void abortReject.catch(() => {})
    for (;;) {
      const step = await Promise.race([iterator.next(), abortReject])
      if (step.done === true) {
        finished = true
        break
      }
      text += chunkText(step.value)
      const failure = finishFailure(step.value)
      if (failure !== undefined) return { ok: false, text, reason: failure }
    }
  } catch (error) {
    const reason = controller.signal.aborted
      ? parentAborted()
        ? 'aborted'
        : 'timeout'
      : error instanceof Error
        ? error.message
        : 'stream failed'
    return { ok: false, text, reason }
  } finally {
    clearTimeout(timer)
    parent?.removeEventListener('abort', forward)
    // An abandoned stream keeps the remote request open until the server times
    // out, so always close it when we leave early.
    if (!finished) {
      controller.abort()
      void iterator?.return?.().catch(() => {})
    }
  }
  if (controller.signal.aborted) return { ok: false, text, reason: 'timeout' }
  return text.length > 0 ? { ok: true, text } : { ok: false, text, reason: 'empty summary' }
}

/** Render the drafting instruction appended to the prefix. */
export function sidecarInstruction(events: readonly ProjectEvent[]): string {
  const index = events.map((event, position) => `${position + 1}. seq ${event.seq} ${event.type}`).join('\n')
  return [
    'Summarize the conversation above for future turns. Answer with strict JSON only:',
    '{"goal_delta":string,"decisions":string[],"artifacts":[{"path":string,"symbol":string,"line":number}],"open_issues":string[]}',
    'Rules: keep exact paths, symbols, constants and error codes; never invent; keep it under 600 tokens.',
    'The messages you are summarizing:',
    index,
  ].join('\n')
}

/**
 * Instruction for the fold summary. Six fixed sections: the five event-shaped
 * ones plus `Standing State`, which is where durable facts live — named
 * subagents, background jobs, active overrides. That section exists because a
 * fold once dropped the name of a long-running reviewer agent, and the next turn
 * spawned a duplicate of it.
 */
export function foldSummaryInstruction(maxTokens: number): string {
  return [
    'You are compressing the transcript below, which is about to leave the context window.',
    'Write a briefing for the assistant that will continue this work. Use exactly these six sections, in this order:',
    '## Standing State — facts that stay true across turns: named subagents and what each one is for, background jobs, listening ports, long-running processes, and active overrides such as "the host compactor is off" or "the running build predates the source change". Write "none" when nothing is standing.',
    '## Constraints & Rejections — rules the user set, and options that were tried and rejected (say why).',
    '## Decisions — what was chosen, with the exact names, constants and paths.',
    '## Files & Symbols — every file path, function and type that matters, one per line.',
    '## Errors & Fixes — what broke, the exact error text or code, and what fixed it.',
    '## Open Work — what is unfinished or next.',
    'Rules: be terse; keep exact identifiers verbatim (paths, symbols, numbers, error codes); never invent; no preamble;',
    `if a section is empty write "none"; stay under ${maxTokens} tokens.`,
    '',
    'Transcript:',
  ].join('\n')
}

/** Default instruction, for callers that do not tune the budget. */
export const FOLD_SUMMARY_INSTRUCTION = foldSummaryInstruction(2000)

/** Inputs to {@link buildFoldSummaryOptions}. */
export interface FoldSummaryInput {
  provider: string
  model: string
  /** Deterministic per-turn digest of the range about to be folded. */
  digest: string
  maxTokens: number
  sessionId?: string
  reasoningEffort?: string
  signal?: AbortSignal
}

/**
 * Build the summary request for a heavy fold.
 *
 * The digest — not the live conversation — is the input on purpose: replaying a
 * 500k prefix would defeat the point of folding it, while the digest already
 * carries every turn's intent, conclusion, files and errors.
 */
export function buildFoldSummaryOptions(input: FoldSummaryInput): Record<string, unknown> {
  return {
    provider: input.provider,
    model: input.model,
    messages: [{ role: 'user', content: [{ type: 'text', text: `${foldSummaryInstruction(input.maxTokens)}\n${input.digest}` }] }],
    ...(input.reasoningEffort === undefined ? {} : { reasoningEffort: input.reasoningEffort }),
    ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
    ...(input.signal === undefined ? {} : { signal: input.signal }),
    maxTokens: input.maxTokens,
    purpose: 'compaction',
  }
}
