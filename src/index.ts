/**
 * dsh-ctx-vm — virtual context memory for DeepSeek Harness.
 *
 * M1 ships the lossless archive, the entry defence (repeat-read interception and
 * birth-point externalization), the fixed 4-zone projection skeleton and a
 * dry-run fold planner. Nothing here writes to the session log; the only
 * standard event this plugin may ever append is a `user/message` carrying a
 * `surfaceOp` replacement, and that arrives in M2 behind the economy gate.
 */
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { Config, liveConfig, type CtxVmConfig } from './config.ts'
import { resolveArchiveDir, StoreRegistry } from './core/store.ts'
import { rotCeiling } from './core/usage.ts'
import { diagLine } from './diag.ts'
import { Logger } from './log.ts'
import { installEntryDefence } from './seams/post-execute.ts'
import { installFoldDryRun } from './seams/fold-dryrun.ts'
import { installFoldRunner, installOverflowGuard } from './seams/fold-runner.ts'
import { installSpeculativeFolds } from './seams/speculate.ts'
import { abortPending, clearPending } from './core/pending.ts'
import { installSessionEvents } from './seams/session-events.ts'
import { installRecallTool } from './seams/tools-recall.ts'
import { installFoldTool } from './seams/tools-fold.ts'
import { installSummaryTestTool } from './seams/tools-summary-test.ts'
import { installLodProbeTool } from './seams/tools-lod-probe.ts'
import { installLod1PreviewTool } from './seams/tools-lod1-preview.ts'
import { installZone0 } from './seams/zone0.ts'
import { TrackerRegistry } from './state.ts'

export { Config }
export const name = 'dsh-ctx-vm'

/** No hard service dependency: every seam degrades to a no-op when absent. */
export const inject: string[] = []

/** Build the collaborators once per plugin instance. */
export interface PluginContext {
  config: CtxVmConfig
  log: Logger
  registry: StoreRegistry
  trackers: TrackerRegistry
}

/** Resolve `<DSH_HOME>`, honouring the environment override DSH itself uses. */
export function resolveHome(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env['DSH_HOME']?.trim()
  return configured !== undefined && configured.length > 0 ? configured : join(homedir(), '.dsh')
}

/** Run one mount step, containing any failure so the plugin never blocks a session. */
function mount(log: Logger, label: string, step: () => void): void {
  try {
    step()
  } catch (error) {
    log.error(`${label} unavailable; continuing without it`, error)
  }
}

