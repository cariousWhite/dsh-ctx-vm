/**
 * `ctx_summary_test` — run the summariser without folding anything.
 *
 * A fold is two things: a paid model call that writes a briefing, and a surface
 * rewrite that commits it. Only the first is a question worth iterating on, and
 * iterating through real folds is expensive in every direction — each attempt
 * rewrites the transcript, burns a real range of history, and cannot be repeated
 * on the same input.
 *
 * So this tool stops one step short: same transcript, same model, same sidecar,
 * then a mechanical verdict instead of a commit. Nothing lands, nothing is
 * archived, no counter moves, and the session is unchanged whatever comes back.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { FoldRunnerDeps } from './fold-runner.ts'
import { summariseOnly } from './fold-runner.ts'
import { availableVariants } from '../core/prompt-files.ts'

export const PARAMETERS: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: [],
  properties: {
    variant: {
      type: 'string',
      description: 'Variant id from prompts/*.md (or the compiled fallbacks). Defaults to the first file.',
    },
    env: {
      type: 'array',
      items: { type: 'string' },
      description: 'Constants the model is handed every turn (working directory, time zone, GUI URL). A card that repeats one fails the env-echo check.',
    },
    timeoutMs: {
      type: 'number',
      description: 'How long to wait for the model. Default 180000; the fold itself only waits 15000.',
    },
    maxTokens: {
      type: 'number',
      description: 'Output ceiling for the test answer, default 64000. The production runway (8000) counts reasoning tokens and starves a rich briefing.',
    },
    reasoningEffort: {
      type: 'string',
      description: 'Reasoning effort for the test call: low, medium, high or max. Omit for the provider default.',
    },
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

const DESCRIPTION = `Write a fold briefing without folding anything.

Runs the real summariser on the real transcript of the range a fold would take, then judges the answer against the prompt's own contract: section list and order, token ceiling, whether the main line survived, filler phrases, per-turn constants repeated back, anchor density, volatile facts without a date, and which high-risk anchors from the transcript went missing.

The prompt comes from prompts/*.md, read on every call: editing a file is the whole iteration loop, no rebuild and no restart.

Nothing is committed: no surface write, no archive, no counters, no change to the session. The same call can be repeated on the same input to compare prompt variants.`

/** Render one report. */
function report(outcome: Awaited<ReturnType<typeof summariseOnly>>): string {
  const head = [
    `variant ${outcome.variant} · ${outcome.verdict}`,
    `transcript ${outcome.transcriptTokens} tok (prose only) -> briefing ${outcome.summaryTokens} tok`
      + (outcome.appendixTokens === undefined ? '' : ` + appendix ${outcome.appendixTokens} tok (deterministic)`),
    outcome.range === undefined ? undefined : `range seq ${outcome.range.startSeq}..${outcome.range.endSeq} (${outcome.range.nodes} nodes)`,
    outcome.reason === undefined ? undefined : `no briefing: ${outcome.reason}`,
  ].filter((line) => line !== undefined)
  const checks = outcome.checks.map((check) => `${check.ok ? 'ok  ' : 'FAIL'} ${check.id.padEnd(9)} ${check.detail}`)
  return [
    ...head,
    '',
    ...checks,
    '',
    outcome.text.length === 0 ? '(no text)' : outcome.text,
  ].join('\n')
}

/** Mount the tool; returns its disposer. */
export function installSummaryTestTool(ctx: Context, deps: FoldRunnerDeps): () => void {
  const tools = ctx.get('tools')
  if (tools === undefined) {
    deps.log.info('tools service unavailable; ctx_summary_test not registered')
    return () => {}
  }
  return tools.register({
    name: 'ctx_summary_test',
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
      if (session === undefined) throw new Error('ctx_summary_test requires an owning agent session')
      const options = (args ?? {}) as { variant?: string; env?: string[]; timeoutMs?: number; maxTokens?: number; reasoningEffort?: string }
      const outcome = await summariseOnly(deps, session as never, {
        ...(options.variant === undefined ? {} : { variant: options.variant }),
        ...(options.env === undefined ? {} : { envEcho: options.env }),
        ...(typeof options.timeoutMs === 'number' ? { timeoutMs: options.timeoutMs } : {}),
        ...(typeof options.maxTokens === 'number' ? { maxTokens: options.maxTokens } : {}),
        ...(typeof options.reasoningEffort === 'string' ? { reasoningEffort: options.reasoningEffort } : {}),
      })
      return { kind: `summary test · ${outcome.verdict}`, text: report(outcome) }
    },
  })
}
