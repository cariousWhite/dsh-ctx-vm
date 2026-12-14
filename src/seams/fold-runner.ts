/**
 * Fold runner: project, price, archive, summarise and commit one fold.
 *
 * The synchronous path is the deterministic directory — it also serves the
 * overflow rescue, where waiting 25s for a model is not an option. The
 * asynchronous (idle) path asks the model for a structured briefing of every
 * fold that carries real prose, and falls back to the directory only when no
 * model route exists or the call fails; in that case the checkpoint says so.
 */
import type { Context } from '@deepseek-ai/cordis'
import { Config } from '../config.ts'
import type { StoreRegistry } from '../core/store.ts'
import type { Logger } from '../log.ts'
import type { TrackerRegistry } from '../state.ts'
import { FOLD_SUMMARY_INSTRUCTION, SIDECAR_TIMEOUT_MS, SUMMARY_RUNWAY_TOKENS, buildFoldSummaryOptions, runSidecar } from '../core/sidecar.ts'
import { estimateTokens } from '../core/tokens.ts'
import { buildSummaryTranscript } from '../core/transcript.ts'
import { buildProseTranscript } from '../core/prose-transcript.ts'
import { renderToolAppendix, toolErrors, toolSignatures } from '../core/tool-index.ts'
import {
  abortPending,
  beginPending,
  clearPending,
  failPending,
  finishPending,
  getPending,
  getRetryTarget,
  hasPending,
  setRetryTarget,
  takeFailure,
  takeSummaryRetry,
  type PendingFold,
} from '../core/pending.ts'
import { capSummaryPriority, mergeSummarySections } from '../core/checkpoint.ts'
import { checkSummary, verdict, type CheckResult } from '../core/summary-checks.ts'
import { resolveAnyVariant } from '../core/prompt-files.ts'
import { buildLod1Card, type Lod1Stats } from '../core/lod1.ts'
import { captureBaseline, commitFold, materializeFold, planFoldDraft, type FoldDraft, type FoldSource } from '../core/fold.ts'
import { renderFoldFooter, standingStateLine } from '../core/fold.ts'
import { evaluateGate, baseHeavy, effectiveResidualTurns, netBenefit } from '../core/gate.ts'
import { evaluateReplace } from '../core/planner.ts'
import { projectSession, textOfEvent, type ProjectEvent } from '../core/project.ts'
import { rotCeiling } from '../core/usage.ts'
import { shortHandle, stableStringify } from '../core/hash.ts'

/** Structural session a fold needs; a real `Session` satisfies it. */
export interface FoldableSession {
  readonly id: string
  readonly surface: { readonly nodes: readonly number[]; readonly contentGeneration?: number }
  eventAt(seq: number): ProjectEvent | undefined
  requestContext?(): { readonly contextWindow?: number; readonly provider?: string; readonly model?: string } | undefined
  append(type: string, data: unknown, meta?: unknown): unknown
}

/** LLM handle used for the optional side-chain summary. */
export interface SidecarLlm {
  stream(options: Record<string, unknown>): AsyncIterable<unknown>
}

/** Everything the runner needs from the plugin. */
export interface FoldRunnerDeps {
  config: ReturnType<typeof Config>
  registry: StoreRegistry
  trackers: TrackerRegistry
  log: Logger
  /** When present, a heavy fold may be summarised instead of merely indexed. */
  llm?: SidecarLlm
  /**
   * Lazy resolver for the same service. Prefer this over `llm`: the llm plugin
   * may mount after this one, and a one-shot `ctx.get` would then leave the
   * side-chain summary silently disabled for the whole session.
   */
  getLlm?: () => SidecarLlm | undefined
  /** Diagnostic sink for the boot-style log; used to explain gate declines. */
  diag?: (text: string) => void
}

/** A card this plugin wrote, and the object handle it points at. */
const ARCHIVE_CARD = /\[ctx-vm\] archived [^\n]*handle (obj:[0-9a-f]{16})/

/**
 * Body text for one archived event.
 *
 * `assistant/message` carries the per-token `stream` frames next to the finished
 * message; keeping them multiplied the archive 5–10× and made every recall of a
 * folded assistant turn expensive. The message itself is kept whole.
 *
 * The body is laid out one key per line: a single-line 500 KB JSON makes the
 * line-based pager useless, because one "line" would be the entire object.
 */
function archivedBody(type: string, data: unknown): string {
  let lean: unknown = data
  if (type === 'assistant/message' && typeof data === 'object' && data !== null && 'stream' in data) {
    const { stream: _stream, ...rest } = data as Record<string, unknown>
    lean = rest
  }
  const canonical = stableStringify({ type, data: lean })
  try {
    return JSON.stringify(JSON.parse(canonical), null, 2)
  } catch {
    // A payload with a cycle or a non-JSON value: keep the canonical form.
    return canonical
  }
}

/** Archive one event and return its object handle. */
export function archiveEvent(store: ReturnType<StoreRegistry['get']>, event: unknown): string {
  const typed = event as { type: string; data: unknown }
  // A tool result that is already a ctx-vm card must never be archived again:
  // that would nest card inside card and grow one level per fold. The handle is
  // verified to exist, so a source file that merely quotes a card cannot make
  // its own original text disappear. A user or assistant message that mentions
  // a handle is still archived — its original text must survive.
  const text = textOfEvent(typed as unknown as ProjectEvent)
  const existing = typed.type === 'tool/result' ? ARCHIVE_CARD.exec(text) : null
  if (existing?.[1] !== undefined && store.getObjectBodyByPrefix(existing[1].slice(4).toLowerCase()) !== undefined) return existing[1]
  const body = archivedBody(typed.type, typed.data)
  const record = store.putObject({ kind: `node:${typed.type}`, media: 'application/json', body: Buffer.from(body, 'utf8'), text: body })
  return `obj:${shortHandle(record.hash, 16)}`
}

/** The slice of a prepared fold that committing actually needs. */
interface PlanContext {
  store: ReturnType<StoreRegistry['get']>
  baseline: ReturnType<typeof captureBaseline>
  evaluation: ReturnType<typeof evaluateReplace>
  totalTokens: number
  tracker: ReturnType<TrackerRegistry['get']>
}

/**
 * Why a fold did or did not happen, for the `ctx_fold` tool.
 *
 * The runner deliberately decides and then forgets; a caller that has to explain
 * itself to a human needs the numbers that drove each branch, so they are copied
 * here instead of being re-derived by a second, drifting implementation.
 */
export interface FoldReport {
  reason?: string
  totalTokens?: number
  savedTokens?: number
  suffixTokens?: number
  netBenefit?: number
  ceiling?: number
  overheadTokens?: number
  startSeq?: number
  endSeq?: number
  nodeCount?: number
  mode?: string
  indexTokens?: number
  willSummarise?: boolean
  transcriptTokens?: number
  costTokens?: number
  absorbed?: number
}

/** Everything decided before a byte is written. */
interface Prepared extends PlanContext {
  projection: ReturnType<typeof projectSession>
  draft: NonNullable<ReturnType<typeof planFoldDraft>>
  /** Built once, priced before the fold is allowed, reused by the caller. */
  transcript?: string
  willSummarise: boolean
  /** Why no transcript was built, when the fold still had prose worth summarising. */
  summarySkipReason?: 'small' | 'no-route'
}

