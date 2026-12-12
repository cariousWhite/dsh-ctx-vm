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
  const lines = splitLines(input.text)
  const header = `[ctx-vm] archived ${input.tool}${input.argsLabel.length > 0 ? ` ${input.argsLabel}` : ''} — ${input.bytes} bytes / ${lines.length} lines, handle obj:${handle}`

  const errorHits: Array<{ line: number; text: string }> = []
  for (let index = 0; index < lines.length && errorHits.length < options.errorFrames; index++) {
    const candidate = lines[index] ?? ''
    if (ERROR_PATTERN.test(candidate)) errorHits.push({ line: index + 1, text: clip(candidate.trim(), options.maxLineChars) })
  }

  const shape = shapeLine(input.text)

  const head = lines.slice(0, options.headLines)
  const tail = lines.length > options.headLines + options.tailLines ? lines.slice(-options.tailLines) : []
  const tailStart = lines.length - tail.length + 1

  const sections: string[] = [header]
  if (shape !== undefined) sections.push(`shape: ${shape}`)
  if (errorHits.length > 0) {
    sections.push(`first matches for error-like lines (${errorHits.length}${errorHits.length >= options.errorFrames ? '+' : ''}):`)
    sections.push(...errorHits.map((hit) => `  L${hit.line} ${hit.text}`))
  }
  if (head.length > 0) {
    sections.push('head:')
    sections.push(...numbered(head, 1, options))
  }
  if (tail.length > 0) {
    sections.push('tail:')
    sections.push(...numbered(tail, tailStart, options))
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
