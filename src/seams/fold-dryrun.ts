/**
 * Fold planning, dry-run only in M1.
 *
 * On `agent/status === 'idle'` (no driver running, the only safe window) the
 * planner measures the consumed region and the protected suffix, asks the CADOC
 * gate whether folding would pay for itself, and records the verdict. It never
 * writes to the session log and never appends a surface replacement.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { CtxVmConfig } from '../config.ts'
import { evaluateGate, type GateVerdict } from '../core/gate.ts'
import type { StoreRegistry } from '../core/store.ts'
import { rotCeiling } from '../core/usage.ts'
import { buildZoneSnapshot, tailStart, type ZoneBlock } from '../core/zones.ts'
import type { Logger } from '../log.ts'
import type { TrackerRegistry } from '../state.ts'

/** One dry-run decision. */
export interface FoldPlan {
  sessionId: string
  savedTokens: number
  suffixTokens: number
  totalTokens: number
  contextWindow?: number
  ceiling: number
  verdict: GateVerdict
  prefixHash: string
}

/** Collaborators for the planner. */
export interface FoldDeps {
  config: CtxVmConfig
  registry: StoreRegistry
  trackers: TrackerRegistry
  log: Logger
}

/**
 * Compute the plan without side effects, so tests can assert on it directly.
 * @param deps - plugin collaborators.
 * @param sessionId - session to plan for.
 * @returns the plan, or undefined when there is nothing measurable yet.
 */
export function planFold(deps: FoldDeps, sessionId: string): FoldPlan | undefined {
  const tracker = deps.trackers.peek(sessionId)
  if (tracker === undefined) return undefined
  // Folding across an unfinished tool call would produce an invalid request.
  if (tracker.hasOpenToolCall) return undefined
  const store = deps.registry.peek(sessionId)
  const blocks: ZoneBlock[] = (store?.listBlocks() ?? []).map((block) => ({
    id: block.id,
    tier: block.tier,
    text: block.text,
    tokens: block.tokens,
    startSeq: block.startSeq,
    endSeq: block.endSeq,
  }))
  const boundary = tailStart(tracker.turnStarts, deps.config.zone.tailTurns)
  const tailStartSeq = boundary ?? tracker.headSeq
  const { before, after } = tracker.splitAt(tailStartSeq)
  const snapshot = buildZoneSnapshot({
    // `systemText` is the already-assembled prompt, which contains our protocol
    // note; appending the note again would double-count it.
    systemText: tracker.systemText,
    protocolNote: '',
    blocks,
    ...(boundary === undefined ? {} : { tailStartSeq: boundary }),
    headSeq: tracker.headSeq,
    zone2Events: Math.max(0, tracker.events.filter((sample) => sample.seq < tailStartSeq).length),
    zone2Tokens: before,
    zone3Events: Math.max(0, tracker.events.filter((sample) => sample.seq >= tailStartSeq).length),
    zone3Tokens: after,
  })
  const totalTokens = snapshot.totalTokens
  const ceiling = rotCeiling(tracker.usage.contextWindow, deps.config.cadoc.contextWindowRatio, deps.config.cadoc.absoluteRotCap)
  const savedTokens = Math.floor(before * 0.85)
  const suffixTokens = after
  const verdict = evaluateGate({
    residualTurns: deps.config.cadoc.residualTurns,
    savedTokens,
    suffixTokens,
    cachePriceRatio: deps.config.cadoc.cachePriceRatio,
    cacheWriteRatio: deps.config.cadoc.cacheWriteRatio,
    foldCostTokens: deps.config.cadoc.foldCostTokens,
    totalTokens,
    rotCeiling: ceiling,
    minBatchTokens: deps.config.cadoc.minBatchTokens,
  })
  return {
    sessionId,
    savedTokens,
    suffixTokens,
    totalTokens,
    ...(tracker.usage.contextWindow === undefined ? {} : { contextWindow: tracker.usage.contextWindow }),
    ceiling,
    verdict,
    prefixHash: snapshot.prefixHash,
  }
}

/** Mount the idle-time planner. */
export function installFoldDryRun(ctx: Context, deps: FoldDeps): () => void {
  return ctx.on('agent/status', ({ agent, status }): void => {
    if (status !== 'idle') return
    if (!deps.config.cadoc.enabled) return
    // When real folding is on, the fold runner already evaluates this idle edge;
    // running the dry-run planner too would double the projection work.
    if (deps.config.fold.apply) return
    try {
      const sessionId = String(agent.session.id)
      const plan = planFold(deps, sessionId)
      if (plan === undefined) return
      const store = deps.registry.get(sessionId)
      store.bumpStat('dryrun_evaluations')
      if (plan.verdict.fire) {
        store.bumpStat('dryrun_would_fire')
        store.bumpStat('dryrun_saved_tokens_est', plan.savedTokens)
      }
      deps.log.debug(
        `dry-run fold ${sessionId}: ${plan.verdict.fire ? 'WOULD FOLD' : 'hold'} (${plan.verdict.reason}) saved≈${plan.savedTokens} suffix≈${plan.suffixTokens} total≈${plan.totalTokens}/${plan.ceiling} net=${Math.round(plan.verdict.netBenefit)}`,
      )
    } catch (error) {
      deps.log.error('dry-run fold planning failed', error)
    }
  })
}