/** Project and price a fold without side effects. */
function prepare(
  deps: FoldRunnerDeps,
  session: FoldableSession,
  force = false,
  overrides?: { tailTurns?: number; retainTokens?: number },
  summarise = false,
  quiet = false,
  report?: FoldReport,
): Prepared | undefined {
  const store = deps.registry.get(String(session.id))
  const baseline = captureBaseline(session)
  const tracker = deps.trackers.get(String(session.id))
  const contextWindow = session.requestContext?.()?.contextWindow ?? tracker.usage.contextWindow
  const ceiling = rotCeiling(contextWindow, deps.config.cadoc.contextWindowRatio, deps.config.cadoc.absoluteRotCap)
  if (report !== undefined) report.ceiling = ceiling
  // Caps scale with the ceiling: on a 128k window a 32k warm band plus a 24k
  // ledger would sit on top of the rot ceiling and leave the gate with nothing
  // to do (projected can never fall below it), i.e. a permanent stall.
  const effectiveRetain = Math.min(overrides?.retainTokens ?? deps.config.zone.retainTokens, Math.floor(ceiling * 0.3))
  const effectiveConsolidate = Math.min(deps.config.fold.consolidateTokens, Math.floor(ceiling * 0.15))
  const projection = projectSession(session, {
    tailTurns: overrides?.tailTurns ?? deps.config.zone.tailTurns,
    retainTokens: effectiveRetain,
  })

  // An unfinished tool call anywhere in the surface must NOT block folding: in a
  // long session one aborted turn leaves an orphan call in the protected tail,
  // and a global guard would then disable folding for the rest of the session
  // (observed on a real 550k session). `evaluateReplace` refuses any range that
  // would split an atomic group, which is the property that matters.
  const draft = planFoldDraft(session, projection, {
    maxIndexTokens: deps.config.fold.maxIndexTokens,
    // An overflow rescue may have only one or two messages to work with; the
    // normal minimum would make every ladder step fail and leave the request dead.
    minNodes: force ? 1 : deps.config.fold.minMessages,
    consolidateTokens: effectiveConsolidate,
  })
  if (draft === undefined) {
    if (report !== undefined) report.reason = 'nothing-to-fold'
    return undefined
  }

  const context = session.requestContext?.()
  const llm = deps.getLlm?.() ?? deps.llm
  const proseBytes = draft.entries.reduce(
    (total, entry) => total + (entry.role === 'user' || entry.role === 'assistant' ? entry.bytes : 0),
    0,
  )
  // Price the summary *before* the fold is allowed. The sidecar is a fresh,
  // uncached request; a gate that assumes it is free overstates the benefit of
  // every fold by the whole transcript, and then the saving is booked as if it
  // had been real.
  const willSummarise =
    summarise &&
    proseBytes >= MIN_SUMMARY_PROSE_BYTES &&
    llm !== undefined &&
    context?.provider !== undefined &&
    context.model !== undefined
  const transcript = willSummarise ? buildSummaryTranscript(session, draft) : undefined
  const sidecarCostTokens =
    transcript === undefined ? 0 : estimateTokens(transcript) + estimateTokens(FOLD_SUMMARY_INSTRUCTION) + 600 * 3
  // `foldCostTokens` was the placeholder for exactly this cost, so the two are
  // not additive — charging both would price the summary twice. Take the larger.
  const effectiveFoldCost = willSummarise ? Math.max(deps.config.cadoc.foldCostTokens, sidecarCostTokens) : 0
  const summarySkipReason: 'small' | 'no-route' | undefined =
    willSummarise || !summarise ? undefined : proseBytes < MIN_SUMMARY_PROSE_BYTES ? 'small' : 'no-route'
  // One value, two consumers: earnings and the gate must agree, or a profile
  // with `residualTurns: 0` (auto) compares a real earning against
  // `breakEven = Infinity` and the economic gate silently stops working.
  const residualTurns = effectiveResidualTurns(deps.config.cadoc.residualTurns, tracker.usage.requests)

  const nodes = projection.snapshot.nodes
  const startIndex = nodes.findIndex((node) => node.seq === draft.startSeq)
  const endIndex = nodes.findIndex((node) => node.seq === draft.endSeq)
  const evaluation = evaluateReplace(
    projection.snapshot,
    { startIndex, endIndex, replacementTokens: draft.estimatedTokens, sidechainCostTokens: sidecarCostTokens },
    { cacheReadRatio: deps.config.cadoc.cachePriceRatio, cacheWriteRatio: deps.config.cadoc.cacheWriteRatio },
    residualTurns,
  )
  if (!evaluation.valid) {
    if (report !== undefined) {
      report.reason = evaluation.rejectReason ?? 'invalid range'
      report.startSeq = draft.startSeq
      report.endSeq = draft.endSeq
      report.nodeCount = draft.nodeCount
    }
    if (!quiet) {
      store.bumpStat('folds_skipped_invalid')
      deps.log.debug(`fold skipped: ${evaluation.rejectReason ?? 'invalid range'}`)
    }
    return undefined
  }

  // Two overlapping measurements must never be *added*: `sampleTokens` counts
  // every event ever observed and never shrinks, so summing it with the last
  // prompt length would cross the anti-rot ceiling at half the real size. Taking
  // the maximum is safe and keeps the gate honest: the last prompt is a lagging
  // observation, while the projection already includes the events this turn
  // appended — using the stale number alone leaves the fold one turn behind,
  // which is exactly the turn where the ceiling matters.
  const projectedTokens = nodes.reduce((total, node) => total + node.estTokens, 0)
  const totalTokens = Math.max(tracker.usage.lastPromptTokens, projectedTokens)
  // Tool schemas, the skills catalog and the system prompt ride in every prompt
  // but no fold can ever remove them. That base is measured and reported, never
  // folded out of the comparison: raising the ceiling by the base would judge the
  // gate on `events` alone, which on a 128k route (cap 58k) would let the real
  // prompt reach 64% of the window before anything fired. A profile where the base
  // dominates is flagged instead, so the reading stops looking like a failure.
  const overheadTokens = Math.max(0, tracker.usage.lastPromptTokens - projectedTokens)
  const baseNote = baseHeavy(overheadTokens, ceiling) ? ' base-heavy' : ''
  if (!force) {
    const verdict = evaluateGate({
      residualTurns,
      savedTokens: evaluation.savedTokensPerTurn,
      suffixTokens: evaluation.bustedSuffixTokens,
      cachePriceRatio: deps.config.cadoc.cachePriceRatio,
      cacheWriteRatio: deps.config.cadoc.cacheWriteRatio,
      foldCostTokens: effectiveFoldCost,
      totalTokens,
      rotCeiling: ceiling,
      minBatchTokens: deps.config.cadoc.minBatchTokens,
    })
    if (!verdict.fire && deps.config.cadoc.enabled) {
      if (report !== undefined) {
        report.reason = verdict.reason
        report.totalTokens = totalTokens
        report.savedTokens = evaluation.savedTokensPerTurn
        report.suffixTokens = evaluation.bustedSuffixTokens
        report.netBenefit = verdict.netBenefit
        report.overheadTokens = overheadTokens
        report.startSeq = draft.startSeq
        report.endSeq = draft.endSeq
        report.nodeCount = draft.nodeCount
        report.mode = draft.mode
        report.willSummarise = willSummarise
        report.costTokens = effectiveFoldCost
        report.absorbed = draft.absorbedBlockIds.length
      }
      if (!quiet) {
        store.bumpStat('folds_declined')
        deps.log.debug(`fold declined (${verdict.reason}); net=${Math.round(verdict.netBenefit)}`)
        deps.diag?.(
          `fold declined sid=${session.id.slice(0, 8)} reason=${verdict.reason} total=${totalTokens} events=${projectedTokens} overhead=${overheadTokens} saved=${Math.round(evaluation.savedTokensPerTurn)} suffix=${Math.round(evaluation.bustedSuffixTokens)} ceiling=${Math.round(ceiling)}${baseNote} minBatch=${deps.config.cadoc.minBatchTokens} net=${Math.round(verdict.netBenefit)}`,
        )
      }
      return undefined
    }
  } else {
    store.bumpStat('folds_forced')
  }

  if (report !== undefined) {
    report.reason = force ? 'forced' : 'ok'
    report.totalTokens = totalTokens
    report.savedTokens = evaluation.savedTokensPerTurn
    report.suffixTokens = evaluation.bustedSuffixTokens
    report.netBenefit = netBenefit({
      residualTurns,
      savedTokens: evaluation.savedTokensPerTurn,
      suffixTokens: evaluation.bustedSuffixTokens,
      cachePriceRatio: deps.config.cadoc.cachePriceRatio,
      cacheWriteRatio: deps.config.cadoc.cacheWriteRatio,
      foldCostTokens: effectiveFoldCost,
    })
    report.overheadTokens = overheadTokens
    report.startSeq = draft.startSeq
    report.endSeq = draft.endSeq
    report.nodeCount = draft.nodeCount
    report.mode = draft.mode
    report.indexTokens = draft.estimatedTokens
    report.willSummarise = willSummarise
    report.transcriptTokens = transcript === undefined ? 0 : estimateTokens(transcript)
    report.costTokens = effectiveFoldCost
    report.absorbed = draft.absorbedBlockIds.length
  }

  return {
    store,
    baseline,
    projection,
    draft,
    evaluation,
    totalTokens,
    tracker,
    ...(transcript === undefined ? {} : { transcript }),
    willSummarise,
    ...(summarySkipReason === undefined ? {} : { summarySkipReason }),
  }
}

