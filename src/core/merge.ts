/**
 * T1 → T2 generation merging.
 *
 * A T2 block may only merge T1 blocks that are *adjacent in the surface*: a
 * replacement rewrites a contiguous range, so merging two blocks with unrelated
 * nodes between them would silently drop that middle context.
 *
 * Merging is only worth anything if the result is genuinely smaller. Concatenating
 * the sources (plus headings) produces a T2 that is *larger* than its parts and
 * therefore a guaranteed cache-negative fold, so a merge is refused unless the
 * caller supplies a compressor that actually shrinks the body.
 *
 * Not wired to any trigger yet: the surface replacement that would make the T2
 * visible has to go through the same economy gate, and today's only compressor
 * (side-chain summarization) is still opt-in.
 */
import type { CtxStore } from './store.ts'
import type { SessionProjection } from './project.ts'
import type { ZoneBlock } from './zones.ts'
import { estimateTokens } from './tokens.ts'

/** One merge candidate. */
export interface MergePlan {
  sourceIds: string[]
  text: string
  startSeq: number
  endSeq: number
  tokens: number
  /** Tokens of the blocks being replaced. */
  sourceTokens: number
}

/** Live ledger blocks as the projection sees them, in surface order. */
export function ledgerBlocks(store: CtxStore): ZoneBlock[] {
  return store.listBlocks(1).map((block) => ({
    id: block.id,
    tier: block.tier,
    text: block.text,
    tokens: block.tokens,
    startSeq: block.startSeq,
    endSeq: block.endSeq,
  }))
}

/** Surface index of one ledger block, or -1 when it is not on the surface. */
export function surfaceIndexOf(projection: SessionProjection, block: ZoneBlock): number {
  const nodes = projection.snapshot.nodes
  const byId = nodes.findIndex((node) => node.blockId === block.id)
  if (byId >= 0) return byId
  // Fallback for older checkpoints written before `source.blockId` existed.
  return nodes.findIndex((node) => node.zone === 1 && node.coveredRange?.startSeq === block.startSeq)
}

/** Deterministic merge body from an explicit compressor. */
export interface MergeOptions {
  minBlocks: number
  maxTokens: number
  /**
   * Produce a smaller body from the source bodies. Required: without a real
   * compressor a merge can only grow, and a growing fold costs cache.
   */
  compress?: (bodies: readonly string[]) => string
}

/**
 * Plan merging one run of adjacent T1 blocks.
 *
 * @returns the plan, or undefined when no run qualifies or the compressor does
 *          not actually shrink the body.
 */
export function planMerge(store: CtxStore, projection: SessionProjection, options: MergeOptions): MergePlan | undefined {
  if (options.compress === undefined) return undefined
  const blocks = ledgerBlocks(store)
  if (blocks.length < Math.max(2, options.minBlocks)) return undefined

  // Group blocks into runs of consecutive surface indices.
  const positioned = blocks
    .map((block) => ({ block, index: surfaceIndexOf(projection, block) }))
    .filter((entry) => entry.index >= 0)
    .sort((left, right) => left.index - right.index)

  let run: Array<{ block: ZoneBlock; index: number }> = []
  const runs: Array<Array<{ block: ZoneBlock; index: number }>> = []
  for (const entry of positioned) {
    const previous = run[run.length - 1]
    if (previous !== undefined && entry.index !== previous.index + 1) {
      runs.push(run)
      run = []
    }
    run.push(entry)
  }
  if (run.length > 0) runs.push(run)

  for (const candidate of runs) {
    if (candidate.length < Math.max(2, options.minBlocks)) continue
    const selected: ZoneBlock[] = []
    let sourceTokens = 0
    for (const entry of candidate) {
      selected.push(entry.block)
      sourceTokens += entry.block.tokens
      if (selected.length >= 2 && sourceTokens >= options.maxTokens) break
    }
    if (selected.length < Math.max(2, options.minBlocks)) continue

    const text = options.compress(selected.map((block) => block.text))
    const tokens = estimateTokens(text)
    if (tokens >= sourceTokens) continue

    return {
      sourceIds: selected.map((block) => block.id),
      text,
      startSeq: selected[0]?.startSeq ?? 0,
      endSeq: selected[selected.length - 1]?.endSeq ?? 0,
      tokens,
      sourceTokens,
    }
  }
  return undefined
}

/**
 * Commit a merge into the archive: freeze the T2 with full lineage, retire the T1s.
 * @returns the T2 block id, or undefined when the store rejected the write.
 */
export function commitMerge(store: CtxStore, plan: MergePlan): string | undefined {
  try {
    const block = store.putBlock({
      tier: 2,
      text: plan.text,
      covered: { startSeq: plan.startSeq, endSeq: plan.endSeq },
      members: plan.sourceIds.map((id) => ({ kind: 'block' as const, value: id })),
    })
    store.markMerged(plan.sourceIds, block.id)
    return block.id
  } catch {
    return undefined
  }
}
