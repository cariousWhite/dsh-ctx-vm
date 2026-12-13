/**
 * Speculative folds: the briefing is written while the turn is still running,
 * and committed the moment the turn ends.
 *
 * The invariant that makes this safe is structural, not lucky: a fold only ever
 * covers settled history (Zone 2), the protected tail is never part of it, and
 * the surface is append-only. A range pinned mid-turn is therefore still
 * byte-identical when the turn ends — which is why nothing computed here can go
 * stale, and why the commit needs only a range check rather than a whole-surface
 * one.
 *
 * One entry per session. The state machine is deliberately small:
 *
 *   running --finish--> ready --commit--> (removed)
 *      |                  |
 *      +----fail---------> failed --commit directory--> (removed, retry target kept)
 */
import type { FoldDraft } from './fold.ts'

/** Where a speculative fold is in its life cycle. */
export type PendingState = 'running' | 'ready' | 'failed'

/** One in-flight or ready briefing. */
export interface PendingFold {
  readonly sessionId: string
  /** True when a human asked for this fold: the last re-check must not veto it. */
  readonly forced: boolean
  draft: FoldDraft
  state: PendingState
  summary?: string
  /** True when the model hit the output cap before finishing the briefing. */
  truncated?: boolean
  reason?: string
  /** Token-equivalent cost, booked when the sidecar answered, not when committed. */
  costTokens: number
  /** Aborts the *request*; only invalidation and disposal use this. */
  controller: AbortController
  /** Resolves when the state leaves `running`. */
  settled: Promise<void>
  settle(): void
  readonly createdAt: number
}

/** A checkpoint that carries a directory, so a summary retry has something to fix. */
export interface RetryTarget {
  /** The block the directory-only checkpoint cites; its node is found by this. */
  blockId: string
  draft: FoldDraft
}

const pending = new Map<string, PendingFold>()
const retryTargets = new Map<string, RetryTarget>()
const retryRequests = new Map<string, string>()
const failures = new Map<string, string>()

/** Create the entry for a session; refuses when one already exists. */
export function beginPending(sessionId: string, draft: FoldDraft, forced = false): PendingFold | undefined {
  if (pending.has(sessionId)) return undefined
  let settle: () => void = () => {}
  const settled = new Promise<void>((resolve) => {
    settle = resolve
  })
  const entry: PendingFold = {
    sessionId,
    forced,
    draft,
    state: 'running',
    costTokens: 0,
    controller: new AbortController(),
    settled,
    settle,
    createdAt: Date.now(),
  }
  pending.set(sessionId, entry)
  retryTargets.delete(sessionId)
  return entry
}

/** The entry for this session, if any. */
export function getPending(sessionId: string): PendingFold | undefined {
  return pending.get(sessionId)
}

/** True while a briefing exists in any state. */
export function hasPending(sessionId: string): boolean {
  return pending.has(sessionId)
}

/** Mark the briefing ready to commit. */
export function finishPending(entry: PendingFold, summary: string, costTokens: number, truncated = false): void {
  entry.summary = summary
  entry.truncated = truncated
  entry.costTokens = costTokens
  entry.state = 'ready'
  entry.settle()
}

/** Mark the briefing failed; the fold will commit the directory instead. */
export function failPending(entry: PendingFold, reason: string): void {
  entry.reason = reason
  entry.state = 'failed'
  // The turn-end fold still runs, and it needs to say *why* it has no briefing.
  failures.set(entry.sessionId, reason)
  entry.settle()
}

/** Take the reason a briefing failed, if one is pending for this session. */
export function takeFailure(sessionId: string): string | undefined {
  const reason = failures.get(sessionId)
  if (reason !== undefined) failures.delete(sessionId)
  return reason
}

/** Drop the entry without committing it. */
export function clearPending(sessionId: string): void {
  pending.delete(sessionId)
}

/** Invalidate: stop the request and forget the entry (a rewrite touched the range). */
export function abortPending(sessionId: string, reason: string): boolean {
  const entry = pending.get(sessionId)
  if (entry === undefined) return false
  entry.reason = reason
  entry.controller.abort()
  pending.delete(sessionId)
  return true
}

/** Remember the range a directory-only checkpoint covers, so a retry can fix it. */
export function setRetryTarget(sessionId: string, target: RetryTarget): void {
  retryTargets.set(sessionId, target)
}

/** The retry target, if this session has one. */
export function getRetryTarget(sessionId: string): RetryTarget | undefined {
  return retryTargets.get(sessionId)
}

/** Queue a retry; the maintenance window performs it. */
export function requestSummaryRetry(sessionId: string): boolean {
  if (!retryTargets.has(sessionId)) return false
  retryRequests.set(sessionId, 'queued')
  return true
}

/** Take the queued retry, if any. */
export function takeSummaryRetry(sessionId: string): boolean {
  if (!retryRequests.has(sessionId)) return false
  retryRequests.delete(sessionId)
  return true
}

/** Observable state for `ctx_recall({ status: true })`. */
export function pendingState(sessionId: string): { state?: PendingState; retryReady: boolean; retryQueued: boolean } {
  const entry = pending.get(sessionId)
  return {
    ...(entry === undefined ? {} : { state: entry.state }),
    retryReady: retryTargets.has(sessionId),
    retryQueued: retryRequests.has(sessionId),
  }
}

/** Test helper. */
export function resetPending(): void {
  pending.clear()
  retryTargets.clear()
  retryRequests.clear()
}
