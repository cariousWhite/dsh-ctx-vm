/**
 * Mechanical checks for one fold briefing.
 *
 * A briefing is prose, and prose can only be judged against a contract. Every
 * check here answers a question that has a wrong answer — the card either carries
 * a prohibition or it does not, either echoes the per-turn context or it does
 * not — so "the summary looks fine" stops being a matter of taste.
 *
 * They are deliberately independent of the prompt: the prompt says what to write,
 * these say what a card must not lose, and the two are allowed to disagree only
 * for as long as it takes to fix one of them.
 */
import { estimateTokens } from './tokens.ts'

/** One verdict, with the evidence that produced it. */
export interface CheckResult {
  id: string
  ok: boolean
  /** What was looked for and what was found. */
  detail: string
}

/** Inputs a check needs beyond the card itself. */
export interface CheckInput {
  /** Section titles the prompt demanded, in order. */
  sections: readonly string[]
  /** Ceiling in tokens, from the prompt variant. */
  hardCapTokens: number
  /** The transcript the card was written from — canaries are mined from here. */
  transcript: string
  /**
   * Constants the model is handed every single turn. A card that repeats one is
   * paying standing tokens for something the reader already knows.
   */
  envEcho?: readonly string[]
  /** Minimum entries in What Happened, so a card cannot lose its main line. */
  minMainline?: number
  /**
   * The whole card when it is more than the model's text — the deterministic
   * appendix counts as coverage for the canary check (the fact survived, just
   * not from the model's pen), but never for the length or filler checks, which
   * judge what the model wrote.
   */
  card?: string
}

/** Filler that reads like a summary and carries no fact. */
const FILLER =
  /(?:若干|部分逻辑|相关文件|最佳实践|综上所述|本次对话围绕|根据用户要求|已修复若干|处理了边界|优化了部分|一些调整|多项改进|fixed several|updated related files|best practices|in summary|various improvements)/i

/** A hard anchor: something a reader can grep for. */
const ANCHOR = /`[^`\n]+`|[A-Za-z]:\\[\w.\-\\]+|[\w.-]+\.(?:ts|js|mjs|cjs|json|yml|yaml|md|sqlite)\b|\bE[A-Z0-9]{2,}\b|\b[0-9a-f]{7,40}\b|\b\d{2,}\b/

/** A fact that moves: it is only true for a while. */
const MOVING = /\b(?:HEAD|PID|port|端口)\b|\b\d+\s*(?:tests?|test|条测试)\b/i

/** A statement that the fact is anchored to a moment. */
const ASOF = /当时|as-of|at the time|t\d{2,}|seq\s*\d+|第\s*\d+\s*轮|then\b/i

/** Lines that legitimately mention an environment constant (it changed). */
const OVERRIDE = /override|changed|改为|改到|换成|不再是|superseded/i

/** Split a card into `title -> lines`. */
function bySections(text: string): Array<{ title: string; lines: string[] }> {
  const out: Array<{ title: string; lines: string[] }> = []
  for (const line of text.split('\n')) {
    const heading = /^#{1,3}\s+(.+?)\s*$/.exec(line)
    if (heading !== null) {
      out.push({ title: heading[1] ?? '', lines: [] })
      continue
    }
    const current = out.at(-1)
    if (current !== undefined && line.trim().length > 0) current.lines.push(line.trim())
  }
  return out
}

/** Entries of one section (bullets and bare lines both count). */
function entries(lines: readonly string[]): string[] {
  return lines.map((line) => line.replace(/^\s*[-*]\s*/, '')).filter((line) => line.length > 0)
}

/**
 * High-risk anchors mined from the transcript: the facts whose loss caused the
 * publication incident. Deliberately narrow — a canary that appears in every
 * paragraph proves nothing.
 */
export function canariesOf(transcript: string): string[] {
  const found = new Set<string>()
  const patterns = [
    /[\w/\\-]*\.github[/\\]workflows[/\\][\w.-]+\.ya?ml/g, // the release workflow
    /\bE[A-Z0-9]{2,}\b/g, // an error code such as EOTP
    /`(?:git|npm|pnpm|node|npx|tsc|dotnet|pwsh|powershell|curl|python)[^`\n]{0,80}`/g, // a command
    /\b(?:v\*|2FA|OIDC)\b/g, // a trigger and an auth mode
    /\b[a-z][a-z0-9-]{2,}-(?:high|review|link|image)\b/g, // a review channel name
  ]
  for (const pattern of patterns) {
    for (const match of transcript.matchAll(pattern)) {
      const value = match[0].replace(/^`|`$/g, '').trim()
      if (value.length > 0) found.add(value)
    }
  }
  return [...found].slice(0, 24)
}

