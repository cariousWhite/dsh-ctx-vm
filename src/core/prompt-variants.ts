/**
 * Candidate instructions for the fold briefing, and what each one promises.
 *
 * A briefing is the most expensive prose this plugin pays for and the only text
 * every later turn reads, so its prompt is a thing to measure, not to argue
 * about. Each variant carries its own section list and budget so the checks can
 * hold the model to the promise the prompt actually made, instead of to whatever
 * the last edit happened to say.
 */
import { foldSummaryInstruction } from './sidecar.ts'

/** One prompt candidate, with the contract it asks the model to honour. */
export interface PromptVariant {
  id: string
  /** Shown in the test report, not sent to the model. */
  title: string
  /** Section titles, in the order the prompt demands them. */
  sections: readonly string[]
  /** Target range printed by the prompt. */
  aimTokens: readonly [number, number]
  /** Ceiling the checks enforce, in tokens. */
  hardCapTokens: number
  instruction(): string
}

/** v1 — the shipped prompt: six sections, narrative first, reference after. */
const v1: PromptVariant = {
  id: 'v1',
  title: 'shipped six sections (What Happened + five reference)',
  sections: ['What Happened', 'Standing State', 'Procedures & Commands', 'Decisions & Constraints', 'Open Work & Errors', 'Files & Symbols'],
  aimTokens: [500, 800],
  hardCapTokens: 1_000,
  instruction: foldSummaryInstruction,
}

/**
 * v2 — the design agreed with the review channel: five sections, no file list,
 * `Open Work` narrowed to what is still broken, and the two waste modes named as
 * rules. Rationale: a separate path list has near-zero entropy and forces every
 * path to be written twice; fixed errors inflate the card and blur what is
 * actually still broken.
 */
const v2: PromptVariant = {
  id: 'v2',
  title: 'five sections, no file list, no fixed errors',
  sections: ['What Happened', 'Standing State', 'Procedures & Commands', 'Decisions & Constraints', 'Open Work'],
  aimTokens: [450, 700],
  hardCapTokens: 800,
  instruction: () =>
    [
      'You are compressing a transcript that is about to leave the context window.',
      'Write a dense briefing so the continuing assistant never loses the plot, the active agreements, or the operational rules — and so a human opening the card can verify what happened in five seconds.',
      'Use exactly these five sections, in this order, with these exact titles:',
      '## What Happened',
      '3-6 telegraphic bullets covering the main arc: what the user asked -> what was changed or decided -> how it ended. Name the artifacts (files, commits, commands, numbers). Anchor volatile facts with "then". No play-by-play.',
      '## Standing State',
      'Facts and collaboration rules that stay true across turns: named subagents or review channels and their roles, retirements and prohibitions on duplicates; account/auth overrides (2FA, OIDC); background jobs; active config overrides.',
      '- NEVER repeat static constants that every turn already carries (working directory, timezone, default permission mode, model name, GUI port, checkout path) unless one changed inside this range.',
      '## Procedures & Commands',
      'Executable build/test/release/deploy commands copied verbatim with their trigger (a tag, a workflow file, a script). Record explicit prohibitions here with their reason — a forbidden command matters as much as an allowed one.',
      '## Decisions & Constraints',
      'Design choices and user-set rules that are STILL active, plus rejected alternatives and why. Exact paths, symbols, constants and config keys inline. Drop superseded intermediate discussion.',
      '## Open Work',
      'ONLY unfinished tasks and UNRESOLVED errors, with exact error code or text. Do NOT list errors that were already fixed in this range; if a fixed error established a permanent rule, that rule belongs in Procedures or Decisions.',
      'Rules:',
      '- Copy identifiers verbatim: paths, commands, flags, versions, error codes, agent and channel names. Never paraphrase them.',
      '- Never invent. Omit a section only when it has nothing to report; write "none" rather than filler.',
      '- Never write vague filler ("fixed several tests", "updated related files", "best practices", "in summary") or debugging play-by-play.',
      '- Volatile facts (HEAD, test counts, ports, PIDs) must carry the moment they were true.',
      '- Target 450-700 tokens; hard ceiling 800. No preamble, no closing remarks.',
      '',
      'Transcript:',
    ].join('\n'),
}

/** Every variant the test tool can run. The first is the default. */
export const PROMPT_VARIANTS: readonly PromptVariant[] = [v2, v1]

/** Resolve a variant id, or fall back to the default. */
export function resolveVariant(id: string | undefined): PromptVariant {
  if (id === undefined) return PROMPT_VARIANTS[0] as PromptVariant
  const found = PROMPT_VARIANTS.find((variant) => variant.id === id)
  if (found === undefined) throw new Error(`unknown prompt variant "${id}"; known: ${PROMPT_VARIANTS.map((v) => v.id).join(', ')}`)
  return found
}
