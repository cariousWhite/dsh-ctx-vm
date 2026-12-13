/**
 * Transcript builder for the fold summary.
 *
 * Why this file exists: the sidecar used to be fed `renderFoldAggregate` — a
 * directory that had already been cut to "first 80 characters of a user
 * message, last 120 of an assistant one". Procedural knowledge lives in the
 * *middle* of long messages ("a `v*` tag publishes via
 * `.github/workflows/publish.yml`; never run `npm publish` locally, the account
 * has 2FA"), so no model could have recovered it. A summary is only as good as
 * the text it is allowed to read, and the deterministic directory is not that
 * text.
 *
 * The rule here is structural, not positional: prose may be elided, code
 * fences, command lines and explicit prohibitions may not.
 */
import type { FoldDraft, FoldDraftEntry, FoldSource } from './fold.ts'
import { textOfEvent } from './project.ts'

/** Total characters handed to the sidecar. */
export const SUMMARY_TRANSCRIPT_BUDGET = 32_000

/** A user message is short by nature; this is generous, not a clip. */
const USER_HEAD = 500
const USER_TAIL = 200

/** Assistant prose: keep the opening argument and the conclusion. */
const ASSISTANT_HEAD = 600
const ASSISTANT_TAIL = 400

/** Verbatim lines rescued from the elided middle (fenced code + commands). */
const ASSISTANT_KEPT_MAX = 1_500

/** One line per tool result; errors get more room because they carry codes. */
const TOOL_LINE_MAX = 160
const TOOL_ERROR_MAX = 300

/** Commands worth keeping verbatim even outside a fence. */
const COMMAND_RE =
  /^\s*(?:\$\s+|>\s+)?(?:npm|pnpm|yarn|npx|git|dsh|node|nodejs|curl|wget|pwsh|powershell|tsc|vitest|jest|python|pip|set|export|cd|chmod|mkdir|rm|cp|mv)\b/i

/**
 * Prose that states how the system works rather than what was thought.
 *
 * A workflow path, a release/deploy verb or an explicit prohibition is the
 * exact class of sentence that positional excerpts lose: it appears in the
 * middle of a long message, it is said once, and the next turn depends on it.
 * Kept narrow on purpose — sweeping every verb in would keep everything.
 */
const PROCEDURE_RE =
  /(?:\.github\/|\.gitlab-ci|Dockerfile|package\.json|\.ya?ml\b|\.toml\b|\.sh\b|\.mjs\b)|\b(?:publish|deploy|release|migrat\w*|rollback|never|must not|do not|don't|forbidden)\b/i

/** Lines that must survive an elision: fenced content and bare commands. */
export function verbatimLines(text: string): string[] {
  const out: string[] = []
  let inFence = false
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (trimmed.startsWith('```')) {
      inFence = !inFence
      continue
    }
    if (inFence) {
      if (trimmed.length > 0) out.push(line.trimEnd())
      continue
    }
    if ((COMMAND_RE.test(line) || PROCEDURE_RE.test(line)) && trimmed.length > 0) out.push(line.trimEnd())
  }
  return out
}

/** Clip prose, keeping every fence and command from the middle. */
export function clipAssistant(text: string, limit = 2_000): string {
  const body = text.replace(/\r\n/g, '\n').trim()
  if (body.length <= limit) return body
  const kept: string[] = []
  let keptChars = 0
  for (const line of verbatimLines(body)) {
    const cost = line.length + 1
    if (keptChars + cost > ASSISTANT_KEPT_MAX) break
    if (!kept.includes(line)) {
      kept.push(line)
      keptChars += cost
    }
  }
  const head = body.slice(0, ASSISTANT_HEAD).trimEnd()
  const tail = body.slice(-ASSISTANT_TAIL).trimStart()
  const elided = Math.max(0, body.length - head.length - tail.length)
  const rescue = kept.length > 0 ? `\n…(elided ${elided} chars; every code fence and command line kept)…\n${kept.join('\n')}` : `\n…(elided ${elided} chars)…`
  return `${head}${rescue}\n${tail}`
}

/** Clip a user message around its middle, keeping both ends. */
export function clipUser(text: string, limit = 800): string {
  const body = text.replace(/\r\n/g, '\n').trim()
  if (body.length <= limit) return body
  const head = body.slice(0, USER_HEAD).trimEnd()
  const tail = body.slice(-USER_TAIL).trimStart()
  return `${head}\n…(elided ${body.length - head.length - tail.length} chars)…\n${tail}`
}

/** One line for a tool result, keeping the error text when there is one. */
export function toolStub(text: string, bytes: number): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  const isError = /(?:error|not found|denied|refused|E\d{3}|exit code|traceback|exception)/i.test(flat)
  const limit = isError ? TOOL_ERROR_MAX : TOOL_LINE_MAX
  if (flat.length === 0) return `(empty, ${bytes} B)`
  return `${flat.length > limit ? `${flat.slice(0, limit)}…` : flat} (${bytes} B)`
}

/** Render one draft entry as a transcript block, or undefined when empty. */
function renderEntry(source: FoldSource, entry: FoldDraftEntry): { text: string; droppable: boolean } | undefined {
  const event = source.eventAt(entry.seq)
  if (event === undefined) return undefined
  const text = textOfEvent(event)
  const prefix = `t${entry.turn} ${entry.role}`
  if (entry.role === 'tool') return { text: `${prefix}: ${toolStub(text, entry.bytes)}`, droppable: true }
  if (entry.role === 'user') {
    const body = clipUser(text)
    return body.length === 0 ? undefined : { text: `${prefix}: ${body}`, droppable: false }
  }
  if (entry.role === 'assistant') {
    const body = clipAssistant(text)
    return body.length === 0 ? undefined : { text: `${prefix}: ${body}`, droppable: true }
  }
  return undefined
}

/**
 * Build the text the summary model reads: real prose, with tool output stubbed.
 *
 * The budget is enforced by eliding the *oldest* droppable blocks first, never
 * the newest ones: a fold range is continuous, and the last messages are the
 * ones the next turn is most likely to continue from.
 */
export function buildSummaryTranscript(source: FoldSource, draft: FoldDraft, budget = SUMMARY_TRANSCRIPT_BUDGET): string {
  const blocks: Array<{ text: string; droppable: boolean }> = []
  for (const entry of draft.entries) {
    const block = renderEntry(source, entry)
    if (block !== undefined) blocks.push(block)
  }
  let total = blocks.reduce((sum, block) => sum + block.text.length + 2, 0)
  if (total > budget) {
    const floor = Math.max(0, blocks.length - 6)
    for (let index = 0; index < floor && total > budget; index++) {
      const block = blocks[index]
      if (block === undefined || !block.droppable) continue
      const marker = `… ${block.text.length} chars elided …`
      total -= block.text.length - marker.length
      blocks[index] = { text: marker, droppable: false }
    }
  }
  return blocks.map((block) => block.text).join('\n\n')
}
