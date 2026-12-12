/**
 * The projection/fold contract.
 *
 * M1 has no surface writer, but it must already speak the same language as M2:
 * a fold is described by *which nodes disappear*, *what stays cached*, and
 * *what has to be re-read once*. Keeping this a pure function means the dry-run
 * numbers and the eventual real fold can never drift apart.
 */
import { sha256Hex, stableStringify } from './hash.ts'

/** Zone id: 0 = frozen base, 1 = cold ledger, 2 = hot work area, 3 = protected tail. */
export type ZoneId = 0 | 1 | 2 | 3

/** One model-visible surface node. */
export interface ProjectedNode {
  /** Position in the current surface. */
  index: number
  /** Authoritative session sequence. */
  seq: number
  zone: ZoneId
  /**
   * `assistant(toolCalls)` and every matching `tool/result` share one group.
   * A fold may never split a group: the provider rejects an orphaned tool call.
   */
  atomicGroupId: number
  estTokens: number
  /** SHA-256 of the node's canonical bytes. */
  canonicalHash: string
  /** Cumulative `[0..index]` prefix hash, including Zone 0 and the tool schema. */
  prefixHash: string
  /** Set for a folded ledger node. */
  blockId?: string
  /** Source range a folded block covers. */
  coveredRange?: { startSeq: number; endSeq: number }
}

/** Everything about the current view a fold decision needs. */
export interface ProjectionSnapshot {
  sessionId: string
  surfaceGeneration: number
  /** Full `system[0]` text plus the canonical `requestHeader.tools`. */
  zone0HeaderHash: string
  nodes: readonly ProjectedNode[]
  /** O(1) membership test for "still visible above". */
  liveSeqSet: ReadonlySet<number>
  lastContextWindow?: number
  /** Folding across an unfinished tool call would produce an invalid request. */
  hasOpenToolCall: boolean
}

/** Provider pricing, normalised against the fresh-input price. */
export interface ReplacePricing {
  /** `r_c / r_u`. */
  cacheReadRatio: number
  /** `r_w / r_u`. */
  cacheWriteRatio: number
}

/** The range a caller wants to replace. */
export interface ReplaceRange {
  startIndex: number
  endIndex: number
  /** Tokens the replacement itself will occupy. */
  replacementTokens: number
  /**
   * Side-chain summarization cost, already converted to fresh-input
   * token-equivalents (output tokens are 3-5x input, so multiply them upstream
   * rather than here, where only one price scale exists).
   */
  sidechainCostTokens: number
}

/** A validated (or rejected) fold. */
export interface FoldEvaluation {
  valid: boolean
  rejectReason?: string
  startSeq: number
  endSeq: number
  /** Dense coverage for `surfaceOp.sourceEventSeqs`. */
  shadowedSeqs: readonly number[]
  /** Tokens before the fold point that keep their cache. */
  preservedPrefixTokens: number
  /** Tokens at or after the fold point that must be re-read once. */
  bustedSuffixTokens: number
  /** Net tokens removed from the resident context per turn. */
  savedTokensPerTurn: number
  /** Turns needed before the fold pays for itself. */
  breakEvenTurns: number
  /** Net benefit at the caller's residual-turn horizon. */
  netBenefit: number
}

/** Compute the cumulative prefix hash chain for a node list. */
export function chainPrefixHashes(nodes: ReadonlyArray<Omit<ProjectedNode, 'index' | 'prefixHash'>>, seed: string): ProjectedNode[] {
  let previous = sha256Hex(seed)
  return nodes.map((node, index) => {
    const prefixHash = sha256Hex(stableStringify({ previous, canonical: node.canonicalHash }))
    previous = prefixHash
    return { ...node, index, prefixHash }
  })
}

/** Assemble a snapshot from nodes and the Zone 0 header hash. */
export function buildSnapshot(input: {
  sessionId: string
  surfaceGeneration: number
  zone0HeaderHash: string
  nodes: ReadonlyArray<Omit<ProjectedNode, 'index' | 'prefixHash'>>
  lastContextWindow?: number
  hasOpenToolCall?: boolean
}): ProjectionSnapshot {
  // The seed is the Zone 0 header ONLY. `surfaceGeneration` must stay out of it:
  // every replacement bumps that counter, so folding it in would make the whole
  // prefix hash drift and destroy the very stability the chain exists to prove.
  const nodes = chainPrefixHashes(input.nodes, input.zone0HeaderHash)
  return {
    sessionId: input.sessionId,
    surfaceGeneration: input.surfaceGeneration,
    zone0HeaderHash: input.zone0HeaderHash,
    nodes,
    liveSeqSet: new Set(nodes.map((node) => node.seq)),
    ...(input.lastContextWindow === undefined ? {} : { lastContextWindow: input.lastContextWindow }),
    hasOpenToolCall: input.hasOpenToolCall ?? false,
  }
}

