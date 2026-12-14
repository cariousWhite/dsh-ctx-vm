/**
 * The card's deterministic half: what was actually run.
 *
 * The summary reads prose only, so it never sees the command that built the
 * project or the one that published it. Asking the model to reproduce those from
 * prose is how a briefing ends up saying "use CI to publish" while the reader
 * invents `npm publish` — the exact failure `docs/06-SUMMARY-INPUT.md` records.
 *
 * So the commands are not summarised at all: they are counted, normalised and
 * printed by this module, straight from the event log. 287 calls in a real range
 * collapse to 38 signatures repeated twice or more; each one is exact, costs
 * nothing to produce, and cannot be paraphrased away.
 *
 * One-off calls are not printed: a single `curl` to a documentation page is
 * noise, and 150 of them would cost more than the briefing. They collapse into
 * one pointer line, and the original bytes stay reachable by block handle.
 */
import type { FoldDraft, FoldSource } from './fold.ts'

/** One normalised command signature and where it appeared. */
export interface ToolSignature {
  /** What the call was, e.g. `$ node --test test/` or `patch src/core/fold.ts`. */
  key: string
  count: number
  /** First and last turn that ran it. */
  turns: readonly [number, number]
  /** Seqs, for a reader that wants the original. */
  seqs: readonly number[]
}

/** One tool result that carried a failure. */
export interface ToolError {
  seq: number
  turn: number
  /** The failure marker that made this interesting: an error code, an exit code. */
  marker: string
  /** One flattened line, enough to recognise it. */
  text: string
}

