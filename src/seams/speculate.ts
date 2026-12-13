/**
 * Mid-turn trigger for speculative folds.
 *
 * The observation point is `session/event`, not `tools/post-execute`: the latter
 * runs *before* the tool result reaches `session.surface.nodes`, and it sits on
 * the tool's critical path. A `session/event` listener sees the surface already
 * settled and cannot slow a tool call down.
 *
 * Two things happen here:
 *
 * 1. **Invalidate.** If anything rewrites the range a briefing is being written
 *    for, the briefing is worthless — drop it and cancel the request instead of
 *    paying for an answer nobody can use.
 * 2. **Probe.** After a tool call or a few tool results, ask the runner whether
 *    a fold is due. The runner re-runs the full gate quietly; this file only
 *    decides how often that is worth doing.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { FoldRunnerDeps } from './fold-runner.ts'
import { startSpeculativeFold } from './fold-runner.ts'
import { abortPending, getPending, hasPending } from '../core/pending.ts'

/** Probe at most once per this many tool results within one turn. */
const PROBE_EVERY_TOOL_RESULTS = 4

interface SurfaceEvent {
  type?: string
  surfaceOp?: unknown
  data?: { message?: { content?: unknown[] } }
}

/** True when the assistant message asked for a tool. */
function hasToolCall(event: SurfaceEvent): boolean {
  const content = event.data?.message?.content
  if (!Array.isArray(content)) return false
  return content.some((block) => block !== null && typeof block === 'object' && (block as { type?: string }).type === 'tool-call')
}

/** The replacement range of a surface-writing event, when it is one. */
function replacedRange(event: SurfaceEvent): { startSeq: number; endSeq: number } | undefined {
  const op = event.surfaceOp
  if (op === null || typeof op !== 'object') return undefined
  const record = op as { op?: string; startSeq?: number; endSeq?: number }
  if (record.op !== 'replace' || typeof record.startSeq !== 'number' || typeof record.endSeq !== 'number') return undefined
  return { startSeq: record.startSeq, endSeq: record.endSeq }
}

/** Mount the speculative seam. Returns the disposer. */
export function installSpeculativeFolds(ctx: Context, deps: FoldRunnerDeps): () => void {
  const toolResults = new WeakMap<object, number>()
  return ctx.on('session/event', (session, event): void => {
    if (!deps.config.fold.apply) return
    const surfaceEvent = event as unknown as SurfaceEvent
    const id = String(session.id)

    const rewritten = replacedRange(surfaceEvent)
    if (rewritten !== undefined) {
      const entry = getPending(id)
      if (entry !== undefined && rewritten.startSeq <= entry.draft.endSeq && rewritten.endSeq >= entry.draft.startSeq) {
        if (abortPending(id, 'range rewritten')) deps.log.info('speculative briefing dropped: its range was rewritten')
      }
      return
    }

    if (hasPending(id)) return
    const isToolResult = surfaceEvent.type === 'tool/result'
    const isToolCall = surfaceEvent.type === 'assistant/message' && hasToolCall(surfaceEvent)
    if (!isToolCall && !isToolResult) return

    const since = (toolResults.get(session) ?? 0) + (isToolResult ? 1 : 0)
    if (!isToolCall && since < PROBE_EVERY_TOOL_RESULTS) {
      toolResults.set(session, since)
      return
    }
    toolResults.set(session, 0)
    void startSpeculativeFold(deps, session as unknown as Parameters<typeof startSpeculativeFold>[1]).catch((error: unknown) => {
      deps.log.debug(`speculative fold probe failed: ${error instanceof Error ? error.message : String(error)}`)
    })
  })
}