/** Commit one materialised plan and book its effect. */
function formatTokens(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`
  if (value >= 1_000) return `${Math.round(value / 1_000)}k`
  return String(Math.round(value))
}

function applyPlan(
  deps: FoldRunnerDeps,
  session: FoldableSession,
  prepared: PlanContext,
  plan: NonNullable<ReturnType<typeof materializeFold>>,
  signal: AbortSignal | undefined,
  extraCostTokens = 0,
): typeof plan | undefined {
  const { store, baseline, evaluation, tracker, totalTokens } = prepared
  // The member list must match the one `materializeFold` used to derive the id,
  // otherwise the persisted row gets a different `blk_*` than the checkpoint
  // cites and `ctx_recall` answers "missing" for a block that exists.
  const members = [
    ...plan.shadowedSeqs.map((seq) => ({ kind: 'seq' as const, value: String(seq) })),
    ...plan.objectHandles.map((handle) => ({ kind: 'object' as const, value: handle.slice(4) })),
    ...plan.absorbedBlockIds.map((id) => ({ kind: 'block' as const, value: id })),
  ]

  // The notice is the only place a user can tell "ctx-vm folded" apart from
  // "something else shrank my context", so it states the fold's index, how many
  // messages went in, and what it did to the prompt.
  const before = totalTokens
  const after = Math.max(0, before - evaluation.savedTokensPerTurn)
  const foldIndex = Number(store.stats()['folds_applied'] ?? 0) + 1
  const percent = before > 0 ? Math.max(0, Math.round((1 - after / before) * 100)) : 0
  const label = `折页 #${foldIndex}: ${plan.nodeCount} 条消息, 上下文 ${formatTokens(before)} → ${formatTokens(after)} (-${percent}%), ${plan.summaryLabel}`
  // The receipt is one line in a narrow column, and a long label is cut with an
  // ellipsis — which eats exactly the part worth reading. Four facts, in words
  // rather than symbols: which fold, how many messages, what it did to the
  // prompt, and whether the briefing exists. The last one is the user's only
  // signal that a fold fell back to a directory and is worth asking for again.
  const summaryNote =
    plan.summaryState === 'ai'
      ? 'AI 摘要成功'
      : plan.summaryState === 'ai-truncated'
        ? 'AI 摘要成功（截断）'
        : plan.summaryState === 'failed'
          ? `AI 摘要失败：${plan.summaryFailure ?? '未知'}`
          : 'AI 摘要未生成'
  const receipt = `第${foldIndex}次折页 · 本次折叠 ${plan.nodeCount} 条 · ${formatTokens(before)}→${formatTokens(after)} (-${percent}%) · ${summaryNote}`
  const result = commitFold(session, plan, baseline, signal, label)
  if (!result.applied) {
    store.bumpStat('folds_refused')
    deps.log.debug(`fold refused: ${result.reason ?? 'unknown'}`)
    return undefined
  }

  // The block body is the *full* per-message index; the checkpoint cites the
  // block and the model pages the detail through `ctx_recall`.
  // A consolidated range starts at a checkpoint whose log seq is larger than the
  // messages it covers, so the covered range must be the min/max of the real
  // sources — otherwise `covered_start_seq > covered_end_seq` breaks ordering.
  const coveredSeqs = plan.shadowedSeqs
  store.putBlock({
    tier: 1,
    text: plan.fullIndex,
    covered: { startSeq: Math.min(...coveredSeqs), endSeq: Math.max(...coveredSeqs) },
    members,
  })
  if (plan.absorbedBlockIds.length > 0) store.markMerged(plan.absorbedBlockIds, plan.blockId)
  // The measured prompt length still describes the pre-fold request. Until the
  // provider reports a fresh one, book the saving immediately — otherwise an
  // interrupted next turn would leave the gate looking at the old, larger size.
  tracker.usage = { ...tracker.usage, lastPromptTokens: Math.max(0, totalTokens - evaluation.savedTokensPerTurn) }
  store.bumpStat('folds_applied')
  store.bumpStat('folded_tokens_est', plan.tokens)
  store.bumpStat('fold_saved_tokens_est', evaluation.savedTokensPerTurn)
  if (extraCostTokens > 0) store.bumpStat('fold_sidecar_tokens_est', extraCostTokens)
  if (plan.mode === 'aggregate') store.bumpStat('folds_aggregate_mode')
  if (plan.summarised === true) store.bumpStat('folds_summarised')

  // The receipt is a *command* row, the same shape `/backup` produces: the
  // client pairs `command/run` with `command/done` by commandId and renders one
  // line with the outcome text. Three properties matter:
  //
  // - it is visible: the checkpoint replaces a mid-transcript range and DSH
  //   keeps replacement copies model-only ("a landed replacement would erase
  //   conversation the user already saw"), so nothing else in a fold is shown;
  // - it is free: command events are log-only, never surface events, so the
  //   receipt costs zero context tokens instead of a user message's ~30;
  // - it is honest: a `user/message` receipt would claim the user said it, and
  //   the client would file it under "上下文注入" with a JSON body.
  const receiptId = `ctxvm-${plan.blockId.slice(4, 20)}`
  try {
    session.append('command/run', { commandId: receiptId, name: 'ctx-fold', source: { kind: 'user' } })
    session.append('command/done', {
      commandId: receiptId,
      kind: 'success',
      text: receipt,
    })
  } catch (error) {
    // A receipt must never cost a fold: the checkpoint is the substance.
    deps.log.debug(`fold receipt skipped: ${error instanceof Error ? error.message : 'append failed'}`)
  }
  deps.log.info(
    `folded ${plan.nodeCount} messages (seq ${plan.startSeq}..${plan.endSeq}) into ${plan.tokens} tokens${plan.summarised === true ? ' (llm summary)' : ''}, block ${plan.blockId}`,
  )
  return plan
}

/**
 * Project, price, archive and commit one deterministic fold.
 * @returns the applied plan, or undefined when the gate declined.
 */
