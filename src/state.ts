/**
 * In-process per-session state.
 *
 * `session/event` is fire-and-forget, so everything here must be O(1) and
 * allocation-light: it runs on the turn path and must never become the reason a
 * turn is slow. Durable data lives in SQLite; this is only the working set.
 */
import { applyUsage, emptyTotals, type UsageReport, type UsageTotals } from './core/usage.ts'
import { estimateTokens } from './core/tokens.ts'

/** One logged event reduced to what the projection needs. */
export interface EventSample {
  seq: number
  type: string
  tokens: number
}

/** Maximum sampled events kept per session; older ones only matter as totals. */
const SAMPLE_CAP = 4096

/** Default number of turn boundaries remembered. */
export const DEFAULT_TURN_CAP = 128

/** Rolling view of one session. */
export class SessionTracker {
  readonly sessionId: string
  usage: UsageTotals = emptyTotals()
  headSeq = 0
  readonly events: EventSample[] = []
  readonly turnStarts: number[] = []
  /** Tokens accumulated before the oldest retained sample. */
  droppedTokens = 0
  /** Sequence of the oldest retained sample. */
  droppedSeq = 0
  /** Latest rendered system prompt; the base of Zone 0. */
  systemText = ''
  /**
   * Tool calls that opened but have not produced a result yet, keyed by callId
   * so a replacement `tool/result` (native pruner, compaction) cannot decrement
   * the count twice.
   */
  private readonly openToolCalls = new Set<string>()
  private readonly turnCap: number

  constructor(sessionId: string, turnCap = DEFAULT_TURN_CAP) {
    this.sessionId = sessionId
    // Never fewer boundaries than the protected tail needs, or a large
    // `zone.tailTurns` would make the boundary fall off the back of the ring.
    this.turnCap = Math.max(8, Math.floor(turnCap))
  }

  /** Whether an unfinished tool call exists; folding across one is illegal. */
  get hasOpenToolCall(): boolean {
    return this.openToolCalls.size > 0
  }

  /** Fold one observed event into the rolling state. */
  observe(seq: number, type: string, text: string, usage?: UsageReport, contextWindow?: number, callId?: string): void {
    this.headSeq = Math.max(this.headSeq, seq)
    if (type === 'system/message' && text.length > 0) this.systemText = text
    if (type === 'tool/call' && callId !== undefined) this.openToolCalls.add(callId)
    else if (type === 'tool/result' && callId !== undefined) this.openToolCalls.delete(callId)
    if (usage !== undefined) this.usage = applyUsage(this.usage, usage, contextWindow)
    else if (contextWindow !== undefined && this.usage.contextWindow !== contextWindow) {
      this.usage = { ...this.usage, contextWindow }
    }
    if (type === 'turn/start') {
      this.turnStarts.push(seq)
      if (this.turnStarts.length > this.turnCap) this.turnStarts.shift()
    }
    // The system prompt is counted once, as Zone 0. Sampling it again as a hot
    // event would double-count it and inflate the foldable region.
    if (type === 'system/message') return
    const tokens = text.length === 0 ? 0 : estimateTokens(text)
    this.events.push({ seq, type, tokens })
    if (this.events.length > SAMPLE_CAP) {
      const dropped = this.events.splice(0, this.events.length - SAMPLE_CAP)
      for (const sample of dropped) this.droppedTokens += sample.tokens
      this.droppedSeq = this.events[0]?.seq ?? seq
    }
  }

  /** Estimated tokens in the sampled window. */
  get sampleTokens(): number {
    let total = this.droppedTokens
    for (const sample of this.events) total += sample.tokens
    return total
  }

  /**
   * Split samples at a sequence boundary.
   * @returns tokens before and after the boundary.
   */
  splitAt(seq: number): { before: number; after: number } {
    let before = this.droppedTokens
    let after = 0
    for (const sample of this.events) {
      if (sample.seq < seq) before += sample.tokens
      else after += sample.tokens
    }
    return { before, after }
  }
}

/** Tracker keyed by session id. */
export class TrackerRegistry {
  private readonly trackers = new Map<string, SessionTracker>()
  private readonly turnCap: number

  constructor(turnCap = DEFAULT_TURN_CAP) {
    this.turnCap = turnCap
  }

  /** Get or create one session's tracker. */
  get(sessionId: string): SessionTracker {
    const existing = this.trackers.get(sessionId)
    if (existing !== undefined) return existing
    const tracker = new SessionTracker(sessionId, this.turnCap)
    this.trackers.set(sessionId, tracker)
    return tracker
  }

  /** Peek without creating. */
  peek(sessionId: string): SessionTracker | undefined {
    return this.trackers.get(sessionId)
  }

  /** Forget one session. */
  delete(sessionId: string): void {
    this.trackers.delete(sessionId)
  }

  /** Forget everything. */
  clear(): void {
    this.trackers.clear()
  }

  /** Number of tracked sessions. */
  get size(): number {
    return this.trackers.size
  }
}
