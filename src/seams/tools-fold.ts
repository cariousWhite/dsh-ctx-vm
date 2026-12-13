/**
 * `ctx_fold` — run one fold on demand.
 *
 * The automatic trigger is a threshold, and a threshold is a bad way to test:
 * you cannot ask it a question, you cannot reproduce a report, and a user who
 * thinks folding is broken has no way to tell "not yet worth it" from "broken".
 * This tool runs the same prepare → materialise → commit path with a caller.
 *
 * It never writes the surface during a turn. A manual fold computes the plan and
 * the briefing immediately and queues them for the same idle window the
 * automatic path uses, so the invariant "folds land between turns" holds for
 * every entry point.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { FoldRunnerDeps } from './fold-runner.ts'
import { runFoldTool } from './fold-runner.ts'

export const PARAMETERS: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: [],
  properties: {
    dryRun: { type: 'boolean', description: 'Only report what a fold would do: no model call, no surface write.' },
    force: { type: 'boolean', description: 'Skip the economic gate. The range must still be archivable and atomic.' },
    summarise: { type: 'boolean', description: 'Write the AI briefing now, default true. false commits a plain directory.' },
  },
}

const OUTPUT_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['kind', 'text'],
  properties: {
    kind: { type: 'string' },
    text: { type: 'string' },
  },
}

const DESCRIPTION = `Fold the settled part of this conversation now.

The fold itself is deferred to the end of the current turn (a surface write mid-turn is never safe), but the expensive part — the AI briefing — is generated immediately, so the fold lands with no latency.

Parameters: dryRun reports the plan without doing anything; force skips the economic gate; summarise=false commits a plain directory.

When the fold is rejected, the answer says which condition failed and by how much.`

/** Mount the tool; returns its disposer. */
export function installFoldTool(ctx: Context, deps: FoldRunnerDeps): () => void {
  const tools = ctx.get('tools')
  if (tools === undefined) {
    deps.log.info('tools service unavailable; ctx_fold not registered')
    return () => {}
  }
  return tools.register({
    name: 'ctx_fold',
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
      if (session === undefined) throw new Error('ctx_fold requires an owning agent session')
      const options = (args ?? {}) as { dryRun?: boolean; force?: boolean; summarise?: boolean }
      const outcome = await runFoldTool(deps, session as never, options)
      return { kind: outcome.queued ? 'fold queued' : 'fold plan', text: outcome.text }
    },
  })
}