export function foldOnce(deps: FoldRunnerDeps, session: FoldableSession, signal?: AbortSignal, options?: { force?: boolean; overrides?: { tailTurns?: number; retainTokens?: number } }): ReturnType<typeof materializeFold> {
  // The synchronous path is the overflow rescue: it must never wait on a model.
  const prepared = prepare(deps, session, options?.force === true, options?.overrides, false)
  if (prepared === undefined) return undefined
  const plan = materializeFold(session, prepared.draft, (event) => archiveEvent(prepared.store, event))
  prepared.store.gc(deps.config.store)
  if (plan === undefined) {
    prepared.store.bumpStat('folds_skipped_archive')
    return undefined
  }
  return applyPlan(deps, session, prepared, plan, signal)
}

/**
 * Prose below this is small enough that the deterministic directory plus the
 * object cards already cover it losslessly: one short exchange and a large tool
 * output owes nothing to a summary, and paying for one would be waste.
 *
 * Above it, the summary is mandatory. It used to be priced against the fold's
 * expected earnings, which is how 14 of 17 folds ended up on a directory that
 * had already thrown away the middle of every message — and how the sentence
 * "a `v*` tag publishes via GitHub Actions; never run `npm publish` locally"
 * disappeared before any model could read it.
 */
const MIN_SUMMARY_PROSE_BYTES = 2_048

/**
 * Briefing budget for one fold.
 *
 * The old `min(1200, shadowed × 25%)` was a constant: at 20k tokens 25% is 5k
 * and at 400k it is 100k, so the 25% term never decided anything. A share of
 * the fold that is clamped by an absolute floor and ceiling actually scales.
 */
function summaryCap(shadowedTokens: number): number {
  return Math.min(Math.round(shadowedTokens * 0.25), Math.min(1_400, Math.max(700, Math.round(shadowedTokens * 0.03))))
}

/** Briefing budget while consolidating: room to keep every earlier briefing. */
function consolidationCap(shadowedTokens: number): number {
  return Math.min(Math.round(shadowedTokens * 0.25), Math.min(2_200, Math.max(1_200, Math.round(shadowedTokens * 0.03))))
}

/**
 * One fold per session at a time. The sidecar await is up to 15s, long enough
 * for the idle hook and the overflow guard to interleave on the same session —
 * which would pay for the summary twice and commit two overlapping plans.
 */
const activeFolds = new Set<string>()

export async function foldOnceAsync(deps: FoldRunnerDeps, session: FoldableSession, signal?: AbortSignal, options?: { force?: boolean; overrides?: { tailTurns?: number; retainTokens?: number } }): Promise<ReturnType<typeof materializeFold>> {
  if (activeFolds.has(session.id)) return undefined
  activeFolds.add(session.id)
  try {
    return await foldOnceAsyncInner(deps, session, signal, options)
  } finally {
    activeFolds.delete(session.id)
  }
}

async function foldOnceAsyncInner(deps: FoldRunnerDeps, session: FoldableSession, signal?: AbortSignal, options?: { force?: boolean; overrides?: { tailTurns?: number; retainTokens?: number } }): Promise<ReturnType<typeof materializeFold>> {
  const prepared = prepare(deps, session, options?.force === true, options?.overrides, true)
  if (prepared === undefined) return undefined

  let summary: string | undefined
  let summaryUnavailable: string | undefined
  let summaryTruncated = false
  let costTokens = 0
  // A briefing that failed during the turn already spent its money and reported
  // why; asking again in the same turn would only pay twice for the same answer.
  const speculativeFailure = takeFailure(String(session.id))
  const context = session.requestContext?.()
  const llm = deps.getLlm?.() ?? deps.llm
  const shadowed = new Set(prepared.draft.shadowedSeqs)
  const shadowedTokens = prepared.projection.snapshot.nodes
    .filter((node) => shadowed.has(node.seq))
    .reduce((total, node) => total + node.estTokens, 0)
  const consolidating = prepared.draft.absorbedTexts.length > 0
  // Two tiers, because the two jobs are different sizes: a single fold needs a
  // briefing, a consolidation needs to keep every earlier briefing it absorbs.
  const cap = consolidating ? consolidationCap(shadowedTokens) : summaryCap(shadowedTokens)

  if (speculativeFailure !== undefined) {
    summaryUnavailable = speculativeFailure
  } else if (prepared.summarySkipReason === 'small') {
    prepared.store.bumpStat('folds_summary_skipped_small')
  } else if (prepared.willSummarise && prepared.transcript !== undefined) {
    if (signal?.aborted === true) {
      summaryUnavailable = 'aborted'
    } else {
      const request = buildFoldSummaryOptions({
        provider: String(context?.provider),
        model: String(context?.model),
        // Real prose with tool output stubbed, built and priced by `prepare`.
        digest: prepared.transcript,
        // A runaway guard, not a budget: nothing caps the summary, this is just
        // a number no honest answer reaches. Halving it cut briefings
        // mid-sentence — the exact failure c18c014 removed.
        maxTokens: SUMMARY_RUNWAY_TOKENS,
        sessionId: String(session.id),
      })
      const result = await runSidecar(llm as SidecarLlm, request, SIDECAR_TIMEOUT_MS, signal)
      const text = result.ok ? result.text.trim() : ''
      summaryTruncated = result.truncated === true
      if (text.length === 0) {
        summaryUnavailable = result.reason ?? 'empty'
        prepared.store.bumpStat('folds_summary_fallback')
        // The logger may not be wired to a file in every profile, so keep the
        // reason where `ctx_recall({status:true})` can show it.
        prepared.store.bumpStat(`fold_sidecar_fail:${summaryUnavailable.slice(0, 60)}`)
        deps.log.info(`summary unavailable (${summaryUnavailable}); the checkpoint will say so`)
        // A failed consolidation must not erase the briefings it just absorbed:
        // the previous summaries are still the best record of those turns.
        if (consolidating) {
          const carried = mergeSummarySections(prepared.draft.absorbedTexts, '', cap)
          if (carried.length > 0) {
            summary = `[ctx-vm] summary: unavailable (${summaryUnavailable}) for this fold; carried earlier briefings\n\n${carried}`
          }
        }
      } else {
        summary = consolidating
          ? // Consolidation merges deterministically; the model never retells an
            // older summary, because retelling is where facts drift away.
            mergeSummarySections(prepared.draft.absorbedTexts, text, cap)
          : capSummaryPriority(text, cap)
        costTokens = estimateTokens(prepared.transcript) + estimateTokens(text) * 3
      }
    }
  } else if (prepared.summarySkipReason === 'no-route') {
    summaryUnavailable = 'no llm route'
  }

  const plan = materializeFold(
    session,
    prepared.draft,
    (event) => archiveEvent(prepared.store, event),
    summary === undefined
      ? summaryUnavailable === undefined
        ? undefined
        : { summaryUnavailable }
      : { summary, ...(summaryTruncated ? { summaryTruncated: true } : {}) },
  )
  // Folding is a bulk writer too: with objectify off it is the only one, so a cap
  // enforced solely in the tool seam would never apply to it.
  prepared.store.gc(deps.config.store)
  if (plan === undefined) {
    prepared.store.bumpStat('folds_skipped_archive')
    return undefined
  }
  const applied = applyPlan(deps, session, prepared, plan, signal, costTokens)
  if (applied !== undefined && summaryUnavailable !== undefined) {
    // This checkpoint shipped a directory; remember how to repair it later.
    setRetryTarget(String(session.id), { blockId: applied.blockId, draft: prepared.draft })
  }
  return applied
}

/* ------------------------------------------------------------------------ *
 * Speculative folds: plan and summarise during the turn, commit at its end.
 *
 * The fold range is settled history, so pinning it mid-turn is safe by
 * construction; the only thing that can invalidate it is someone *rewriting*
 * that history, which `abortPending` watches for.
 * ------------------------------------------------------------------------ */