function reject(reason: string, nodes: readonly ProjectedNode[], range: ReplaceRange): FoldEvaluation {
  const start = nodes[range.startIndex]
  const end = nodes[range.endIndex]
  return {
    valid: false,
    rejectReason: reason,
    startSeq: start?.seq ?? -1,
    endSeq: end?.seq ?? -1,
    shadowedSeqs: [],
    preservedPrefixTokens: 0,
    bustedSuffixTokens: 0,
    savedTokensPerTurn: 0,
    breakEvenTurns: Number.POSITIVE_INFINITY,
    netBenefit: 0,
  }
}

/**
 * Evaluate one replacement against the snapshot.
 * @param snapshot - the current projection.
 * @param range - nodes to replace.
 * @param pricing - normalised prices.
 * @param residualTurns - horizon used for the net benefit; defaults to 12.
 */
export function evaluateReplace(
  snapshot: ProjectionSnapshot,
  range: ReplaceRange,
  pricing: ReplacePricing,
  residualTurns = 12,
): FoldEvaluation {
  const { nodes } = snapshot
  // An unfinished tool call elsewhere on the surface must not veto a range that
  // does not touch it: one aborted turn in the protected tail would otherwise
  // disable folding for the whole session. What matters is the atomic-group
  // check below — a range may never split a call from its results.
  if (range.startIndex < 0 || range.endIndex >= nodes.length || range.startIndex > range.endIndex) {
    return reject('range is outside the surface', nodes, range)
  }

  const selected = nodes.slice(range.startIndex, range.endIndex + 1)
  if (selected.some((node) => node.zone === 0)) return reject('zone 0 is immutable', nodes, range)
  if (selected.some((node) => node.zone === 3)) return reject('zone 3 is the protected tail', nodes, range)

  const groups = new Set(selected.map((node) => node.atomicGroupId))
  for (const node of nodes) {
    if (groups.has(node.atomicGroupId) && (node.index < range.startIndex || node.index > range.endIndex)) {
      return reject(`atomic group ${node.atomicGroupId} would be split`, nodes, range)
    }
  }

  let preserved = 0
  for (const node of nodes) if (node.index < range.startIndex) preserved += node.estTokens
  let atOrAfter = 0
  for (const node of nodes) if (node.index >= range.startIndex) atOrAfter += node.estTokens
  let shadowed = 0
  for (const node of selected) shadowed += node.estTokens

  const savedTokensPerTurn = shadowed - range.replacementTokens
  // After the fold the request still carries the *tail plus the replacement*;
  // the shadowed原文 is gone from the request entirely, so charging it as a
  // re-read would overstate the penalty by the whole saved amount.
  const newSuffixTokens = atOrAfter - shadowed + range.replacementTokens
  const rewriteCost = newSuffixTokens * Math.max(0, pricing.cacheWriteRatio - pricing.cacheReadRatio)
  const totalCost = rewriteCost + range.sidechainCostTokens
  const earningPerTurn = savedTokensPerTurn * pricing.cacheReadRatio
  const breakEvenTurns = earningPerTurn <= 0 ? Number.POSITIVE_INFINITY : Math.ceil(totalCost / earningPerTurn)
  const netBenefit = residualTurns * earningPerTurn - totalCost

  return {
    valid: savedTokensPerTurn > 0,
    ...(savedTokensPerTurn > 0 ? {} : { rejectReason: 'the replacement is not smaller than the range' }),
    startSeq: selected[0]?.seq ?? -1,
    endSeq: selected[selected.length - 1]?.seq ?? -1,
    shadowedSeqs: selected.map((node) => node.seq),
    preservedPrefixTokens: preserved,
    bustedSuffixTokens: newSuffixTokens,
    savedTokensPerTurn,
    breakEvenTurns,
    netBenefit,
  }
}
