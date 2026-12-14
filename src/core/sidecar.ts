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

/**
 * Default side-chain deadline: one minute.
 *
 * The sidecar runs from the idle hook, is bound to the caller's `signal`, and is
 * aborted the moment the user speaks, so the deadline only bounds a window
 * nobody is waiting in. Two real measurements set it: 15s timed out mid-summary
 * and 25s timed out on a 14k token transcript, both silently falling back to the
 * deterministic directory — the one outcome a fold must never reach quietly.
 *
 * Past this the briefing is reported as failed rather than degraded in silence:
 * the fold receipt says `AI 摘要失败：timeout`, and the test tool says so too.
 */
export const SIDECAR_TIMEOUT_MS = 60_000

/**
 * Output ceiling for one summary request.
 *
 * Not a budget: nothing asks the model to stay under it, it only exists so a
 * runaway generation cannot bill forever. It was briefly lowered to 4000 to
 * "match the instruction", which cut briefings mid-sentence and threw them
 * away — the failure `c18c014` exists to prevent. Keep it out of reach.
 */
export const SUMMARY_RUNWAY_TOKENS = 8_000

/** One collected summary. */
export interface SidecarResult {
  ok: boolean
  text: string
  reason?: string
  /** True when the model was cut off by the output cap rather than finishing. */
  truncated?: boolean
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
      if (failure === 'max-tokens' && text.trim().length >= 120) {
        // The answer was cut off mid-sentence, but everything before the cut is
        // real: a truncated briefing still names paths and commands, and
        // discarding it costs a full archive of usable context. Take it and say
        // so, rather than falling back to a bare directory.
        return { ok: true, text, reason: 'max-tokens', truncated: true }
      }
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

/**
 * Instruction for the fold summary.
 *
 * Six fixed sections. `What Happened` leads because it answers the only question
 * a reader actually asks — "what happened in this range?" — and because a real
 * briefing was once returned that could not answer it at all: it listed ports,
 * paths and constants for a range whose substance was a design argument, and the
 * user's verdict was "我怎么看上去什么重要的信息都没看到".
 *
 * The five reference sections follow in order of what it costs to lose them:
 *
 * 1. `Standing State` — a fold once dropped the name of a long-running reviewer
 *    agent and the next turn spawned a duplicate of it.
 * 2. `Procedures & Commands` — a fold once dropped "a `v*` tag publishes via
 *    GitHub Actions; never run `npm publish` locally", and the next turn ran the
 *    forbidden command and hit the account's 2FA. Procedures are the class of
 *    knowledge that positional excerpts lose most often, because they are stated
 *    in the middle of long messages and never repeated.
 * 3. `Decisions & Constraints`, 4. `Open Work & Errors`, 5. `Files & Symbols` —
 *    the last is recoverable from the archive footer, so it is cut first.
 *
 * Prohibitions are called out explicitly: a briefing that says only "use CI to
 * publish" leaves the model free to invent the local command as well.
 *
 * Two waste modes are named in the rules, both observed in production: repeating
 * the per-turn system context (working directory, time zone, file policy, GUI
 * URL, checkout path) spent a third of one briefing's budget telling the reader
 * what it is told every single turn; and reporting "HEAD 087f1c5, 212 tests" as
 * though current, when both had moved by the next fold.
 */
export function foldSummaryInstruction(): string {
  return [
    'You are compressing a transcript that is about to leave the context window.',
    'Write a briefing for the assistant who continues this work, so it can act without re-reading the originals.',
    'Use exactly these six sections, in this order, with these exact titles:',
    '## What Happened — 3 to 8 bullets, in order: what the user asked for, what was built or decided, and how it ended. Name the artifacts (files, commits, commands, numbers). This is the section that tells a reader whether the thread was lost; make it specific enough that someone who was not there could retell it.',
    '## Standing State — facts that stay true across turns: named subagents and what each is for, background jobs, ports, running processes, and environment or account overrides (for example "the host compactor is off", "the npm account has 2FA enabled", "the running build predates the source change"). Write "none" when nothing stands.',
    '## Procedures & Commands — how to build, test, release, deploy or migrate: the commands themselves, copied verbatim, with the trigger that selects them (a tag, a script, a config file). If the transcript forbids an action, record the prohibition here with its reason: a forbidden command matters as much as an allowed one.',
    '## Decisions & Constraints — what was chosen, with the exact names, constants and paths, and which options were rejected and why.',
    '## Open Work & Errors — what is unfinished, and what broke: the exact error text or code, and the fix if one was found.',
    '## Files & Symbols — every path, function, type, config key or workflow file that matters, one per line.',
    'Rules:',
    '- Copy identifiers verbatim: paths, commands, flags, versions, error codes, config keys. Never translate or paraphrase them.',
    '- Never invent. If the transcript does not say it, it does not belong in the briefing.',
    '- Do not repeat what the reader is handed every single turn: working directory, operating system, time zone, file policy, GUI URL, checkout path, model name. Mention one only when it changed during this range.',
    '- Facts that move — HEAD, test counts, ports, PIDs, versions — carry the moment they were true: "HEAD 087f1c5 at the time of this range". Never state them as if current.',
    '- Keep negatives and prohibitions as written; do not soften them into advice.',
    '- Be terse: aim for 500-800 tokens and never exceed 1000. No preamble, no closing remarks.',
    '',
    'Transcript:',
  ].join('\n')
}

/** Default instruction, for callers that do not tune the budget. */
export const FOLD_SUMMARY_INSTRUCTION = foldSummaryInstruction()

/** Inputs to {@link buildFoldSummaryOptions}. */
export interface FoldSummaryInput {
  provider: string
  model: string
  /** Real transcript of the range being folded, built by `buildSummaryTranscript`. */
  digest: string
  maxTokens: number
  sessionId?: string
  reasoningEffort?: string
  signal?: AbortSignal
  /**
   * Instruction to send instead of the shipped one. Only the prompt test uses
   * this: a variant that cannot be swapped cannot be compared.
   */
  instruction?: string
}

/**
 * Build the summary request for a heavy fold.
 *
 * The input is a transcript of the folded range, not the live conversation:
 * replaying a 500k prefix would defeat the point of folding it. It is also not
 * the deterministic directory — that directory is already cut to the first and
 * last hundred characters of each message, which is exactly how the procedure
 * "a `v*` tag publishes via CI" disappeared before any model could read it.
 */
export function buildFoldSummaryOptions(input: FoldSummaryInput): Record<string, unknown> {
  return {
    provider: input.provider,
    model: input.model,
    messages: [{ role: 'user', content: [{ type: 'text', text: `${input.instruction ?? foldSummaryInstruction()}\n${input.digest}` }] }],
    ...(input.reasoningEffort === undefined ? {} : { reasoningEffort: input.reasoningEffort }),
    ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
    ...(input.signal === undefined ? {} : { signal: input.signal }),
    maxTokens: input.maxTokens,
    purpose: 'compaction',
  }
}