/** Wait for `promise`, but report `false` the moment the window is taken back. */
function raceSignal(promise: Promise<void>, signal: AbortSignal | undefined): Promise<boolean> {
  if (signal === undefined) return promise.then(() => true)
  if (signal.aborted) return Promise.resolve(false)
  return new Promise<boolean>((resolve) => {
    const onAbort = (): void => resolve(false)
    signal.addEventListener('abort', onAbort, { once: true })
    void promise.then(() => {
      signal.removeEventListener('abort', onAbort)
      resolve(true)
    })
  })
}

/** Briefing budget for one range; mirrors the inline path. */
function capFor(draft: FoldDraft, shadowedTokens: number): number {
  return draft.absorbedTexts.length > 0 ? consolidationCap(shadowedTokens) : summaryCap(shadowedTokens)
}

/** Shape a raw model answer into the briefing that will be committed. */
function shapeSummary(draft: FoldDraft, text: string, shadowedTokens: number): string {
  const cap = capFor(draft, shadowedTokens)
  return draft.absorbedTexts.length > 0
    ? mergeSummarySections(draft.absorbedTexts, text, cap)
    : capSummaryPriority(text, cap)
}

/** Token total of the range a draft replaces. */
function shadowedTokensOf(projection: ReturnType<typeof projectSession>, draft: FoldDraft): number {
  const shadowed = new Set(draft.shadowedSeqs)
  return projection.snapshot.nodes.filter((node) => shadowed.has(node.seq)).reduce((total, node) => total + node.estTokens, 0)
}

/**
 * Start a briefing for settled history while the turn is still running.
 *
 * Called from a `session/event` observer, never awaited by the caller: the point
 * is that the model call overlaps the turn instead of following it.
 */
export async function startSpeculativeFold(deps: FoldRunnerDeps, session: FoldableSession): Promise<void> {
  const id = String(session.id)
  if (!deps.config.fold.apply || activeFolds.has(id) || hasPending(id)) return
  // Quiet: this runs on every tool result, so it must not touch counters or the
  // diagnostic log unless it actually starts a briefing.
  const prepared = prepare(deps, session, false, undefined, true, true)
  if (prepared === undefined) return
  if (!prepared.willSummarise || prepared.transcript === undefined) return
  const context = session.requestContext?.()
  const llm = deps.getLlm?.() ?? deps.llm
  if (llm === undefined || context?.provider === undefined || context.model === undefined) return

  const entry = beginPending(id, prepared.draft)
  if (entry === undefined) return
  prepared.store.bumpStat('fold_speculation_started')
  deps.log.debug(`speculative fold started: seq ${prepared.draft.startSeq}..${prepared.draft.endSeq}`)
  try {
    const request = buildFoldSummaryOptions({
      provider: String(context.provider),
      model: String(context.model),
      digest: prepared.transcript,
      maxTokens: SUMMARY_RUNWAY_TOKENS,
      sessionId: id,
      signal: entry.controller.signal,
    })
    const result = await runSidecar(llm as SidecarLlm, request, SIDECAR_TIMEOUT_MS, entry.controller.signal)
    const text = result.ok ? result.text.trim() : ''
    if (text.length === 0) {
      const reason = result.reason ?? 'empty'
      prepared.store.bumpStat('fold_speculation_failed')
      prepared.store.bumpStat(`fold_sidecar_fail:${reason.slice(0, 60)}`)
      failPending(entry, reason)
      deps.log.info(`speculative briefing failed (${reason}); the turn-end fold will use the directory`)
      return
    }
    const shadowedTokens = shadowedTokensOf(prepared.projection, prepared.draft)
    const summary = shapeSummary(prepared.draft, text, shadowedTokens)
    const costTokens = estimateTokens(prepared.transcript) + estimateTokens(text) * 3
    // The money is gone the moment the answer arrives, so book it here and not
    // at commit time — otherwise discarded briefings vanish from the ledger.
    prepared.store.bumpStat('fold_sidecar_tokens_est', costTokens)
    finishPending(entry, summary, costTokens, result.truncated === true)
    deps.log.debug(`speculative briefing ready: ${summary.length} chars`)
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'speculative fold failed'
    prepared.store.bumpStat('fold_speculation_failed')
    failPending(entry, reason)
    deps.log.info(`speculative briefing failed (${reason})`)
  }
}

/**
 * Commit the briefing that was prepared during the turn.
 *
 * Re-prices the range against the *current* projection first: the briefing is a
 * sunk cost by now, so this is the last chance to notice that the fold is no
 * longer worth its cache invalidation.
 */
function commitPendingFold(
  deps: FoldRunnerDeps,
  session: FoldableSession,
  entry: PendingFold,
  signal: AbortSignal | undefined,
): ReturnType<typeof materializeFold> {
  const id = String(session.id)
  const store = deps.registry.get(id)
  const tracker = deps.trackers.get(id)
  const plan = materializeFold(session, entry.draft, (event) => archiveEvent(store, event), {
    summary: entry.summary ?? '',
    ...(entry.truncated === true ? { summaryTruncated: true } : {}),
  })
  if (plan === undefined) {
    store.bumpStat('folds_skipped_archive')
    store.bumpStat('fold_speculation_discarded')
    return undefined
  }
  const ceiling = rotCeiling(session.requestContext?.()?.contextWindow ?? tracker.usage.contextWindow, deps.config.cadoc.contextWindowRatio, deps.config.cadoc.absoluteRotCap)
  const effectiveRetain = Math.min(deps.config.zone.retainTokens, Math.floor(ceiling * 0.3))
  const projection = projectSession(session, { tailTurns: deps.config.zone.tailTurns, retainTokens: effectiveRetain })
  const nodes = projection.snapshot.nodes
  const startIndex = nodes.findIndex((node) => node.seq === plan.startSeq)
  const endIndex = nodes.findIndex((node) => node.seq === plan.endSeq)
  if (startIndex < 0 || endIndex < startIndex) {
    store.bumpStat('fold_speculation_discarded')
    return undefined
  }
  const evaluation = evaluateReplace(
    projection.snapshot,
    { startIndex, endIndex, replacementTokens: entry.draft.estimatedTokens, sidechainCostTokens: 0 },
    { cacheReadRatio: deps.config.cadoc.cachePriceRatio, cacheWriteRatio: deps.config.cadoc.cacheWriteRatio },
    effectiveResidualTurns(deps.config.cadoc.residualTurns, tracker.usage.requests),
  )
  const totalTokens = Math.max(tracker.usage.lastPromptTokens, nodes.reduce((total, node) => total + node.estTokens, 0))
  // foldCostTokens 0: the briefing has already been paid for.
  const verdict = evaluateGate({
    residualTurns: effectiveResidualTurns(deps.config.cadoc.residualTurns, tracker.usage.requests),
    savedTokens: evaluation.savedTokensPerTurn,
    suffixTokens: evaluation.bustedSuffixTokens,
    cachePriceRatio: deps.config.cadoc.cachePriceRatio,
    cacheWriteRatio: deps.config.cadoc.cacheWriteRatio,
    foldCostTokens: 0,
    totalTokens,
    rotCeiling: ceiling,
    minBatchTokens: deps.config.cadoc.minBatchTokens,
  })
  // A fold a human asked for is not subject to the last-chance economy check:
  // they already saw the price and the answer, and silently dropping it would
  // look exactly like the tool not working. Automatic briefings still get it.
  if (!entry.forced && !verdict.fire && deps.config.cadoc.enabled) {
    store.bumpStat('fold_speculation_discarded')
    store.bumpStat('fold_speculation_wasted_tokens', entry.costTokens)
    deps.log.info(`speculative fold dropped at the last check (${verdict.reason}); saved ${Math.round(verdict.netBenefit)}`)
    return undefined
  }
  const context = { store, baseline: captureBaseline(session), evaluation, totalTokens, tracker }
  const applied = applyPlan(deps, session, context, plan, signal, 0)
  if (applied === undefined) {
    store.bumpStat('fold_speculation_discarded')
    store.bumpStat('fold_speculation_wasted_tokens', entry.costTokens)
    return undefined
  }
  store.bumpStat('fold_speculation_committed')
  return applied
}