/** Run every check against one card. */
export function checkSummary(text: string, input: CheckInput): CheckResult[] {
  const results: CheckResult[] = []
  const body = text.trim()
  const tokens = estimateTokens(body)

  results.push({
    id: 'cap',
    ok: tokens <= input.hardCapTokens,
    detail: `${tokens} tokens (ceiling ${input.hardCapTokens})`,
  })

  const parsed = bySections(body)
  const present = parsed.map((section) => section.title)
  const missing = input.sections.filter((title) => !present.includes(title))
  const unknown = present.filter((title) => !input.sections.includes(title))
  const ordered = present.filter((title) => input.sections.includes(title)).join('\u0000') ===
    input.sections.filter((title) => present.includes(title)).join('\u0000')
  results.push({
    id: 'sections',
    ok: missing.length === 0 && unknown.length === 0 && ordered,
    detail: [
      missing.length === 0 ? `all ${input.sections.length} present` : `missing: ${missing.join(', ')}`,
      unknown.length === 0 ? undefined : `unexpected: ${unknown.join(', ')}`,
      ordered ? undefined : `out of order: ${present.join(' -> ')}`,
    ]
      .filter((part) => part !== undefined)
      .join('; '),
  })

  const mainline = parsed.find((section) => section.title === (input.sections[0] ?? ''))
  const mainlineCount = mainline === undefined ? 0 : entries(mainline.lines).length
  results.push({
    id: 'mainline',
    ok: mainlineCount >= (input.minMainline ?? 2),
    detail: `${mainlineCount} entries in "${input.sections[0]}" (minimum ${input.minMainline ?? 2})`,
  })

  const filler = body.split('\n').filter((line) => FILLER.test(line))
  results.push({
    id: 'filler',
    ok: filler.length === 0,
    detail: filler.length === 0 ? 'no filler phrases' : `${filler.length} filler line(s): ${filler[0]?.slice(0, 60)}`,
  })

  const env = input.envEcho ?? []
  const echoed: string[] = []
  for (const line of body.split('\n')) {
    if (OVERRIDE.test(line)) continue
    for (const constant of env) {
      if (constant.length > 3 && line.includes(constant)) echoed.push(constant)
    }
  }
  results.push({
    id: 'env-echo',
    ok: echoed.length === 0,
    detail: echoed.length === 0 ? 'no per-turn constants repeated' : `repeated: ${[...new Set(echoed)].join(', ')}`,
  })

  const allEntries = parsed.flatMap((section) => entries(section.lines))
  const anchored = allEntries.filter((entry) => ANCHOR.test(entry)).length
  const ratio = allEntries.length === 0 ? 0 : anchored / allEntries.length
  results.push({
    id: 'anchors',
    ok: allEntries.length > 0 && ratio >= 0.7,
    detail: `${anchored}/${allEntries.length} entries carry a path, symbol, command, code or number (need 70%)`,
  })

  const unanchored = allEntries.filter((entry) => MOVING.test(entry) && !ASOF.test(entry))
  results.push({
    id: 'as-of',
    ok: unanchored.length === 0,
    detail: unanchored.length === 0 ? 'every volatile fact is dated' : `undated: ${unanchored[0]?.slice(0, 70)}`,
  })

  // `Open Work` is the one section that must stay true tomorrow. An error that
  // was fixed in the range belongs in What Happened; left here it inflates the
  // card and blurs what is actually still broken.
  const openWork = parsed.find((section) => section.title === (input.sections.at(-1) ?? ''))
  const fixedInOpen = openWork === undefined
    ? []
    : entries(openWork.lines).filter((entry) => /(?:已修复|修复了|fixed|resolved|已解决|通过了)/i.test(entry))
  results.push({
    id: 'fixed-in-open',
    ok: fixedInOpen.length === 0,
    detail: fixedInOpen.length === 0 ? 'Open Work holds only open items' : `already fixed: ${fixedInOpen[0]?.slice(0, 70)}`,
  })

  const canaries = canariesOf(input.transcript)
  const whole = input.card ?? body
  const lost = canaries.filter((canary) => !whole.includes(canary))
  results.push({
    id: 'canaries',
    ok: lost.length === 0,
    detail:
      canaries.length === 0
        ? 'no high-risk anchors in the transcript'
        : lost.length === 0
          ? `all ${canaries.length} anchors survived`
          : `${lost.length}/${canaries.length} lost: ${lost.slice(0, 5).join(', ')}`,
  })

  return results
}

/** One-line verdict, for a report header. */
export function verdict(results: readonly CheckResult[]): string {
  const failed = results.filter((result) => !result.ok)
  return failed.length === 0 ? 'PASS' : `FAIL (${failed.map((result) => result.id).join(', ')})`
}
