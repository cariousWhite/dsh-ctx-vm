/**
 * The structured side of a fold summary: parse, trim, merge.
 *
 * The summary is the only place where "how do I release this" survives a fold,
 * so it is treated as a data structure, not as prose:
 *
 * - it has five fixed sections, ordered by what it costs to lose them;
 * - trimming drops sections (or their oldest lines), never characters, so a
 *   cut can never produce half a command;
 * - consolidation merges sections deterministically — an old summary is never
 *   re-summarised by a model, because re-telling a story drifts.
 */
import { estimateTokens } from './tokens.ts'

/** Section titles, in the order written to the checkpoint. */
export const SUMMARY_SECTIONS = [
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
 * went through, so they are the last to be cut and are cut only by truncating
 * lines, never by dropping the section.
 */
const TRIM_ORDER: readonly SummarySection[] = [
  'Files & Symbols',
  'Open Work & Errors',
  'Decisions & Constraints',
  'Standing State',
  'Procedures & Commands',
]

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

/** Map a heading to a canonical section, or undefined when it is unknown. */
export function canonicalSection(title: string): SummarySection | undefined {
  return LEGACY_TITLES[title.trim()]
}

/** Parse a summary into sections; unknown headings are ignored. */
export function parseSummarySections(text: string): Map<SummarySection, string[]> {
  const sections = new Map<SummarySection, string[]>()
  let current: SummarySection | undefined
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\r$/, '')
    const heading = /^##\s+(.+?)\s*$/.exec(line)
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

/** Dedupe key for one line inside a section. */
export function sectionLineKey(section: SummarySection, line: string): string {
  const flat = line
    .replace(/`/g, '')
    .replace(/^\s*[-*]\s*/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
  if (section === 'Files & Symbols') return flat.replace(/\\/g, '/').replace(/^\.\//, '')
  if (section === 'Standing State') return (flat.split(/[:=]/)[0] ?? flat).trim()
  if (section === 'Procedures & Commands') return flat
  return flat.slice(0, 64)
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
 * Trim a summary to a token budget by dropping whole sections, oldest section
 * first in {@link TRIM_ORDER}. The two survivors are truncated line-wise as a
 * last resort, and the cut is always announced.
 */
export function capSummaryPriority(text: string, maxTokens: number): string {
  if (estimateTokens(text) <= maxTokens) return text
  const sections = parseSummarySections(text)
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
    for (const line of lines) {
      const next = [...keptLines, line]
      const probe = new Map(kept)
      probe.set(section, next)
      if (estimateTokens(renderSummarySections(probe)) > maxTokens && keptLines.length > 0) break
      keptLines.push(line)
    }
    kept.set(section, keptLines)
  }
  const body = renderSummarySections(kept)
  return body.length === 0 ? text : `${body}\n[summary trimmed to the fold budget; the originals are paged with ctx_recall]`
}

/**
 * Merge older checkpoint summaries into a fresh one, section by section.
 *
 * Deterministic on purpose: an LLM re-summarising an old summary is a game of
 * telephone, and after three consolidations the facts are gone. Keys come from
 * the section's own shape — command text for procedures, paths for files, the
 * entity name for standing state, normalised text elsewhere. The fresh summary
 * wins when both carry the same key.
 */
export function mergeSummarySections(older: readonly string[], fresh: string, maxTokens: number): string {
  const merged = parseSummarySections(fresh)
  for (const section of SUMMARY_SECTIONS) {
    if (!merged.has(section)) merged.set(section, [])
  }
  for (const text of older) {
    const sections = parseSummarySections(text)
    for (const section of SUMMARY_SECTIONS) {
      const incoming = sections.get(section)
      if (incoming === undefined) continue
      const target = merged.get(section) ?? []
      const seen = new Set(target.map((line) => sectionLineKey(section, line)))
      for (const line of incoming) {
        const key = sectionLineKey(section, line)
        if (key.length === 0 || seen.has(key)) continue
        seen.add(key)
        target.push(line)
      }
      merged.set(section, target)
    }
  }
  return capSummaryPriority(renderSummarySections(merged), maxTokens)
}
