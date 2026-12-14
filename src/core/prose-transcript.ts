/**
 * The summary transcript: prose only.
 *
 * A fold range is 92% noise by token count — measured on this repository's own
 * session: reasoning 38%, tool results 29%, tool call arguments 24%. What a
 * human would call "the conversation" is the remaining 8%: what the user asked
 * for and what the assistant concluded.
 *
 * So the summariser reads exactly that, in full. No per-message head/tail
 * clipping (which cut mid-sentence and left conclusions dangling), no tool
 * stubs (whose 160-character prefixes read like findings while carrying none of
 * them), no injected environment reminders (the same boilerplate every turn).
 *
 * What the prose loses — the commands that were actually run — is not left to
 * the model to remember. `tool-index.ts` rebuilds it deterministically and
 * appends it to the card, where it cannot be paraphrased or dropped.
 */
import { textOfEvent } from './project.ts'
import type { FoldDraft, FoldSource } from './fold.ts'

/**
 * Injected context, not conversation.
 *
 * These arrive as `user/message` with a source kind and a `<system-reminder>`
 * wrapper. They restate the working directory, the clock and the PTC state on a
 * schedule; a briefing that repeated them would spend its budget on facts the
 * reader is handed every single turn.
 */
export const REMINDER_KINDS: readonly string[] = ['runtime-context', 'ptc-mode', 'time-context', 'skill-catalog']

/** True when this user event is injected environment, not something a human typed. */
export function isReminder(event: unknown): boolean {
  if (typeof event !== 'object' || event === null) return false
  const data = (event as { data?: unknown }).data
  if (typeof data !== 'object' || data === null) return false
  const source = (data as { source?: unknown }).source
  if (typeof source === 'object' && source !== null) {
    const kind = (source as { kind?: unknown }).kind
    if (typeof kind === 'string' && REMINDER_KINDS.includes(kind)) return true
  }
  // The wrapper is the second signal: some reminders arrive without a kind.
  // Read the content directly rather than through `textOfEvent`, which keys off
  // the event type and would miss anyone holding a bare payload.
  const content = (data as { content?: unknown }).content ?? (data as { message?: { content?: unknown } }).message?.content
  const text = Array.isArray(content)
    ? content
        .map((block) => (typeof block === 'object' && block !== null && typeof (block as { text?: unknown }).text === 'string' ? (block as { text: string }).text : ''))
        .join('\n')
    : textOfEvent(event as never)
  return text.trimStart().startsWith('<system-reminder>')
}

/** One block in the prose transcript. */
export interface ProseBlock {
  seq: number
  turn: number
  /**
   * `subagent` is a user-role message that carries a subagent's answer, not
   * something a human typed. Keeping it (its content is the whole point of
   * delegating) while labelling it honestly is the difference between "the user
   * said this" and "the reviewer said this".
   */
  role: 'user' | 'assistant' | 'subagent' | 'from-agent'
  text: string
  /** Which subagent answered, when the notice names one. */
  agent?: string
}

/** The notification wrapper around a subagent's closing message. */
const SUBAGENT_NOTICE = /^\s*Background subagent (\S+) finished\b/
const CLOSING_PREAMBLE = /^\s*Its closing message:\s*$/

/**
 * A message from the parent agent into a subagent session.
 *
 * This plugin runs inside subagents too, and there the brief arrives as a
 * user-role message wrapped in one line — exactly the shape that would be
 * misread as the human speaking.
 */
const AGENT_MESSAGE = /^\s*Agent (\S+) sent a message:\s*/

/**
 * Harness policy appended to every delegated brief. It tells the subagent how to
 * finish, not what the task is, so it belongs to the prompt, not to the record of
 * what was asked.
 */
const DELEGATION_TRAILER = /\n?Your final answer is delivered automatically[\s\S]*$/m

/** Peel the parent-agent envelope off a delegated brief. */
export function stripAgentEnvelope(text: string): { text: string; agent?: string } {
  const match = AGENT_MESSAGE.exec(text)
  const body = (match?.[1] === undefined ? text : text.slice(match[0].length)).replace(DELEGATION_TRAILER, '').trim()
  return match?.[1] === undefined ? { text: body } : { text: body, agent: match[1] }
}

/**
 * Strip the notification boilerplate, keep the message.
 *
 * Every completed subagent arrives as a user-role message that opens with two
 * lines of harness prose — the same lines, every time, ~30 tokens each. The
 * answer is what matters; the wrapper is what the reader already knows.
 */
export function stripSubagentNotice(text: string): { text: string; agent?: string } {
  const lines = text.split('\n')
  let agent: string | undefined
  const kept: string[] = []
  for (const line of lines) {
    const notice = SUBAGENT_NOTICE.exec(line)
    if (notice?.[1] !== undefined) {
      agent = notice[1]
      continue
    }
    if (CLOSING_PREAMBLE.test(line)) continue
    kept.push(line)
  }
  return { text: kept.join('\n').trim(), ...(agent === undefined ? {} : { agent }) }
}

/** Every user and assistant prose block of a fold range, in order. */
export function proseBlocks(source: FoldSource, draft: FoldDraft): ProseBlock[] {
  const blocks: ProseBlock[] = []
  for (const entry of draft.entries) {
    if (entry.role !== 'user' && entry.role !== 'assistant') continue
    const event = source.eventAt(entry.seq)
    if (event === undefined) continue
    const raw = textOfEvent(event).trim()
    if (raw.length === 0) continue
    if (entry.role === 'user' && isReminder(event)) continue
    const kind = (event.data as { source?: { kind?: unknown } } | undefined)?.source?.kind
    if (entry.role === 'user' && kind === 'subagent-settled') {
      const stripped = stripSubagentNotice(raw)
      if (stripped.text.length === 0) continue
      blocks.push({ seq: entry.seq, turn: entry.turn, role: 'subagent', text: stripped.text, ...(stripped.agent === undefined ? {} : { agent: stripped.agent }) })
      continue
    }
    if (entry.role === 'user' && kind === 'agent-message') {
      const stripped = stripAgentEnvelope(raw)
      if (stripped.text.length === 0) continue
      blocks.push({ seq: entry.seq, turn: entry.turn, role: 'from-agent', text: stripped.text, ...(stripped.agent === undefined ? {} : { agent: stripped.agent }) })
      continue
    }
    blocks.push({ seq: entry.seq, turn: entry.turn, role: entry.role, text: raw })
  }
  return blocks
}

/**
 * The transcript handed to the summariser: prose in full, nothing else.
 *
 * No budget and no degradation passes. The measured size of a 226k token range
 * is ~17k tokens of prose, which is a single request; adding a budget here would
 * only reintroduce the clipping this replaced.
 */
export function buildProseTranscript(source: FoldSource, draft: FoldDraft): string {
  return proseBlocks(source, draft)
    .map((block) => `t${block.turn} ${block.role}: ${block.text}`)
    .join('\n\n')
}