/* ------------------------------------------------------------------------ *
 * The `ctx_fold` tool: run one fold on demand.
 *
 * Folding is otherwise invisible until the numbers line up, which makes it
 * impossible to test, impossible to demonstrate, and impossible for a user to
 * reproduce a report. The tool runs the same `prepare` → materialise → commit
 * path as the automatic trigger; the only thing it adds is a caller.
 *
 * It still refuses to write during a turn: a manual fold computes the plan (and
 * the briefing) now and queues it for the same idle window everything else
 * uses. A surface write mid-turn would be a different feature with a different
 * risk profile.
 * ------------------------------------------------------------------------ */

/** What the `ctx_fold` tool hands back to the model. */
export interface FoldToolOutcome {
  text: string
  queued: boolean
}

/** Signed token count, so a negative net benefit reads as a loss. */
function signed(value: number): string {
  const rounded = Math.round(value)
  return `${rounded > 0 ? '+' : ''}${formatTokens(rounded)}`
}

export async function runFoldTool(
  deps: FoldRunnerDeps,
  session: FoldableSession,
  options: { dryRun?: boolean; force?: boolean; summarise?: boolean },
): Promise<FoldToolOutcome> {
  const id = String(session.id)
  const report: FoldReport = {}
  const wantSummary = options.summarise !== false
  const prepared = prepare(deps, session, options.force === true, undefined, wantSummary, true, report)
  const lines: string[] = []

  if (prepared === undefined) {
    lines.push(`折页不可执行：${report.reason ?? 'unknown'}`)
    if (report.startSeq !== undefined) {
      lines.push(`候选区间 seq ${report.startSeq}..${report.endSeq}（${report.nodeCount} 条，${report.mode ?? '-'}）`)
    }
    if (report.totalTokens !== undefined) {
      lines.push(
        `上下文 ${formatTokens(report.totalTokens)} / 红线 ${formatTokens(report.ceiling ?? 0)}；可省 ${formatTokens(report.savedTokens ?? 0)}，需重写 ${formatTokens(report.suffixTokens ?? 0)}，净收益 ${signed(report.netBenefit ?? 0)} token`,
      )
    }
    lines.push('提示：加 force=true 可跳过经济门控。')
    return { text: lines.join('\n'), queued: false }
  }

  const saved = report.savedTokens ?? 0
  const total = report.totalTokens ?? 0
  const after = Math.max(0, total - saved)
  const percent = total > 0 ? Math.max(0, Math.round((1 - after / total) * 100)) : 0
  lines.push(`区间 seq ${report.startSeq}..${report.endSeq}（${report.nodeCount} 条，${report.mode}）`)
  lines.push(`上下文 ${formatTokens(total)} → ${formatTokens(after)}（-${percent}%）`)
  lines.push(
    prepared.willSummarise
      ? `摘要：将生成（转录 ${formatTokens(report.transcriptTokens ?? 0)} token，成本估 ${formatTokens(report.costTokens ?? 0)}）`
      : `摘要：不生成（${prepared.summarySkipReason === 'small' ? '正文太少' : '没有可用模型路由'}）`,
  )
  if ((report.absorbed ?? 0) > 0) lines.push(`顺带巩固：吸收 ${report.absorbed} 个旧 checkpoint`)

  if (options.dryRun === true) {
    lines.push('dry-run：没有写入 surface，也没有调用模型。')
    return { text: lines.join('\n'), queued: false }
  }
  if (hasPending(id)) {
    lines.push('已经有一个 pending 折页，本轮结束时先落地它；这次不再排队。')
    return { text: lines.join('\n'), queued: false }
  }

  const entry = beginPending(id, prepared.draft, options.force === true)
  if (entry === undefined) {
    lines.push('排队失败：本会话已有 pending。')
    return { text: lines.join('\n'), queued: false }
  }

  if (!prepared.willSummarise) {
    finishPending(entry, '', 0)
    lines.push('已排队：本轮结束时写入目录（无摘要）。')
    return { text: lines.join('\n'), queued: true }
  }

  const context = session.requestContext?.()
  const llm = deps.getLlm?.() ?? deps.llm
  if (llm === undefined || context?.provider === undefined || context.model === undefined) {
    failPending(entry, 'no route')
    lines.push('已排队：没有可用模型路由，本轮结束时写入目录。')
    return { text: lines.join('\n'), queued: true }
  }
  try {
    const request = buildFoldSummaryOptions({
      provider: String(context.provider),
      model: String(context.model),
      digest: prepared.transcript ?? '',
      maxTokens: SUMMARY_RUNWAY_TOKENS,
      sessionId: id,
      signal: entry.controller.signal,
    })
    const result = await runSidecar(llm as SidecarLlm, request, SIDECAR_TIMEOUT_MS, entry.controller.signal)
    const text = result.ok ? result.text.trim() : ''
    if (text.length === 0) {
      const reason = result.reason ?? 'empty'
      failPending(entry, reason)
      lines.push(`摘要失败（${reason}），已排队：本轮结束时写入目录。`)
      return { text: lines.join('\n'), queued: true }
    }
    const summary = shapeSummary(prepared.draft, text, shadowedTokensOf(prepared.projection, prepared.draft))
    const costTokens = estimateTokens(prepared.transcript ?? '') + estimateTokens(text) * 3
    prepared.store.bumpStat('fold_sidecar_tokens_est', costTokens)
    finishPending(entry, summary, costTokens, result.truncated === true)
    deps.log.info(`manual fold queued: ${prepared.draft.nodeCount} messages, briefing ${summary.length} chars`)
    lines.push(`摘要：${summary.length} 字符${result.truncated === true ? '（截断，已保留）' : ''}，成本 ≈ ${formatTokens(costTokens)} token`)
    lines.push('已排队：本轮结束时落地，不再调用模型。')
    return { text: lines.join('\n'), queued: true }
  } catch (error) {
    failPending(entry, error instanceof Error ? error.message : 'sidecar failed')
    lines.push('摘要调用出错，已排队：本轮结束时写入目录。')
    return { text: lines.join('\n'), queued: true }
  }
}

/**
 * Hand a prepared briefing to the committing step, waiting if it is still
 * running. A window that closes early keeps the briefing for the next turn
 * instead of throwing away a paid answer.
 */
export async function consumePendingFold(
  deps: FoldRunnerDeps,
  session: FoldableSession,
  signal: AbortSignal | undefined,
): Promise<ReturnType<typeof materializeFold>> {
  const id = String(session.id)
  const entry = getPending(id)
  if (entry === undefined) return undefined
  if (entry.state === 'running') {
    const settled = await raceSignal(entry.settled, signal)
    if (!settled) {
      deps.log.debug('maintenance window closed while the briefing was running; keeping it')
      return undefined
    }
  }
  const current = getPending(id)
  if (current === undefined) return undefined
  clearPending(id)
  if (current.state !== 'ready' || current.summary === undefined) return undefined
  deps.log.debug(`committing a briefing prepared during the turn (${current.summary.length} chars)`)
  return commitPendingFold(deps, session, current, signal)
}

/** Per-agent overflow retries, so a fold that is still too small cannot loop. */
const overflowAttempts = new WeakMap<object, number>()

