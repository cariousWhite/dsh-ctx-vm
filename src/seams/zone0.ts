/**
 * Zone 0: a short, static protocol note appended to the assembled system
 * prompt.
 *
 * Deliberately NOT `complete: true` — that flag replaces the whole prompt and
 * would collide with the harness's own sections. The note is constant text, so
 * the rendered Zone 0 stays byte-identical for the whole session; the snapshot
 * hashes it to prove that.
 */
import type { Context } from '@deepseek-ai/cordis'
import { sha256Hex } from '../core/hash.ts'
import { diagLine } from '../diag.ts'
import type { Logger } from '../log.ts'

/** Stable section name; a duplicate registration would throw. */
export const PROTOCOL_SECTION = 'ctx-vm:protocol'

/** Late slot: after the tool descriptions, before SDK and deliverables. */
export const PROTOCOL_ORDER = 3150

/** The exact text injected into Zone 0. No dates, no counters, no ids. */
export const PROTOCOL_NOTE = `## Archived tool output (ctx-vm)
Bulky tool output is archived verbatim and replaced inline by a compact card: it
quotes the head, the tail, error-like lines and a JSON shape, and names an
\`obj:<hash>\` handle. Nothing is lost — the full bytes stay retrievable.
- Exact original: \`ctx_recall({ id: "obj:<hash>" })\`, paged with \`offset\`/\`limit\`.
- Unknown handle: \`ctx_recall({ query: "symbol or path" })\` searches every
  archived output and frozen block.
- A one-line "unchanged" note instead of a file means those bytes are already
  above in this conversation; it is not an error and needs no retry.
- Frozen ledger blocks are immutable history. Never ask to expand them in place —
  quote from the archive with \`ctx_recall({ id })\` or search it with
  \`ctx_recall({ query })\`.
- A card shows only its head, its tail and error-like lines. Anything inside
  \`… N lines omitted …\` was never in this conversation: before stating a detail
  the card does not literally print — a path, a constant, a line number, an exact
  error — call \`ctx_recall\` instead of guessing.`

/** Hash used by the stability test and by `/ctx-vm`. */
export function protocolHash(): string {
  return sha256Hex(PROTOCOL_NOTE)
}

/** Mount the section; returns the disposer. */
export function installZone0(ctx: Context, log: Logger, dir?: string): () => void {
  const systemPrompt = ctx.get('systemPrompt')
  if (systemPrompt === undefined) {
    log.info('systemPrompt service unavailable; Zone 0 note skipped')
    if (dir !== undefined) diagLine(dir, 'zone0: systemPrompt service unavailable')
    return () => {}
  }
  if (dir !== undefined && log.enabled('debug')) {
    // Debug only: this fires on every single assembly, and a synchronous append
    // on that path would cost more than the note it proves. Turn on `logging:
    // debug` when a silent registration failure is the thing being chased.
    try {
      const probe = async (assembly: { sections?: Array<{ name?: string }> }, _context: unknown, next: () => Promise<unknown>): Promise<unknown> => {
        try {
          const names = (assembly.sections ?? []).map((section) => section.name ?? '?').join(',')
          diagLine(dir, `assemble sections=[${names}]`)
        } catch {
          // Diagnostics only.
        }
        return next()
      }
      ctx.on('system-prompt/assemble', probe as never)
    } catch (error) {
      diagLine(dir, `assemble probe failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  const dispose = systemPrompt.section({ name: PROTOCOL_SECTION, order: PROTOCOL_ORDER, text: PROTOCOL_NOTE, interpolate: false })
  if (dir !== undefined) diagLine(dir, `zone0: registered order=${PROTOCOL_ORDER} chars=${PROTOCOL_NOTE.length} dispose=${typeof dispose}`)
  return dispose
}
