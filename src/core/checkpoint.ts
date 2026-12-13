/**
 * The structured side of a fold summary: parse, trim, merge.
 *
 * The summary is the only place where "how do I release this" survives a fold,
 * so it is treated as a data structure, not as prose:
 *
 * - it has six fixed sections: the narrative of the range first, then the five
 *   reference sections in order of what it costs to lose them;
 * - trimming drops sections (or whole entries) — never characters — so a cut
 *   can never produce half a command or an unclosed code fence;
 * - consolidation merges sections deterministically — an old summary is never
 *   re-summarised by a model, because re-telling a story drifts.
 */
import { estimateTokens, truncateToTokens } from './tokens.ts'

/** Section titles, in the order written to the checkpoint. */
export const SUMMARY_SECTIONS = [
  'What Happened',
  'Standing State',
  'Procedures & Commands',
  'Decisions & Constraints',
  'Open Work & Errors',
  'Files & Symbols',
] as const

/** One of the five section titles. */
export type SummarySection = (typeof SUMMARY_SECTIONS)[number]

/**
 * Trimming order: last to survive first to go. `Procedures & Commands` and
 * `Standing State` are the two sections that every real incident in this repo
 * went through, so they are the last to be cut.
 */
const TRIM_ORDER: readonly SummarySection[] = [
  'Files & Symbols',
  'What Happened',
  'Open Work & Errors',
  'Decisions & Constraints',
  'Standing State',
  'Procedures & Commands',
]

/**
 * Per-section entry caps, enforced on every merge. A long session accumulates
 * procedure lines forever otherwise, and the oldest command in a 200-turn
 * session is rarely the one still in use.
 */
const SECTION_CAPS: Readonly<Partial<Record<SummarySection, number>>> = {
  'What Happened': 12,
  'Standing State': 15,
  'Procedures & Commands': 20,
  'Decisions & Constraints': 20,
  'Open Work & Errors': 20,
  'Files & Symbols': 40,
}

/** Titles the previous six-section prompt used, mapped onto the current five. */
const LEGACY_TITLES: Readonly<Record<string, SummarySection>> = {
  'Constraints & Rejections': 'Decisions & Constraints',
  'Decisions': 'Decisions & Constraints',
  'Errors & Fixes': 'Open Work & Errors',
  'Open Work': 'Open Work & Errors',
  'Files & Symbols': 'Files & Symbols',
  'Standing State': 'Standing State',
  'Procedures & Commands': 'Procedures & Commands',
  'Open Work & Errors': 'Open Work & Errors',
  'Decisions & Constraints': 'Decisions & Constraints',
}

/**
 * Lines that belong to the deterministic tail `materializeFold` appends after
 * the summary. They are not part of any section: without this stop, every
 * consolidation would fold the previous checkpoint's footer into
 * `Files & Symbols` and pile up another dead copy each round.
 */
const FOOTER_RE =
  /^(?:standing state \(auto\):|full per-message index:|search:\s*ctx_recall|- earlier fold \(seq |\[summary trimmed|\[ctx-vm\] summary: unavailable)/

/** A heading written by the model: `#`, `##` or `###`. */
const HEADING_RE = /^#{1,3}\s+(.+?)\s*$/

/** Lines that carry no information on their own. */
const EMPTY_RE = /^(?:[-*]\s*)?(?:none|n\/a|无|没有|暂无)\.?$/i

/** Map a heading to a canonical section, or undefined when it is unknown. */
export function canonicalSection(title: string): SummarySection | undefined {
  return LEGACY_TITLES[title.trim()]
}

/** Parse a summary into sections; unknown headings and the footer are ignored. */
export function parseSummarySections(text: string): Map<SummarySection, string[]> {
  const sections = new Map<SummarySection, string[]>()
  let current: SummarySection | undefined
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\r$/, '')
    if (FOOTER_RE.test(line.trim())) break
    const heading = HEADING_RE.exec(line.trim())
    if (heading !== null) {
      current = canonicalSection(heading[1] ?? '')
      if (current !== undefined && !sections.has(current)) sections.set(current, [])
      continue
    }
    if (current === undefined) continue
    const trimmed = line.trimEnd()
    if (trimmed.trim().length === 0) continue
    sections.get(current)?.push(trimmed)
  }
  return sections
}

/**
 * Dedupe key for one entry.
 *
 * Procedures key on the backticked command fragments, not the whole line: the
 * prose around a command changes between retellings, the command does not. Not
 * reordering arguments on purpose — many CLIs give position a meaning.
 */
