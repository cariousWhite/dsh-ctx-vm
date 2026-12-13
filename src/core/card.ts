/**
 * Object Card rendering.
 *
 * The card replaces a bulky tool result inline. It must carry enough signal
 * that the model can often finish without calling `ctx_recall` — and it must
 * be byte-identical for identical inputs, because it lands in the cached
 * prefix and any drift costs a full re-read upstream.
 */
import { shortHandle } from './hash.ts'

/** Inputs needed to render one card. */
export interface CardInput {
  tool: string
  /** One-line argument summary, already sanitized by the caller. */
  argsLabel: string
  text: string
  bytes: number
  lines: number
  hash: string
  /**
   * The tool call itself succeeded (host `isError === false`). A command can
   * print "Access is denied" on stderr and still exit 0; without this the card
   * presents a successful run as a failure.
   */
  ok?: boolean
}

/** Rendering knobs. */
export interface CardOptions {
  headLines: number
  tailLines: number
  errorFrames: number
  /** Maximum characters quoted per line. */
  maxLineChars: number
}

/** Defaults used by tests and by the plugin when config omits a field. */
export const DEFAULT_CARD_OPTIONS: CardOptions = {
  headLines: 8,
  tailLines: 6,
  errorFrames: 3,
  maxLineChars: 160,
}

/**
 * Error-ish line detector. Deliberately substring-based: `TypeError` and
 * `ERR_MODULE_NOT_FOUND` carry no word boundary before the keyword, and a
 * missed error frame is much worse than a false positive.
 */
const ERROR_PATTERN = /(error|exception|fatal|traceback|panic|denied|failed|cannot|not found|✖|✗|abort)/i

/**
 * Tools whose text is prose the model asked for, not program output.
 *
 * A `read` of a README matches the error pattern on sentences like "cannot be
 * used for" and buries the real content under two meaningless "error" lines, and
 * its lines already carry their own `N: ` numbering, so prefixing a second number
 * yields `4 | 1: # Title`. Prose gets neither treatment.
 */
function isProse(tool: string): boolean {
  return tool === 'read'
}

/** Drop the `<path>`/`<type>`/`<content>` wrapper so head lines are real content. */
function stripReadEnvelope(lines: string[]): string[] {
  const start = lines.findIndex((line) => /^<content>\s*$/.test(line))
  if (start < 0) return lines
  let end = lines.length
  for (let index = lines.length - 1; index > start; index--) {
    if (/^<\/content>\s*$/.test(lines[index] ?? '')) {
      end = index
      break
    }
  }
  return lines.slice(start + 1, end)
}

function clip(line: string, limit: number): string {
  const trimmed = line.replace(/\r$/, '')
  return trimmed.length <= limit ? trimmed : `${trimmed.slice(0, limit - 1)}…`
}

function splitLines(text: string): string[] {
  if (text.length === 0) return []
  const lines = text.split('\n')
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  return lines
}

function numbered(lines: string[], startLine: number, options: CardOptions): string[] {
  const width = String(startLine + lines.length - 1).length
  return lines.map((line, index) => `  ${String(startLine + index).padStart(width, ' ')} | ${clip(line, options.maxLineChars)}`)
}

/** A heading or top-level key, addressable as a line range inside the archive. */
export interface OutlineEntry {
  level: number
  title: string
  from: number
  to: number
}

/** An outline is only worth its bytes once the card actually hides something. */
const OUTLINE_MIN_LINES = 60
const OUTLINE_MIN_OMITTED = 20
const OUTLINE_MAX = 6
const OUTLINE_TITLE_CHARS = 48

/** Tools whose output is a listing, never program diagnostics. */
const LISTING_TOOLS = new Set(['glob', 'list', 'ls', 'find'])

/**
 * Markdown headings, fence-aware: `# comment` inside a ``` block is code, and
 * three headings harvested from a bash snippet make an outline that lies.
 */
