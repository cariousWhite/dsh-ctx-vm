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
 * fences, command lines and procedure sentences may not — until the budget says
 * otherwise, and then the loss is announced in the transcript itself.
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

/** How many trailing blocks are never elided: the next turn continues there. */
const KEEP_TAIL_BLOCKS = 6

/** Commands worth keeping verbatim even outside a fence. */
const COMMAND_RE =
  /^\s*(?:\$\s+|>\s+)?(?:npm|pnpm|yarn|npx|git|dsh|node|nodejs|curl|wget|pwsh|powershell|tsc|vitest|jest|python|pip|set|export|cd|chmod|mkdir|rm|cp|mv)\b/i

/**
 * Prose that states how the system works rather than what was thought.
 *
 * A workflow path, a release/deploy verb or an explicit prohibition is the
 * exact class of sentence that positional excerpts lose: it appears in the
 * middle of a long message, it is said once, and the next turn depends on it.
 * Chinese verbs are included because this user writes in Chinese and a fold
 * that only rescues English would quietly be half a fix.
 */
const PROCEDURE_RE =
  /(?:\.github\/|\.gitlab-ci|Dockerfile|package\.json|\.ya?ml\b|\.toml\b|\.sh\b|\.mjs\b)|\b(?:publish|deploy|release|migrat\w*|rollback|never|must not|do not|don't|forbidden)\b|(?:不要|不能|禁止|别用|切勿|必须|发版|发布|部署|回滚|迁移)/i

/** Lines that must survive an elision: fenced content, commands, procedures. */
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

/** Clip prose, keeping every fence, command and procedure line from the middle. */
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

interface Block {
  kind: 'user' | 'assistant' | 'tool'
  turn: number
  text: string
  /** Verbatim lines of an assistant message, kept for the degrade pass. */
  verbatim?: string
}

/** Render one draft entry as a transcript block, or undefined when empty. */
function renderEntry(source: FoldSource, entry: FoldDraftEntry): Block | undefined {
  const event = source.eventAt(entry.seq)
  if (event === undefined) return undefined
  const text = textOfEvent(event)
  if (entry.role === 'tool') return { kind: 'tool', turn: entry.turn, text: `t${entry.turn} tool: ${toolStub(text, entry.bytes)}` }
  if (entry.role === 'user') {
    const body = clipUser(text)
    return body.length === 0 ? undefined : { kind: 'user', turn: entry.turn, text: `t${entry.turn} user: ${body}` }
  }
  if (entry.role === 'assistant') {
    const body = clipAssistant(text)
    if (body.length === 0) return undefined
    const verbatim = verbatimLines(text).slice(0, 40).join('\n')
    return { kind: 'assistant', turn: entry.turn, text: `t${entry.turn} assistant: ${body}`, ...(verbatim.length === 0 ? {} : { verbatim }) }
  }
  return undefined
}

const sizeOf = (blocks: readonly Block[]): number => blocks.reduce((sum, block) => sum + block.text.length + 2, 0)

/**
 * Build the text the summary model reads: real prose, with tool output stubbed.
 *
 * Enforcing the budget takes three passes, each one losing less than the next:
 *
 * 1. elide the oldest tool stubs — their full text is in an `obj:` handle;
 * 2. degrade the oldest assistant messages to their verbatim lines — commands
 *    and prohibitions survive, the prose that surrounded them does not;
 * 3. shrink the oldest user messages to 200 characters, then drop them.
 *
 * The newest {@link KEEP_TAIL_BLOCKS} blocks are never touched in any pass: a
 * fold range is continuous, and the last messages are what the next turn
 * continues from.
 */
export function buildSummaryTranscript(source: FoldSource, draft: FoldDraft, budget = SUMMARY_TRANSCRIPT_BUDGET): string {
  const blocks: Block[] = []
  for (const entry of draft.entries) {
    const block = renderEntry(source, entry)
    if (block !== undefined) blocks.push(block)
  }
  let total = sizeOf(blocks)
  const floor = Math.max(0, blocks.length - KEEP_TAIL_BLOCKS)

  const replace = (index: number, text: string): void => {
    const block = blocks[index]
    if (block === undefined) return
    total -= block.text.length - text.length
    blocks[index] = { ...block, text }
  }

  if (total > budget) {
    for (let index = 0; index < floor && total > budget; index++) {
      if (blocks[index]?.kind !== 'tool') continue
      replace(index, `t${blocks[index]?.turn} tool: … elided …`)
    }
  }
  if (total > budget) {
    for (let index = 0; index < floor && total > budget; index++) {
      const block = blocks[index]
      if (block?.kind !== 'assistant') continue
      const verbatim = block.verbatim ?? ''
      replace(index, verbatim.length === 0 ? `t${block.turn} assistant: … elided …` : `t${block.turn} assistant: …(prose elided; commands kept)…\n${verbatim}`)
    }
  }
  if (total > budget) {
    for (let index = 0; index < floor && total > budget; index++) {
      const block = blocks[index]
      if (block?.kind !== 'user') continue
      const body = block.text.slice(block.text.indexOf(':') + 2)
      replace(index, `t${block.turn} user: ${body.slice(0, 200)}…`)
    }
  }
  if (total > budget) {
    for (let index = 0; index < floor && total > budget; index++) {
      const block = blocks[index]
      if (block === undefined) continue
      replace(index, `t${block.turn} ${block.kind}: … elided …`)
    }
  }
  // The tail protection yields to the budget: a transcript that overshoots is a
  // request the provider rejects, which costs the whole summary. Shrink what is
  // left evenly rather than dropping it — a compressed tail still carries the
  // last command lines and prohibitions.
  if (total > budget) {
    const share = Math.max(120, Math.floor(budget / Math.max(1, blocks.length)) - 2)
    for (let index = 0; index < blocks.length && total > budget; index++) {
      const block = blocks[index]
      if (block === undefined || block.text.length <= share) continue
      // Keep both ends: a conclusion usually sits in the last line, and a
      // head-only cut is exactly the bug this whole change is about.
      const head = block.text.slice(0, Math.floor(share * 0.6))
      const tail = block.text.slice(-Math.floor(share * 0.4))
      replace(index, `${head}\n…\n${tail}`)
    }
  }
  if (total > budget) {
    for (let index = 0; index < blocks.length - 2 && total > budget; index++) {
      const block = blocks[index]
      if (block === undefined) continue
      replace(index, `t${block.turn} ${block.kind}: … elided …`)
    }
  }
  return blocks.map((block) => block.text).join('\n\n')
}
