/**
 * Feed the rolling per-session state from the append feed.
 *
 * `session/event` listeners are not awaited, so a slow or throwing observer
 * cannot delay or fail a turn. Everything here stays inside a try/catch and
 * does constant work per event.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { UsageReport } from '../core/usage.ts'
import type { Logger } from '../log.ts'
import type { TrackerRegistry } from '../state.ts'

/** Flatten a message content value into plain text. */
export function contentText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    const candidate = block as { type?: string; text?: unknown }
    if (candidate.type === 'text' && typeof candidate.text === 'string') parts.push(candidate.text)
  }
  return parts.join('\n')
}

/** Approximate the model-visible text of one event. */
export function eventText(event: SessionEvent): string {
  const data = event.data as unknown
  if (data === null || typeof data !== 'object') return ''
  const record = data as Record<string, unknown>
  const message = record['message']
  if (message !== null && typeof message === 'object') {
    return contentText((message as { content?: unknown }).content)
  }
  if (record['role'] !== undefined) return contentText(record['content'])
  if (event.type === 'tool/call') {
    const args = record['arguments']
    try {
      return typeof args === 'string' ? args : JSON.stringify(args ?? '')
    } catch {
      return ''
    }
  }
  return ''
}

/**
 * Extract the tool-call identity of one event.
 *
 * The two events do not agree on where it lives (`dsh-session/src/types.ts:369`
 * vs `:383`): `tool/call` carries `data.callId`, while `tool/result` carries
 * `data.message.toolCallId` (with `data.message.source.callId` as the fallback).
 * Reading `data.callId` for both leaves every call permanently "open", which
 * locks the fold gate forever after the first tool call.
 */
export function callIdOf(event: Pick<SessionEvent, 'type' | 'data'>): string | undefined {
  const data = event.data as unknown
  if (data === null || typeof data !== 'object') return undefined
  const record = data as Record<string, unknown>
  if (event.type === 'tool/call') {
    const direct = record['callId']
    return typeof direct === 'string' ? direct : undefined
  }
  if (event.type !== 'tool/result') return undefined
  const message = record['message']
  if (message === null || typeof message !== 'object') return undefined
  const messageRecord = message as Record<string, unknown>
  const direct = messageRecord['toolCallId']
  if (typeof direct === 'string') return direct
  const source = messageRecord['source']
  if (source !== null && typeof source === 'object') {
    const fromSource = (source as Record<string, unknown>)['callId']
    if (typeof fromSource === 'string') return fromSource
  }
  return undefined
}

/** Collaborators for the append feed. */
export interface SessionEventDeps {
  trackers: TrackerRegistry
  log: Logger
}

/** Mount the append-feed observer. */
export function installSessionEvents(ctx: Context, deps: SessionEventDeps): () => void {
  return ctx.on('session/event', (session, event): void => {
    try {
      const tracker = deps.trackers.get(String(session.id))
      const usage = event.type === 'assistant/message' ? ((event.data as { usage?: UsageReport }).usage ?? undefined) : undefined
      const contextWindow = event.type === 'request/context' ? (event.data as { contextWindow?: number }).contextWindow : undefined
      const callId = callIdOf(event)
      tracker.observe(Number(event.seq), event.type, eventText(event), usage, contextWindow, callId)
    } catch (error) {
      deps.log.error('session/event observation failed', error)
    }
  })
}