/**
 * Rebuild the briefing for a checkpoint that had to ship a directory.
 *
 * Runs inside the maintenance window, never during the turn: the fold itself is
 * a surface write, and a surface write mid-turn would be a different feature
 * with a different risk profile. Only the paid-for text is replaced.
 */
async function retryBriefing(deps: FoldRunnerDeps, session: FoldableSession, signal: AbortSignal | undefined): Promise<void> {
  const id = String(session.id)
  const target = getRetryTarget(id)
  if (target === undefined) return
  const context = session.requestContext?.()
  const llm = deps.getLlm?.() ?? deps.llm
  if (llm === undefined || context?.provider === undefined || context.model === undefined) return
  const store = deps.registry.get(id)
  const transcript = buildSummaryTranscript(session, target.draft)
  const request = buildFoldSummaryOptions({
    provider: String(context.provider),
    model: String(context.model),
    digest: transcript,
    maxTokens: SUMMARY_RUNWAY_TOKENS,
    sessionId: id,
  })
  const result = await runSidecar(llm as SidecarLlm, request, SIDECAR_TIMEOUT_MS, signal)
  const text = result.ok ? result.text.trim() : ''
  if (text.length === 0) {
    store.bumpStat('fold_summary_retry_failed')
    return
  }
  const ceiling = rotCeiling(session.requestContext?.()?.contextWindow ?? deps.trackers.get(id).usage.contextWindow, deps.config.cadoc.contextWindowRatio, deps.config.cadoc.absoluteRotCap)
  const projection = projectSession(session, {
    tailTurns: deps.config.zone.tailTurns,
    retainTokens: Math.min(deps.config.zone.retainTokens, Math.floor(ceiling * 0.3)),
  })
  const summary = shapeSummary(target.draft, text, shadowedTokensOf(projection, target.draft))
  const seq = session.surface.nodes.find((candidate) => {
    const event = session.eventAt(candidate)
    if (event === undefined || event.data === null || typeof event.data !== 'object') return false
    return (event.data as { source?: { blockId?: string } }).source?.blockId === target.blockId
  })
  if (seq === undefined) {
    store.bumpStat('fold_summary_retry_failed')
    return
  }
  // Keep the deterministic tail the directory checkpoint carried: the retry
  // fixes the briefing, it does not drop the standing-agent line with it.
  const standing = standingStateLine(target.draft.entries, target.draft.carriedAgents)
  const body = [summary, '', ...(standing === undefined ? [] : [standing]), ...renderFoldFooter(target.blockId)].join('\n')
  // One node replaces itself: the node count and every other node stay put, so
  // this cannot disturb the ranges anything else is citing.
  session.append(
    'user/message',
    {
      id: `ctxvm-retry-${target.blockId}`,
      role: 'user',
      content: [{ type: 'text', text: body }],
      source: {
        kind: 'ctxvm-checkpoint',
        form: 'notice',
        summary: `摘要已补全（${target.draft.nodeCount} 条消息${result.truncated === true ? '，截断' : ''}）`,
        blockId: target.blockId,
      },
    },
    { surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq }, sourceEventSeqs: [seq] },
  )
  // The retry bought real tokens; it must appear in the spend ledger too.
  store.bumpStat('fold_sidecar_tokens_est', estimateTokens(transcript) + estimateTokens(text) * 3)
  store.bumpStat('fold_summary_retried')
  deps.log.info(`briefing restored for ${target.blockId}`)
}

/**
 * Emergency path: the provider rejected the request because the context window
 * overflowed. Economy stops mattering here —shrink deterministically, then let
 * the loop retry once. When no fold is possible the error is passed on untouched.
 */
export function installOverflowGuard(ctx: Context, deps: FoldRunnerDeps): () => void {
  const handler = (payload: unknown, next: () => unknown): unknown => {
    const record = payload as { agent?: MaintenanceAgent; failure?: { code?: string }; signal?: AbortSignal }
    const agent = record.agent
    if (agent === undefined || record.failure?.code !== 'CONTEXT_WINDOW_EXCEEDED') return next()
    if (!deps.config.fold.apply) return next()
    if (record.signal?.aborted === true) return next()
    // Deterministic on purpose: this runs inside error recovery, where waiting
    // 15s for a sidecar summary (and paying for it) is worse than the summary
    // being a plain directory.
    const foldTask = (signal: AbortSignal | undefined, overrides?: { tailTurns?: number; retainTokens?: number }): Promise<ReturnType<typeof materializeFold>> =>
      Promise.resolve(foldOnce(deps, agent.session, signal, { force: true, ...(overrides === undefined ? {} : { overrides }) }))
    // `agent/request-error` fires while the agent is still `running`, and
    // `runMaintenance` throws synchronously in that phase —calling it here would
    // break the error-recovery chain itself. The loop is already awaiting this
    // waterfall, so operating on the session directly is safe.
    const attempts = overflowAttempts.get(agent) ?? 0
    if (attempts >= 2) {
      deps.log.debug('overflow guard already retried twice; passing the error on')
      return next()
    }
    // Progressive fallback: shrink the protected zone until something is foldable.
    const ladder = [
      {},
      { tailTurns: 1, retainTokens: 0 },
      { tailTurns: 0, retainTokens: 0 },
    ]
    const tryLadder = async (index: number): Promise<ReturnType<typeof materializeFold>> => {
      const overrides = ladder[index] ?? {}
      const plan = await foldTask(record.signal, overrides)
      if (plan !== undefined || index + 1 >= ladder.length) return plan
      return tryLadder(index + 1)
    }
    return tryLadder(0)
      .then((plan) => {
        if (plan === undefined) return next()
        // Only a fold that actually happened spends an attempt, so a session that
        // hit the wall twice and recovered can still use the guard later.
        overflowAttempts.set(agent, attempts + 1)
        deps.log.info(`overflow guard folded ${plan.nodeCount} messages after CONTEXT_WINDOW_EXCEEDED`)
        return { kind: 'retry' as const }
      })
      .catch(() => next())
  }
  return ctx.on('agent/request-error' as never, handler as never)
}

/** Structural agent with DSH's exclusive maintenance window. */
interface MaintenanceAgent {
  readonly session: FoldableSession
  runMaintenance?<T>(task: (signal: AbortSignal) => Promise<T>): Promise<T>
}

/** Mount the runner. Returns the disposer. */
export function installFoldRunner(ctx: Context, deps: FoldRunnerDeps): () => void {
  return ctx.on('agent/status', ({ agent, status }): void => {
    if (status === 'idle') overflowAttempts.delete(agent as object)
    if (status !== 'idle' || !deps.config.fold.apply) return
    const candidate = agent as unknown as MaintenanceAgent
    const run = candidate.runMaintenance
    if (typeof run !== 'function') {
      deps.log.debug('agent has no maintenance window; fold skipped')
      return
    }
    void run
      .call(candidate, async (signal: AbortSignal) => {
        try {
          if (takeSummaryRetry(String(candidate.session.id))) {
            await retryBriefing(deps, candidate.session, signal)
          }
          // A briefing prepared during the turn commits with no model call at
          // all; only when there is none does the fold summarise inline.
          const prepared = await consumePendingFold(deps, candidate.session, signal)
          if (prepared !== undefined) return
          await foldOnceAsync(deps, candidate.session, signal)
        } catch (error) {
          deps.log.error('fold failed; the session is unchanged', error)
        }
      })
      .catch(() => {
        // A refused maintenance window (one already running) is not an error.
      })
  })
}

/**
 * Re-exported for tests: the text a fold would hand to the summariser.
 *
 * This is the seam that regressed: it used to return the deterministic
 * directory, and every test asserted on that directory instead of on what the
 * model actually reads.
 */
