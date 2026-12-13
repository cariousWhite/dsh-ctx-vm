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
import { FOLD_SUMMARY_INSTRUCTION, SIDECAR_TIMEOUT_MS, buildFoldSummaryOptions, runSidecar } from '../core/sidecar.ts'
import { estimateTokens } from '../core/tokens.ts'
import { buildSummaryTranscript } from '../core/transcript.ts'
import { capSummaryPriority, mergeSummarySections } from '../core/checkpoint.ts'
import { captureBaseline, commitFold, materializeFold, planFoldDraft, type FoldDraft, type FoldSource } from '../core/fold.ts'
import { evaluateGate, baseHeavy, effectiveResidualTurns } from '../core/gate.ts'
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
  append(type: string, data: unknown, meta: unknown): unknown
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

/** Everything decided before a byte is written. */
interface Prepared {
  store: ReturnType<StoreRegistry['get']>
  baseline: ReturnType<typeof captureBaseline>
  projection: ReturnType<typeof projectSession>
  draft: NonNullable<ReturnType<typeof planFoldDraft>>
  evaluation: ReturnType<typeof evaluateReplace>
  totalTokens: number
  tracker: ReturnType<TrackerRegistry['get']>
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
): Prepared | undefined {
  const store = deps.registry.get(String(session.id))
  const baseline = captureBaseline(session)
  const tracker = deps.trackers.get(String(session.id))
  const contextWindow = session.requestContext?.()?.contextWindow ?? tracker.usage.contextWindow
  const ceiling = rotCeiling(contextWindow, deps.config.cadoc.contextWindowRatio, deps.config.cadoc.absoluteRotCap)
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
  if (draft === undefined) return undefined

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
    store.bumpStat('folds_skipped_invalid')
    deps.log.debug(`fold skipped: ${evaluation.rejectReason ?? 'invalid range'}`)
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
      store.bumpStat('folds_declined')
      deps.log.debug(`fold declined (${verdict.reason}); net=${Math.round(verdict.netBenefit)}`)
      deps.diag?.(
        `fold declined sid=${session.id.slice(0, 8)} reason=${verdict.reason} total=${totalTokens} events=${projectedTokens} overhead=${overheadTokens} saved=${Math.round(evaluation.savedTokensPerTurn)} suffix=${Math.round(evaluation.bustedSuffixTokens)} ceiling=${Math.round(ceiling)}${baseNote} minBatch=${deps.config.cadoc.minBatchTokens} net=${Math.round(verdict.netBenefit)}`,
      )
      return undefined
    }
  } else {
    store.bumpStat('folds_forced')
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
function applyPlan(
  deps: FoldRunnerDeps,
  session: FoldableSession,
  prepared: Prepared,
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

  const result = commitFold(session, plan, baseline, signal)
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
  let costTokens = 0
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

  if (prepared.summarySkipReason === 'small') {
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
        // A runaway guard, not a budget: the instruction asks for 400-700
        // tokens, and a thinking model burns part of this on reasoning.
        maxTokens: 4_000,
        sessionId: String(session.id),
      })
      const result = await runSidecar(llm as SidecarLlm, request, SIDECAR_TIMEOUT_MS, signal)
      const text = result.ok ? result.text.trim() : ''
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
    summary === undefined ? (summaryUnavailable === undefined ? undefined : { summaryUnavailable }) : { summary },
  )
  // Folding is a bulk writer too: with objectify off it is the only one, so a cap
  // enforced solely in the tool seam would never apply to it.
  prepared.store.gc(deps.config.store)
  if (plan === undefined) {
    prepared.store.bumpStat('folds_skipped_archive')
    return undefined
  }
  return applyPlan(deps, session, prepared, plan, signal, costTokens)
}

/** Per-agent overflow retries, so a fold that is still too small cannot loop. */
const overflowAttempts = new WeakMap<object, number>()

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