/** Strip the harness noise that precedes a real shell command. */
function shellCommand(raw: string): string {
  const withoutCd = raw.replace(/^\s*cd\s+[^;\n]*;\s*/i, '')
  const lines = withoutCd.split('\n')
  // A heredoc script is mostly JavaScript. Prefer the first line that starts with
  // a real command; only fall back to the first line when the script never runs
  // one (a pure analysis snippet), and even then drop obvious JavaScript.
  const binary = /^(?:node|npm|pnpm|npx|tsc|git|dotnet|pwsh|powershell|curl|python3?|rg|grep|cat|ls|dir|find|jq|deno|bun)\b/
  const cleaned = lines.map((line) => line.trim()).filter((line) => line.length > 0)
  const command = cleaned.find((line) => binary.test(line))
  // JavaScript inside a heredoc: control flow, declarations, arrow functions,
  // trailing `);`. A line that looks like any of these is not a command.
  // A line that is a bare function call — `console.log(...)`, `walk(root)` — is
  // JavaScript, not a command, whether or not it ends with a semicolon.
  const javascript =
    /=>|\brequire\(|\);\s*$|^[})\]]|^(?:for|if|while|switch|try|catch|return|function|class|export|async|await|else|import|const|let|var)\b|^[\w$.]+\s*\(|[({]\s*$/
  const fallback = cleaned.find((line) => !/^\/\/|^@'/.test(line) && !javascript.test(line))
  // Nothing command-like: this heredoc was a script, and inventing a signature
  // for it would put noise in every anchor line. Better to omit the call.
  if (command === undefined && fallback === undefined) return ''
  return (command ?? fallback ?? '').replace(/\s+/g, ' ').trim()
}

/** Last few path segments: enough to recognise a file, cheap to print. */
function shortPath(path: string): string {
  const parts = path.split(/[\\/]/).filter((part) => part.length > 0)
  return parts.length <= 3 ? parts.join('/') : `…/${parts.slice(-3).join('/')}`
}

/** Reduce one tool call to a signature a reader can recognise. */
export function signatureOf(name: string, args: Record<string, unknown>): string | undefined {
  const str = (value: unknown): string => (typeof value === 'string' ? value : '')
  if (name === 'pwsh' || name === 'bash' || name === 'shell') {
    const command = shellCommand(str(args['command']))
    return command.length === 0 ? undefined : `$ ${command.slice(0, 100)}`
  }
  if (name === 'apply_patch') {
    const match = /\*\*\* (?:Update|Add|Delete) File: (.+)/.exec(str(args['input']) + str(args['patch']))
    const path = match?.[1]?.trim()
    return path === undefined ? 'patch' : `patch ${path}`
  }
  if (name === 'read') return `read ${shortPath(str(args['path'] ?? args['file_path']))}`.trim()
  if (name === 'grep') return `grep /${str(args['pattern']).slice(0, 60)}/`
  if (name === 'ctx_recall') {
    const target = str(args['query'] ?? args['id'] ?? args['status'])
    return target.length === 0 ? 'ctx_recall' : `ctx_recall "${target.slice(0, 50)}"`
  }
  if (name.startsWith('ctx_') || name === 'list_agents' || name === 'plugin_manager' || name === 'cordis_inspect') {
    const first = Object.entries(args).find(([, value]) => typeof value === 'string')
    return first === undefined ? name : `${name} ${String(first[1]).slice(0, 40)}`
  }
  // Every tool must yield a signature: an unsigned call is a call the card
  // silently forgets. Fall back to the tool's own name plus its first string
  // argument, which is the closest thing to a target it has.
  const first = Object.entries(args).find(([, value]) => typeof value === 'string' && value.trim().length > 0)
  if (first === undefined) return name
  const text = String(first[1]).replace(/\s+/g, ' ').trim()
  return `${name} ${text.length > 60 ? `${text.slice(0, 57)}…` : text}`
}

/** Every tool call in the range, grouped by signature. */
export function toolSignatures(source: FoldSource, draft: FoldDraft): ToolSignature[] {
  const grouped = new Map<string, { count: number; turns: number[]; seqs: number[] }>()
  // `shadowedSeqs` holds surface nodes, and a tool call is never one of those:
  // scanning it finds nothing in a real session.
  for (let seq = draft.startSeq; seq <= draft.endSeq; seq++) {
    const event = source.eventAt(seq)
    if (event === undefined || event.type !== 'tool/call') continue
    const data = event.data as { name?: unknown; arguments?: unknown }
    const name = typeof data.name === 'string' ? data.name : '?'
    let args: Record<string, unknown> = {}
    try {
      const parsed: unknown = typeof data.arguments === 'string' ? JSON.parse(data.arguments) : data.arguments
      if (typeof parsed === 'object' && parsed !== null) args = parsed as Record<string, unknown>
    } catch {
      args = {}
    }
    const key = signatureOf(name, args)
    if (key === undefined || key.trim().length === 0) continue
    const turn = Number((event.data as { turn?: unknown }).turn ?? 0)
    const bucket = grouped.get(key) ?? { count: 0, turns: [], seqs: [] }
    bucket.count += 1
    bucket.turns.push(turn)
    bucket.seqs.push(seq)
    grouped.set(key, bucket)
  }
  return [...grouped]
    .map(([key, value]) => ({
      key,
      count: value.count,
      turns: [Math.min(...value.turns), Math.max(...value.turns)] as const,
      seqs: value.seqs,
    }))
    .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key))
}

/** Tool results whose text carries a failure marker. */
export function toolErrors(source: FoldSource, draft: FoldDraft, limit = 8): ToolError[] {
  const marker = /\b(E[A-Z0-9]{2,}|exit code:?\s*\d+|ERR_[A-Z_]+|Cannot find|not found|denied)\b/
  const found: ToolError[] = []
  for (const seq of draft.shadowedSeqs) {
    const event = source.eventAt(seq)
    if (event === undefined || event.type !== 'tool/result') continue
    const data = event.data as { message?: { content?: unknown }; content?: unknown }
    const content = data.message?.content ?? data.content
    if (!Array.isArray(content)) continue
    const text = content
      .map((block) => (typeof block === 'object' && block !== null && typeof (block as { text?: unknown }).text === 'string' ? (block as { text: string }).text : ''))
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim()
    if (text.length === 0) continue
    const hit = marker.exec(text)
    if (hit === null) continue
    found.push({ seq, turn: Number((event.data as { turn?: unknown }).turn ?? 0), marker: hit[0], text: text.slice(0, 110) })
    if (found.length >= limit) break
  }
  return found
}

/** Inputs to {@link renderToolAppendix}. */
export interface AppendixInput {
  signatures: readonly ToolSignature[]
  errors: readonly ToolError[]
  /** Minimum repeats for a signature to earn a line. */
  minCount?: number
  /** Maximum signature lines. */
  maxLines?: number
  /** Block handle for the full range, so a pointer can be followed. */
  blockId?: string
}

/**
 * Render the appendix.
 *
 * Hot signatures only, each with its repeat count and the turns it spanned: the
 * count says whether it is routine, the range says where to look. Everything
 * else collapses into a pointer, because a card is read every turn and a list of
 * 150 one-off calls is a cost with no reader.
 */
export function renderToolAppendix(input: AppendixInput): string {
  const minCount = input.minCount ?? 2
  const maxLines = input.maxLines ?? 40
  const hot = input.signatures.filter((signature) => signature.count >= minCount).slice(0, maxLines)
  const once = input.signatures.filter((signature) => signature.count < minCount)
  const lines: string[] = []
  if (hot.length > 0) {
    lines.push('## Commands (auto)', '')
    for (const signature of hot) {
      const span = signature.turns[0] === signature.turns[1] ? `t${signature.turns[0]}` : `t${signature.turns[0]}-t${signature.turns[1]}`
      lines.push(`- ${signature.key} (${signature.count}×, ${span})`)
    }
  }
  if (input.errors.length > 0) {
    lines.push('', '## Errors seen (auto)', '')
    for (const error of input.errors) lines.push(`- t${error.turn} [${error.marker}] ${error.text}`)
  }
  if (once.length > 0) {
    const where = input.blockId === undefined ? 'the archive' : `ctx_recall({ id: "${input.blockId}" })`
    const callCount = once.reduce((total, signature) => total + signature.count, 0)
    lines.push('', `- ${callCount} one-off tool calls (${once.length} distinct) → ${where}`)
  }
  return lines.join('\n')
}