function markdownOutline(lines: string[]): OutlineEntry[] {
  const out: OutlineEntry[] = []
  let fenced = false
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index] ?? ''
    if (/^\s*(?:```|~~~)/.test(line)) {
      fenced = !fenced
      continue
    }
    if (fenced) continue
    const match = /^(#{1,3})\s+(.+?)\s*$/.exec(line)
    if (match !== null) out.push({ level: (match[1] ?? '#').length, title: match[2] ?? '', from: index + 1, to: lines.length })
  }
  if (out.length < 2) return []
  for (let index = 0; index < out.length; index++) {
    const entry = out[index]!
    const next = out.slice(index + 1).find((candidate) => candidate.level <= entry.level)
    if (next !== undefined) entry.to = next.from - 1
  }
  // A level-1 title on line 1 that spans the whole file names the document, not
  // a section: it would spend one of six slots saying "this is the file".
  const body = out.filter((entry) => !(entry.level === 1 && entry.from <= 2 && entry.to === lines.length))
  return body.length >= 2 ? body : out
}

/**
 * Top-level keys of pretty-printed JSON. One-line JSON has everything on line 1,
 * where a range would be noise; `shape:` already describes that case.
 */
function jsonOutline(text: string): OutlineEntry[] {
  if (!text.includes('\n')) return []
  const lines = splitLines(text)
  const out: OutlineEntry[] = []
  for (let index = 0; index < lines.length; index++) {
    const match = /^ {2}"([^"]{1,60})"\s*:/.exec(lines[index] ?? '')
    if (match === null) continue
    const previous = out[out.length - 1]
    if (previous !== undefined) previous.to = index
    out.push({ level: 1, title: match[1] ?? '', from: index + 1, to: lines.length })
  }
  return out
}

/**
 * The last `[exit code: N]` in the output. This number—not `isError`—decides
 * whether the lines above are a failure: the host reports a non-zero exit as a
 * completed call, so `isError` stays false while the command actually failed.
 */
function exitCodeOf(text: string): number | undefined {
  let found: number | undefined
  for (const match of text.matchAll(/\[exit code: (-?\d+)\]/g)) found = Number(match[1])
  return found
}

/**
 * Output that describes itself: JSON, diffs, markup and file listings. Error
 * words inside these are data, not diagnostics.
 */
function looksStructured(text: string, shape: string | undefined, tool: string): boolean {
  if (shape !== undefined) return true
  if (LISTING_TOOLS.has(tool)) return true
  const head = splitLines(text).slice(0, 20)
  if (head.some((line) => /^diff --git /.test(line))) return true
  if (head.some((line) => /^--- /.test(line)) && head.some((line) => /^\+\+\+ /.test(line)) && head.some((line) => /^@@ /.test(line))) return true
  const first = head[0] ?? ''
  return /^\s*<[A-Za-z][\w:.-]*(\s|>)/.test(first)
}

/** Summarize a JSON body with a bounded, deterministic shape walk. */
export function describeJsonShape(value: unknown, depth = 2): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) {
    const inner = value.length > 0 && depth > 0 ? describeJsonShape(value[0], depth - 1) : 'unknown'
    return `array[${value.length}] of ${inner}`
  }
  if (typeof value !== 'object') return typeof value
  const entries = Object.entries(value as Record<string, unknown>)
  if (entries.length === 0) return 'object{}'
  if (depth <= 0) return 'object{…}'
  const keys = entries.slice(0, 8).map(([key, item]) => `${key}: ${describeJsonShape(item, depth - 1)}`)
  const suffix = entries.length > 8 ? `, …+${entries.length - 8}` : ''
  return `object{ ${keys.join(', ')}${suffix} }`
}

function shapeLine(text: string): string | undefined {
  const trimmed = text.trimStart()
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return undefined
  try {
    if (trimmed.length > 2_000_000) return undefined
    return describeJsonShape(JSON.parse(trimmed))
  } catch {
    return undefined
  }
}

/**
 * Render one deterministic object card.
 * @param input - archived tool output and its identity.
 * @param options - quoting limits.
 * @returns the markdown-ish block handed to the model instead of the raw text.
 */
export function renderObjectCard(input: CardInput, options: CardOptions = DEFAULT_CARD_OPTIONS): string {
  const handle = shortHandle(input.hash, 16)
  const raw = splitLines(input.text)
  const prose = isProse(input.tool)
  const lines = prose ? stripReadEnvelope(raw) : raw
  // Count what the card actually shows: for prose the envelope is not content,
  // and a header that disagrees with head + omitted + tail reads as a bug.
  const header = `[ctx-vm] archived ${input.tool}${input.argsLabel.length > 0 ? ` ${input.argsLabel}` : ''} — ${input.bytes} bytes / ${lines.length} lines, handle obj:${handle}`

  const shape = prose ? undefined : shapeLine(input.text)
  const structured = prose ? false : looksStructured(input.text, shape, input.tool)

  const errorHits: Array<{ line: number; text: string }> = []
  // Prose is not program output: "cannot" and "not found" appear in ordinary
  // English, and two meaningless hits cost more attention than they save.
  // Structured output is data: `dsh-error/` is a package name, not a failure.
  const scanErrors = !prose && !structured
  for (let index = 0; scanErrors && index < lines.length && errorHits.length < options.errorFrames; index++) {
    const candidate = lines[index] ?? ''
    if (ERROR_PATTERN.test(candidate)) errorHits.push({ line: index + 1, text: clip(candidate.trim(), options.maxLineChars) })
  }

  // The outline is orthogonal to `structured`: a long README benefits from one
  // even though its prose must never be scanned for error words. A stray
  // `  "key":` line inside a document must not win over its real headings.
  const jsonBody = /^[[{]/.test(input.text.trimStart()) ? jsonOutline(input.text) : []
  // `read` hands back lines that already carry their own `N: ` numbering, so a
  // heading arrives as `42: ## Section`. Scanning that text as-is finds nothing.
  const outlineSource = prose ? lines.map((line) => line.replace(/^\s*\d+:\s?/, '')) : lines
  const allEntries = jsonBody.length >= 2 ? jsonBody : markdownOutline(outlineSource)
  const outline = allEntries.slice(0, OUTLINE_MAX)
  const hiddenHeadings = allEntries.length - outline.length

  const head = lines.slice(0, options.headLines)
  const tail = lines.length > options.headLines + options.tailLines ? lines.slice(-options.tailLines) : []
  const tailStart = lines.length - tail.length + 1
  const shown = head.length + tail.length
  const omitted = lines.length - shown
  const showOutline = outline.length >= 2 && lines.length >= OUTLINE_MIN_LINES && omitted >= OUTLINE_MIN_OMITTED
  // `read` lines carry their own `N: ` numbering; prefixing another number turns
  // `1: # Title` into `4 | 1: # Title` and invites a wrong file:line citation.
  const render = (slice: string[], start: number): string[] =>
    prose ? slice.map((line) => clip(line, options.maxLineChars)) : numbered(slice, start, options)

  const sections: string[] = [header]
  if (shape !== undefined) sections.push(`shape: ${shape}`)
  if (showOutline) {
    sections.push('outline:')
    sections.push(...outline.map((entry) => `  ${'#'.repeat(entry.level)} ${clip(entry.title, OUTLINE_TITLE_CHARS)} ${entry.from}-${entry.to}`))
    // Six lines are a sample, not the document's structure: say so, or the model
    // concludes the file ends where the outline does.
    if (hiddenHeadings > 0) {
      sections.push(`  … ${hiddenHeadings} more headings, first at line ${allEntries[OUTLINE_MAX]?.from ?? '?'} …`)
    }
  }
  if (errorHits.length > 0) {
    // Say that this is a keyword match, and whether the command succeeded: a
    // successful run that printed "Access is denied" to stderr is not a failure.
    // The exit code is the only trustworthy signal; `isError` stays false for a
    // command that ran and failed. A successful run prints no marker at all, so
    // the zero branch only fires on hosts that do emit one; the fallback must
    // therefore read as "nothing indicates failure", not as a suspicion.
    const exit = exitCodeOf(input.text)
    const truth =
      exit === undefined
        ? input.ok === false
          ? ', tool reported an error'
          : ', no exit code reported'
        : exit === 0
          ? ', command exited 0 — likely noise'
          : `, command exited ${exit} — check these lines`
    sections.push(`first matches for error-like lines (${errorHits.length}${errorHits.length >= options.errorFrames ? '+' : ''}${truth}):`)
    sections.push(...errorHits.map((hit) => `  L${hit.line} ${hit.text}`))
  }
  if (head.length > 0) {
    sections.push('head:')
    sections.push(...render(head, 1))
  }
  if (tail.length > 0) {
    // Say what is missing. A card that silently drops the middle invites the
    // model to believe it has read the whole output.
    const percent = Math.round((shown / lines.length) * 100)
    sections.push(`  … ${omitted} lines omitted (showing ${shown}/${lines.length}, ${percent}%) …`)
    sections.push('tail:')
    sections.push(...render(tail, tailStart))
  }
  sections.push(`retrieve: ctx_recall({ id: "obj:${handle}" }) returns the exact original bytes; the full text is also searchable by keyword.`)
  return sections.join('\n')
}

/** One-line argument summary used in the card header. */
export function summarizeArgs(args: unknown, limit = 120): string {
  if (args === null || args === undefined) return ''
  if (typeof args === 'string') return clip(args, limit)
  if (typeof args !== 'object') return clip(String(args), limit)
  const entries = Object.entries(args as Record<string, unknown>)
  if (entries.length === 0) return ''
  const parts = entries.map(([key, value]) => {
    const rendered = typeof value === 'string' ? value : JSON.stringify(value)
    return `${key}=${rendered ?? 'null'}`
  })
  return clip(parts.join(' '), limit)
}
