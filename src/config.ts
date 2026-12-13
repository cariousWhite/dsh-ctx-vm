/**
 * Plugin configuration.
 *
 * Every numeric default is chosen so that the plugin is *quiet* out of the box:
 * nothing is externalized until an output is clearly bulky, no fold is ever
 * applied in M1, and the MCP gateway stays off.
 */
import Schema from '@deepseek-ai/schemastery'

/** How much of a tool result is worth keeping inline before the object card replaces it. */
export interface ObjectifyConfig {
  enabled: boolean
  /** Byte threshold for generic tool output. */
  minBytes: number
  /** `read` results up to this many bytes stay inline on first read. */
  exemptReadMaxBytes: number  /** Leading lines quoted in the card. */
  headLines: number
  /** Trailing lines quoted in the card. */
  tailLines: number
  /** Error frames quoted in the card. */
  errorFrames: number
}

/** Repeat-read interception. */
export interface DedupeConfig {
  enabled: boolean
  /**
   * An earlier read stays "visible" while it is at most this many log events
   * behind the current head. A cheap, conservative stand-in for the real
   * active-zone floor, which M2 derives from the projection.
   */
  activeWindowEvents: number
}

/** Fixed-schema MCP gateway (off by default). */
export interface McpGatewayConfig {
  enabled: boolean
}

/** Cache-economy gate (CADOC). */
export interface CadocConfig {
  enabled: boolean
  /** `alpha = r_c / r_u`, cache-read price over fresh-input price. */
  cachePriceRatio: number
  /** `r_w / r_u`: cache-write price over fresh-input price (DeepSeek 50:1). */
  cacheWriteRatio: number
  /** USD per million fresh input tokens; only used for the ROI report. */
  inputPricePerMTok: number
  /** Expected remaining turns after the fold. */
  residualTurns: number
  /** Absolute anti-context-rot ceiling, in tokens. */
  absoluteRotCap: number
  /** Share of the context window that may stay resident. */
  contextWindowRatio: number
  /** Token cost charged to one fold (instruction + output). */
  foldCostTokens: number
  /** Minimum savings per fold, so tiny batches are never armed. */
  minBatchTokens: number
}

/** Projection shape. */
export interface ZoneConfig {
  /** Register the short protocol section in the system prompt. */
  protocolNote: boolean
  /** Trailing turns protected from any fold. */
  tailTurns: number
  /** Recent tokens protected as well, so two short turns cannot expose the working set. */
  retainTokens: number
}

/** Deterministic folding. */
export interface FoldConfig {
  /**
   * Whether to actually append a replacement to the session log.
   * Off by default: until M2e's gate lands and the fold is observed on a real
   * session, a wrong fold silently rewrites the model's view.
   */
  apply: boolean
  /** Hard cap for the rendered index body. */
  maxIndexTokens: number
  /** Fewer messages than this are not worth an index. */
  minMessages: number
  /** Output budget of the optional fold summary. */
  /** Zone 1 above this many tokens is absorbed by the next fold. */
  consolidateTokens: number
}

/** Full plugin configuration. */
/**
 * Archive size cap.
 *
 * A cap, not a TTL: the newest objects are the ones a fold is most likely to cite
 * again, and a session that runs for a week should not lose its tail because of a
 * calendar rule.
 */
export interface StoreConfig {
  /** Hard bound for the local archive, in bytes. 0 disables eviction. */
  maxBytes: number
  /** Fraction of the cap at which eviction starts. */
  highWatermark: number
  /** Fraction eviction brings usage back down to. */
  lowWatermark: number
}

export interface CtxVmConfig {
  enabled: boolean
  /** Override the archive directory; defaults to `<DSH_HOME>/dsh-ctx-vm`. */
  dbDir: string
  logging: 'silent' | 'error' | 'info' | 'debug'
  objectify: ObjectifyConfig
  dedupe: DedupeConfig
  mcpGateway: McpGatewayConfig
  cadoc: CadocConfig
  store: StoreConfig
  zone: ZoneConfig
  fold: FoldConfig
}

const positiveInt = (value: number) => Schema.number().default(value).min(0)

/**
 * Runtime-validated configuration surfaced by the plugin row.
 *
 * Fields marked `.volatile()` are the ones that may change while the process
 * runs: DSH projects exactly those into the settings form, and {@link liveConfig}
 * re-reads them on every access. `enabled`, `dbDir` and `zone.protocolNote` stay
 * plain on purpose — they cannot take effect without a restart, and a form that
 * claimed otherwise would be lying.
 */
