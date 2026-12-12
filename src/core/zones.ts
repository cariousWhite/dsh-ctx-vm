/**
 * The 4-zone projection skeleton.
 *
 * M1 computes and fingerprints the zones without writing anything back into the
 * session log. That keeps the risky part (surface replacement) out of the first
 * milestone while still giving the byte-stability tests something real to
 * assert on.
 */
import { sha256Hex, stableStringify } from './hash.ts'
import { estimateTokens } from './tokens.ts'

/** A frozen ledger entry as it appears in Zone 1. */
export interface ZoneBlock {
  id: string
  tier: 1 | 2
  text: string
  tokens: number
  /**
   * First source sequence this block covers. Zone 1 is ordered by *log
   * position*, never by content hash or wall clock: a hash order would let a
   * newly folded block slot in before existing ones and invalidate the whole
   * cached prefix.
   */
  startSeq: number
  /** Last source sequence this block covers (used for adjacency in merges). */
  endSeq: number
}

/** Everything needed to render a snapshot, free of DSH types. */
export interface ZoneInput {
  /** Rendered system prompt text (Zone 0 base). */
  systemText: string
  /** Static protocol note appended to Zone 0. */
  protocolNote: string
  /** Live (unmerged) blocks, newest generation first is NOT assumed. */
  blocks: readonly ZoneBlock[]
  /** First sequence still inside the protected tail, or `undefined` when the tail is empty. */
  tailStartSeq?: number
  /** Current log head. */
  headSeq: number
  /** Events between the ledger and the tail. */
  zone2Events: number
  /** Estimated tokens in Zone 2. */
  zone2Tokens: number
  /** Events in the protected tail. */
  zone3Events: number
  /** Estimated tokens in the protected tail. */
  zone3Tokens: number
}

/** One rendered zone. */
export interface RenderedZone {
  text: string
  hash: string
  bytes: number
  tokens: number
}

/** The four zones plus the totals used by `/ctx-vm` and the fold gate. */
export interface ZoneSnapshot {
  zone0: RenderedZone
  zone1: RenderedZone
  zone2: { events: number; tokens: number }
  zone3: { events: number; tokens: number; startSeq?: number }
  /** Everything the model would see, estimated. */
  totalTokens: number
  /** Serialized prefix `zone0 + zone1`; the thing that must never drift. */
  prefixHash: string
}

/** Stable header line of the cold ledger; never localised, never dated. */
export const LEDGER_HEADER = '## ctx-vm cold ledger (frozen; originals archived and reversible)'

function sortedBlocks(blocks: readonly ZoneBlock[]): ZoneBlock[] {
  return [...blocks].sort((left, right) => {
    if (left.startSeq !== right.startSeq) return left.startSeq - right.startSeq
    if (left.tier !== right.tier) return left.tier - right.tier
    return left.id < right.id ? -1 : left.id > right.id ? 1 : 0
  })
}

/**
 * Canonical Zone 0: the assembled system prompt followed by the static
 * protocol note. No timestamps, no counters, no session ids.
 */
export function renderZone0(systemText: string, protocolNote: string): string {
  const parts = [systemText.trimEnd()]
  if (protocolNote.trim().length > 0) parts.push(protocolNote.trim())
  return parts.filter((part) => part.length > 0).join('\n\n')
}

/**
 * Canonical Zone 1: an append-only list of frozen blocks. Rendered text is a
 * pure function of block ids and bodies, so re-rendering after later folds
 * reproduces the earlier bytes exactly (that is the append-only invariant).
 */
export function renderZone1(blocks: readonly ZoneBlock[]): string {
  const ordered = sortedBlocks(blocks)
  if (ordered.length === 0) return ''
  const sections = ordered.map((block) => `${LEDGER_HEADER}\n[${block.id}] tier${block.tier}\n${block.text.trimEnd()}`)
  return sections.join('\n\n')
}

function rendered(text: string): RenderedZone {
  return { text, hash: sha256Hex(text), bytes: Buffer.byteLength(text, 'utf8'), tokens: estimateTokens(text) }
}

/** Build one deterministic snapshot. */
export function buildZoneSnapshot(input: ZoneInput): ZoneSnapshot {
  const zone0 = rendered(renderZone0(input.systemText, input.protocolNote))
  const zone1 = rendered(renderZone1(input.blocks))
  const prefixHash = sha256Hex(stableStringify({ zone0: zone0.hash, zone1: zone1.hash }))
  const totalTokens = zone0.tokens + zone1.tokens + input.zone2Tokens + input.zone3Tokens
  return {
    zone0,
    zone1,
    zone2: { events: input.zone2Events, tokens: input.zone2Tokens },
    zone3: { events: input.zone3Events, tokens: input.zone3Tokens, ...(input.tailStartSeq === undefined ? {} : { startSeq: input.tailStartSeq }) },
    totalTokens,
    prefixHash,
  }
}

/**
 * Split a flat sequence list into "already consumed" and "protected tail" at a
 * turn boundary. The last `tailTurns` turns are always protected.
 */
export function tailStart(turnStarts: readonly number[], tailTurns: number): number | undefined {
  if (turnStarts.length === 0) return undefined
  const index = Math.max(0, turnStarts.length - Math.max(1, tailTurns))
  return turnStarts[index]
}