export function summaryTranscriptOf(source: FoldSource, draft: FoldDraft): string {
  return buildSummaryTranscript(source, draft)
}

/** What a dry summary run produced, with the evidence a prompt edit needs. */
export interface SummaryTestOutcome {
  /** The briefing exactly as the model returned it. */
  text: string
  /** The deterministic appendix appended after it. */
  appendix?: string
  /** Which prompt variant asked for it. */
  variant: string
  /** Size of what the model read. */
  transcriptTokens: number
  /** Size of what it wrote. */
  summaryTokens: number
  /** Size of the appendix this module produced. */
  appendixTokens?: number
  /** Why there is no briefing, when there is none. */
  reason?: string
  checks: CheckResult[]
  verdict: string
  /** Range the transcript came from, for reproducing the run. */
  range?: { startSeq: number; endSeq: number; nodes: number }
}

export interface SummaryTestOptions {
  variant?: string
  /** Constants the model is handed every turn; repeats of these are a failure. */
  envEcho?: string[]
  /** Skip the transaction: default true, and there is no way to commit here. */
  force?: boolean
  /**
   * How long the test may wait for the model, in ms.
   *
   * A fold may not wait: it holds a turn boundary, so 15s is already generous.
   * A test may wait as long as it likes — it commits nothing — and a real 14k
   * token transcript routinely blew straight through the fold's timeout.
   */
  timeoutMs?: number
  /**
   * Output ceiling for the test answer, in tokens.
   *
   * This is not the fold's runway. The runway is a runaway guard sized for a
   * 700 token briefing, and it counts reasoning tokens too, so a prompt that
   * asks for a rich card spends the whole guard thinking and the answer is cut
   * to nothing. A test is measuring the prompt, not protecting a turn boundary.
   */
  maxTokens?: number
  /** Reasoning effort for the test call; omitted means the provider default. */
  reasoningEffort?: string
}

/**
 * Default budget for one test run: the same minute a fold gets.
 *
 * A test and a fold should fail at the same point, or the test stops predicting
 * the thing it exists to predict.
 */
export const SUMMARY_TEST_TIMEOUT_MS = SIDECAR_TIMEOUT_MS

/**
 * Output ceiling for a test answer.
 *
 * Deliberately far above the production runway: the runway exists to stop a
 * runaway generation inside a turn boundary, while a test is trying to find out
 * how good the prompt can get. Reasoning tokens count against this ceiling on
 * this provider, and a rich prompt spends thousands of them before writing the
 * first word.
 */
export const SUMMARY_TEST_MAX_TOKENS = 64_000

/** One dry LOD1 fold: the card it would write, and what it would cost. */
export interface Lod1PreviewOutcome {
  text: string
  stats: Lod1Stats
  range: { startSeq: number; endSeq: number; nodes: number }
}

/**
 * Render the deterministic fold for the current range without committing it.
 *
 * The card, the stats and the range come from the same planning pass a real fold
 * uses, so the numbers a preview reports are the numbers the fold would produce.
 * Nothing is written: no surface event, no archive, no counter.
 */
export function previewLod1(deps: FoldRunnerDeps, session: FoldableSession): Lod1PreviewOutcome | undefined {
  const prepared = prepare(deps, session, true, undefined, false)
  if (prepared === undefined) return undefined
  const card = buildLod1Card(session, prepared.draft)
  return { ...card, range: { startSeq: prepared.draft.startSeq, endSeq: prepared.draft.endSeq, nodes: prepared.draft.nodeCount } }
}

/**
 * The fold minus the fold: build the same transcript a real fold would send,
 * ask the model, and judge the answer — without projecting, archiving, writing
 * the surface or touching any counter.
 *
 * The point is the prompt, not the plumbing. A briefing is one paid call whose
 * output every later turn reads, so the only way to tune its instruction is to
 * run the real model on the real transcript and hold the answer to a contract.
 * Nothing here is a fold: the session is unchanged whatever comes back.
 */
export async function summariseOnly(
  deps: FoldRunnerDeps,
  session: FoldableSession,
  options?: SummaryTestOptions,
): Promise<SummaryTestOutcome> {
  const variant = resolveAnyVariant(options?.variant)
  const context = session.requestContext?.()
  const llm = deps.getLlm?.() ?? deps.llm
  const prepared = prepare(deps, session, options?.force !== false, undefined, true)
  const empty = (reason: string): SummaryTestOutcome => ({
    text: '',
    variant: variant.id,
    transcriptTokens: 0,
    summaryTokens: 0,
    reason,
    checks: [],
    verdict: 'SKIP',
  })
  if (prepared === undefined) return empty('nothing to fold: no settled range is currently foldable')
  // Prose only: the measured content of a range after reasoning, tool results,
  // tool arguments and injected reminders are dropped. A real 226k token range
  // is ~17k tokens of prose, which is one request and loses nothing that was
  // said.
  const transcript = buildProseTranscript(session, prepared.draft)
  const transcriptTokens = estimateTokens(transcript)
  if (llm === undefined) return { ...empty('no llm route: the host exposes no model to summarise with'), transcriptTokens }

  const request = buildFoldSummaryOptions({
    provider: String(context?.provider),
    model: String(context?.model),
    digest: transcript,
    maxTokens: options?.maxTokens ?? SUMMARY_TEST_MAX_TOKENS,
    sessionId: String(session.id),
    instruction: variant.instruction(),
    ...(options?.reasoningEffort === undefined ? {} : { reasoningEffort: options.reasoningEffort }),
  })
  const started = Date.now()
  const limitMs = options?.timeoutMs ?? SUMMARY_TEST_TIMEOUT_MS
  const result = await runSidecar(llm as SidecarLlm, request, limitMs, undefined)
  const text = result.ok ? result.text.trim() : ''
  if (text.length === 0) {
    // A timeout is the one failure that must be loud: the same input produced a
    // briefing in a copy of this run, so silence would look like a bad prompt
    // rather than a deadline that is too short for the range.
    const reason =
      result.reason === 'timeout'
        ? `timeout after ${Math.round(limitMs / 1_000)}s on a ${transcriptTokens} token transcript — a real fold would fall back to a directory and its receipt would read "AI 摘要失败：timeout"`
        : (result.reason ?? 'empty summary')
    return {
      ...empty(reason),
      transcriptTokens,
      range: { startSeq: prepared.draft.startSeq, endSeq: prepared.draft.endSeq, nodes: prepared.draft.nodeCount },
    }
  }
  // The commands are not the model's job: they are rebuilt from the event log
  // and appended verbatim, so a briefing can never paraphrase a command wrong.
  const appendix = renderToolAppendix({
    signatures: toolSignatures(session, prepared.draft),
    errors: toolErrors(session, prepared.draft),
  })
  const card = appendix.length === 0 ? text : `${text}\n\n${appendix}`
  // The model is judged on what it wrote; the appendix only counts for coverage,
  // because a fact that survived in our own verbatim list did survive.
  const checks = checkSummary(text, {
    sections: variant.sections,
    hardCapTokens: variant.hardCapTokens,
    transcript,
    card,
    ...(options?.envEcho === undefined ? {} : { envEcho: options.envEcho }),
  })
  deps.log.debug(`summary test ${variant.id}: ${verdict(checks)} in ${Date.now() - started}ms`)
  return {
    text: card,
    ...(appendix.length === 0 ? {} : { appendix }),
    variant: variant.id,
    transcriptTokens,
    summaryTokens: estimateTokens(text),
    appendixTokens: estimateTokens(appendix),
    checks,
    verdict: verdict(checks),
    range: { startSeq: prepared.draft.startSeq, endSeq: prepared.draft.endSeq, nodes: prepared.draft.nodeCount },
  }
}