const ConfigSchema = Schema.object({
  enabled: Schema.boolean().default(true),
  dbDir: Schema.string().default(''),
  logging: Schema.union(['silent', 'error', 'info', 'debug']).default('error').volatile(),

  objectify: Schema.object({
    enabled: Schema.boolean().default(true).volatile(),
    minBytes: positiveInt(4096).volatile(),
  // Aligned with `MAX_PAGE_CHARS` in tools-recall: below that size one
  // `ctx_recall` returns the whole object anyway, so externalising it only adds
  // a card plus a round trip. Above it, the card is the only way to page.
  exemptReadMaxBytes: positiveInt(16 * 1024).volatile(),
    headLines: positiveInt(8),
    tailLines: positiveInt(6),
    errorFrames: positiveInt(3),
  }),

  dedupe: Schema.object({
    enabled: Schema.boolean().default(true).volatile(),
    activeWindowEvents: positiveInt(600),
  }),

  mcpGateway: Schema.object({
    enabled: Schema.boolean().default(false),
  }),

  store: Schema.object({
    maxBytes: Schema.number().default(1_073_741_824).min(0).volatile(),
    highWatermark: Schema.number().default(0.9).min(0.1).max(0.99).volatile(),
    lowWatermark: Schema.number().default(0.8).min(0.05).max(0.98).volatile(),
  }),
  cadoc: Schema.object({
    enabled: Schema.boolean().default(true),
    cachePriceRatio: Schema.number().default(0.02).min(0).max(1).volatile(),
    cacheWriteRatio: Schema.number().default(1).min(0).max(4),
    inputPricePerMTok: Schema.number().default(0.27).min(0),
    // 0 means auto: derive the horizon from the session's own request count.
    residualTurns: Schema.number().default(12).min(0).volatile(),
    absoluteRotCap: positiveInt(250_000).volatile(),
    contextWindowRatio: Schema.number().default(0.45).min(0.05).max(1).volatile(),
    foldCostTokens: positiveInt(1500),
    minBatchTokens: positiveInt(20_000).volatile(),
  }),

  zone: Schema.object({
    protocolNote: Schema.boolean().default(true),
    tailTurns: positiveInt(2).volatile(),
    retainTokens: positiveInt(32_000).volatile(),
  }),

  fold: Schema.object({
    apply: Schema.boolean().default(false).volatile(),
    maxIndexTokens: positiveInt(1200),
    minMessages: positiveInt(3),
    consolidateTokens: positiveInt(24_000).volatile(),
  }),
}) as unknown as Schema<CtxVmConfig>

/**
 * The schema, plus one behaviour change: calling it returns a *live* config.
 *
 * With `.volatile()` fields the raw parse output holds `Volatile<T>` nodes, so
 * `Config({})` would hand every caller — including the test harnesses — objects
 * instead of numbers. Wrapping the call keeps the plain `CtxVmConfig` shape for
 * everyone while the schema itself stays exactly what DSH validates against.
 */
export const Config = new Proxy(ConfigSchema, {
  apply(target, thisArg, args) {
    return liveConfig(Reflect.apply(target as unknown as (...a: unknown[]) => unknown, thisArg, args))
  },
}) as Schema<CtxVmConfig>

/** True for a schemastery volatile node, which is read through `get()`. */
function isVolatile(value: unknown): value is { get(): unknown } {
  return typeof value === 'object' && value !== null && typeof (value as { get?: unknown }).get === 'function'
}

/**
 * Wrap the loaded configuration so every `.volatile()` field is read *live*.
 *
 * The schema's output type is `Volatile<T>` for those fields, which would force
 * `.get()` at all 32 read sites. This proxy keeps the plain `CtxVmConfig` shape
 * instead: each property access unwraps a volatile node at that moment, so a
 * settings change applies without touching the readers — and plain objects in
 * unit tests pass through untouched.
 */
export function liveConfig<T>(raw: T): T {
  const wrap = (value: unknown): unknown => {
    if (value === null || typeof value !== 'object') return value
    if (isVolatile(value)) return wrap(value.get())
    return new Proxy(value as object, {
      get(target, property, receiver) {
        return wrap(Reflect.get(target, property, receiver))
      },
    })
  }
  return wrap(raw) as T
}