/** Cordis entry point. */
export function apply(ctx: Context, rawConfig: CtxVmConfig): void {
  // Every `.volatile()` field is read through `get()` at access time, so a
  // settings change takes effect without a restart and without touching the
  // 32 read sites.
  const config = liveConfig(rawConfig)
  const log = new Logger(() => config.logging)
  if (!config.enabled) {
    log.info('disabled by configuration')
    return
  }
  const home = resolveHome()
  const registry = new StoreRegistry(resolveArchiveDir(config.dbDir ?? '', home))
  const trackers = new TrackerRegistry(Math.max(64, config.zone.tailTurns + 4))
  const deps: PluginContext = { config, log, registry, trackers }
  diagLine(registry.directory, `boot fold.apply=${String(config.fold.apply)} protocolNote=${String(config.zone.protocolNote)} minBatch=${config.cadoc.minBatchTokens} dir=${registry.directory}`)
  // Debug-only diagnostic: `describe()` is not a pure read — it advances its
  // revision bookkeeping and can emit `settings/document-updated`. The namespace
  // is now known to be `entry.options.id`, so this only runs when asked for.
  if (config.logging === 'debug') {
    const fiberEntry = (ctx as unknown as { fiber?: { entry?: { id?: string; options?: { id?: string } } } }).fiber?.entry
    ctx.inject(['settings'], (child) => {
      try {
        const settings = (child as unknown as { settings: { describe: (options?: unknown) => Array<{ ns: string }> } }).settings
        const namespaces = settings.describe({ redactSecrets: true }).map((row) => row.ns).join(',')
        diagLine(registry.directory, `settings entry.id=${fiberEntry?.id ?? '-'} options.id=${fiberEntry?.options?.id ?? '-'} namespaces=[${namespaces}]`)
      } catch (error) {
        diagLine(registry.directory, `settings describe failed: ${String(error)}`)
      }
    })
  }

  ctx.effect(() => () => {
    registry.closeAll()
    trackers.clear()
  })

  mount(log, 'session tracking', () => {
    installSessionEvents(ctx, { trackers, log })
  })
  mount(log, 'entry defence', () => {
    installEntryDefence(ctx, {
      config,
      registry,
      log,
      headSeqOf: (sessionId, fallback) => {
        const tracker = trackers.peek(sessionId)
        return tracker === undefined ? fallback : Math.max(tracker.headSeq, fallback)
      },
    })
  })
  mount(log, 'dry-run fold planner', () => {
    installFoldDryRun(ctx, { config, registry, trackers, log })
  })
  // The optional side-chain summary rides the host's own llm service. The
  // resolver is lazy on purpose: the llm plugin may mount after this one, and a
  // one-shot `ctx.get` would silently disable summaries for the whole session.
  const resolveLlm = (): { stream(options: Record<string, unknown>): AsyncIterable<unknown> } | undefined => {
    try {
      const candidate = ctx.get('llm') as { stream?: unknown } | undefined
      if (candidate !== undefined && typeof candidate.stream === 'function') return candidate as { stream(options: Record<string, unknown>): AsyncIterable<unknown> }
    } catch {
      // no llm service in this profile
    }
    return undefined
  }
  mount(log, 'fold runner', () => {
    installFoldRunner(ctx, { config, registry, trackers, log, getLlm: resolveLlm, diag: (text) => diagLine(registry.directory, text) })
    // Emergency path for CONTEXT_WINDOW_EXCEEDED: shrink deterministically and
    // let the loop retry, instead of leaving the turn to fail.
    installOverflowGuard(ctx, { config, registry, trackers, log, diag: (text) => diagLine(registry.directory, text) })
    // The briefing for the next fold is written while the turn is still running,
    // so the fold itself lands at the turn boundary with no model call.
    installSpeculativeFolds(ctx, { config, registry, trackers, log, getLlm: resolveLlm })
  })

  // Zone 0 and ctx_recall depend on services that may mount after this row: the
  // loader's row order is not a load order, so a one-shot `ctx.get()` would
  // silently register nothing. `ctx.inject` activates once the service exists.
  ctx.inject(['systemPrompt'], (scope) => {
    if (config.zone.protocolNote === false) {
      diagLine(registry.directory, 'zone0: disabled by config')
      return
    }
    mount(log, 'zone 0 protocol note', () => {
      installZone0(scope, log, registry.directory)
    })
  })
  ctx.inject(['tools'], (scope) => {
    mount(log, 'ctx_recall tool', () => {
      // `config.zone` is the live proxy, not a copy: the settings page can move
      // the protected window without a restart. `configView` reads the same
      // proxy at call time, so `ctx_recall({ status: true })` reports what the
      // running plugin actually sees.
      installRecallTool(scope, {
        registry,
        log,
        zone: config.zone,
        getLlm: resolveLlm,
        configView: () => ({
          tailTurns: config.zone.tailTurns,
          retainTokens: config.zone.retainTokens,
          minBatch: config.cadoc.minBatchTokens,
          cap: config.cadoc.absoluteRotCap,
          // These two decide what ever reaches a card; without them the only way
          // to know whether a profile overrode them was to read the patch file.
          minBytes: config.objectify.minBytes,
          exemptRead: config.objectify.exemptReadMaxBytes,
          foldApply: config.fold.apply,
          logging: config.logging,
        }),
        // Report the split between what the model actually receives and what a
        // fold can steer. Without it a large tool surface looks like a plugin
        // that stopped working.
        promptView: (sessionId: string) => {
          const tracker = trackers.peek(sessionId)
          if (tracker === undefined) return undefined
          return {
            lastPrompt: tracker.usage.lastPromptTokens,
            ceiling: rotCeiling(
              tracker.usage.contextWindow,
              config.cadoc.contextWindowRatio,
              config.cadoc.absoluteRotCap,
            ),
          }
        },
      })
      // The same fold the idle hook runs, with a caller: testing a threshold is
      // impossible, testing a tool is not.
      installFoldTool(scope, {
        config,
        registry,
        trackers,
        log,
        getLlm: resolveLlm,
        diag: (text: string) => diagLine(registry.directory, text),
      })
      // The same summariser, stopped one step short of the fold: the only way to
      // tune a prompt is to run the real model on the real transcript and judge
      // the answer without rewriting a session each time.
      installSummaryTestTool(scope, {
        config,
        registry,
        trackers,
        log,
        getLlm: resolveLlm,
        diag: (text: string) => diagLine(registry.directory, text),
      })
      // The layered-engine assumptions, proved by one restart instead of argued
      // about: record survives, surface stays isolated, hash stays byte-stable.
      installLodProbeTool(scope, {
        config,
        registry,
        trackers,
        log,
        getLlm: resolveLlm,
        diag: (text: string) => diagLine(registry.directory, text),
      })
      // The deterministic fold, measured before it is committed: ratio, cost,
      // images captured, operations anchored.
      installLod1PreviewTool(scope, {
        config,
        registry,
        trackers,
        log,
        getLlm: resolveLlm,
        diag: (text: string) => diagLine(registry.directory, text),
      })
    })
  })

  // Release the per-session view and rolling state when an agent or its
  // session goes away. Both handlers are idempotent.
  const release = (sessionId: string): void => {
    try {
      // A briefing that is still running belongs to a session nobody will read
      // again: stop the request rather than let it finish and be dropped.
      abortPending(sessionId, 'session disposed')
      clearPending(sessionId)
      registry.close(sessionId)
      trackers.delete(sessionId)
    } catch (error) {
      log.error('session cleanup failed', error)
    }
  }
  ctx.on('agent/disposed', ({ agent }) => {
    try {
      release(String(agent.session.id))
    } catch (error) {
      log.error('agent disposal cleanup failed', error)
    }
  })
  ctx.on('session/disposed', (session) => {
    try {
      release(String(session.id))
    } catch (error) {
      log.error('session disposal cleanup failed', error)
    }
  })

  log.info(`active; archive at ${registry.directory}`)
}
