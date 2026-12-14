/**
 * `ctx_lod1_preview` — render the deterministic fold and report what it costs.
 *
 * The point of LOD1 is a claim that has to be measured, not argued: that keeping
 * every word either side said, plus a deterministic index of what was done,
 * removes ~90% of a range at zero model cost. A preview makes that claim
 * falsifiable in one call and on the real session, before anything is committed.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { FoldRunnerDeps } from './fold-runner.ts'
import { previewLod1 } from './fold-runner.ts'

export const PARAMETERS: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: [],
  properties: {
    head: { type: 'number', description: 'Characters of the card head to show. Default 1200.' },
    tail: { type: 'number', description: 'Characters of the card tail to show. Default 600.' },
  },
}

const OUTPUT_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['kind', 'text'],
  properties: { kind: { type: 'string' }, text: { type: 'string' } },
}

const DESCRIPTION = `Render the deterministic LOD1 fold for the settled range, without folding.

LOD1 keeps every user and assistant message verbatim, adds one inline anchor line per turn that changed state, deduplicates read-only exploration into a manifest, and replaces each image with a placeholder carrying its attachment id. Reasoning, tool results and injected reminders are dropped — they stay in the harness log and come back through ctx_recall(seq).

Reports the compression actually achieved, the card's token cost, and how many images and operations it captured. Nothing is committed: no surface write, no archive, no counters.`

/** Render the report: numbers first, then enough of the card to judge it. */
function report(outcome: NonNullable<ReturnType<typeof previewLod1>>, head: number, tail: number): string {
  const { stats, range, text } = outcome
  const pct = stats.ratio === 0 ? '0%' : `${(stats.ratio * 100).toFixed(1)}%`
  const lines = [
    `range seq ${range.startSeq}..${range.endSeq} (${range.nodes} nodes)`,
    `card ${stats.cardTokens} tok · raw ${stats.rawTokens} tok · ratio ${pct}`,
    `blocks: ${stats.userBlocks} user + ${stats.assistantBlocks} assistant · ops lines ${stats.opsLines} · manifest ${stats.manifestLines} · images ${stats.images} · superseded reads ${stats.supersededReads}`,
    '',
    text.slice(0, head),
    text.length > head + tail ? `\n… (${text.length - head - tail} chars omitted) …\n` : '',
    text.slice(Math.max(head, text.length - tail)),
  ]
  return lines.filter((line) => line !== '').join('\n')
}

/** Mount the tool; returns its disposer. */
export function installLod1PreviewTool(ctx: Context, deps: FoldRunnerDeps): () => void {
  const tools = ctx.get('tools')
  if (tools === undefined) return () => {}
  return tools.register({
    name: 'ctx_lod1_preview',
    description: DESCRIPTION,
    parameters: PARAMETERS,
    output: {
      schema: OUTPUT_SCHEMA,
      render: (_args: unknown, value: unknown) => {
        const result = value as { kind: string; text: string }
        return [{ type: 'text', text: `${result.kind}\n${result.text}` }]
      },
    },
    execute: async (args: unknown, exec: { agent?: { session?: unknown } }): Promise<{ kind: string; text: string }> => {
      const session = exec.agent?.session
      if (session === undefined) throw new Error('ctx_lod1_preview requires an owning agent session')
      const options = (args ?? {}) as { head?: number; tail?: number }
      const outcome = previewLod1(deps, session as never)
      if (outcome === undefined) {
        return { kind: 'lod1 preview · nothing to fold', text: 'no settled range is currently foldable' }
      }
      return {
        kind: `lod1 preview · ${(outcome.stats.ratio * 100).toFixed(1)}% of raw`,
        text: report(outcome, options.head ?? 1_200, options.tail ?? 600),
      }
    },
  })
}