export function sectionLineKey(section: SummarySection, line: string): string {
  const flat = line
    .replace(/^\s*[-*]\s*/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
  if (section === 'Procedures & Commands') {
    const commands = [...flat.matchAll(/`([^`]+)`/g)].map((match) => match[1]?.trim() ?? '')
    if (commands.length > 0) return commands.join(' ')
    return flat
  }
  const bare = flat.replace(/`/g, '')
  if (section === 'Files & Symbols') return bare.replace(/\\/g, '/').replace(/^\.\//, '')
  if (section === 'Standing State') return (bare.split(/[:=]/)[0] ?? bare).trim()
  return bare.slice(0, 64)
}

/** Render sections back to markdown in the canonical order. */
export function renderSummarySections(sections: ReadonlyMap<SummarySection, readonly string[]>): string {
  const out: string[] = []
  for (const section of SUMMARY_SECTIONS) {
    const lines = sections.get(section)
    if (lines === undefined || lines.length === 0) continue
    out.push(`## ${section}`, ...lines)
  }
  return out.join('\n')
}

/**
 * Group lines into atomic entries: a fenced block or a continuation line stays
 * with its head, so trimming can never cut a command in half or leave a fence
 * unterminated.
 */
export function atomicBlocks(lines: readonly string[]): string[][] {
  const blocks: string[][] = []
  let inFence = false
  for (const line of lines) {
    const fence = line.trim().startsWith('```')
    // A fence always starts a new entry: swallowing it into the previous bullet
    // is how a trim ends up cutting a command block in half.
    const closing = fence && inFence
    const continues = closing ? true : fence ? false : inFence || /^\s+\S/.test(line)
    if (blocks.length === 0 || !continues) blocks.push([line])
    else blocks[blocks.length - 1]?.push(line)
    if (fence) inFence = !inFence
  }
  return blocks
}

/**
 * Trim a summary to a token budget.
 *
 * Whole sections go first, in {@link TRIM_ORDER}; the last two survivors are
 * trimmed entry-wise. A text with no parseable section is truncated by tokens —
 * never passed through, because a model that forgets the headings must not be
 * able to park kilobytes of raw text in the permanent prefix.
 */
export function capSummaryPriority(text: string, maxTokens: number): string {
  if (estimateTokens(text) <= maxTokens) return text
  const sections = parseSummarySections(text)
  if (sections.size === 0) {
    return `${truncateToTokens(text, maxTokens)}\n[summary had no sections and was truncated; the originals are paged with ctx_recall]`
  }
  const kept = new Map<SummarySection, string[]>()
  for (const section of SUMMARY_SECTIONS) {
    const lines = sections.get(section)
    if (lines !== undefined) kept.set(section, [...lines])
  }
  for (const section of TRIM_ORDER) {
    if (estimateTokens(renderSummarySections(kept)) <= maxTokens) break
    if (section === 'Procedures & Commands' || section === 'Standing State') continue
    kept.delete(section)
  }
  for (const section of ['Standing State', 'Procedures & Commands'] as const) {
    if (estimateTokens(renderSummarySections(kept)) <= maxTokens) break
    const lines = kept.get(section)
    if (lines === undefined) continue
    const keptLines: string[] = []
    for (const block of atomicBlocks(lines)) {
      const next = [...keptLines, ...block]
      const probe = new Map(kept)
      probe.set(section, next)
      if (estimateTokens(renderSummarySections(probe)) > maxTokens && keptLines.length > 0) break
      keptLines.push(...block)
    }
    kept.set(section, keptLines)
  }
  const body = renderSummarySections(kept)
  return body.length === 0
    ? truncateToTokens(text, maxTokens)
    : `${body}\n[summary trimmed to the fold budget; the originals are paged with ctx_recall]`
}

/**
 * Merge older checkpoint summaries into a fresh one, section by section.
 *
 * Deterministic on purpose: an LLM re-summarising an old summary is a game of
 * telephone, and after three consolidations the facts are gone. `older` is
 * newest-last on the wire and is walked newest-first here, so a newer checkpoint
 * always wins over an older one with the same key.
 */
export function mergeSummarySections(older: readonly string[], fresh: string, maxTokens: number): string {
  const merged = parseSummarySections(fresh)
  for (const section of SUMMARY_SECTIONS) {
    if (!merged.has(section)) merged.set(section, [])
    const lines = merged.get(section) ?? []
    merged.set(
      section,
      lines.filter((line) => !EMPTY_RE.test(line.trim())),
    )
  }
  for (const text of [...older].reverse()) {
    const sections = parseSummarySections(text)
    for (const section of SUMMARY_SECTIONS) {
      const incoming = sections.get(section)
      if (incoming === undefined) continue
      const target = merged.get(section) ?? []
      const seen = new Set(target.map((line) => sectionLineKey(section, line)))
      for (const line of incoming) {
        if (EMPTY_RE.test(line.trim())) continue
        const key = sectionLineKey(section, line)
        if (key.length === 0 || seen.has(key)) continue
        seen.add(key)
        target.push(line)
      }
      merged.set(section, target)
    }
  }
  for (const section of SUMMARY_SECTIONS) {
    const cap = SECTION_CAPS[section]
    const lines = merged.get(section)
    if (cap === undefined || lines === undefined || lines.length <= cap) continue
    merged.set(section, lines.slice(0, cap))
  }
  return capSummaryPriority(renderSummarySections(merged), maxTokens)
}
