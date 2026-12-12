/** Tiny leveled logger; the plugin must never throw from a log call. */

export type LogLevel = 'silent' | 'error' | 'info' | 'debug'

const RANK: Record<LogLevel, number> = { silent: 0, error: 1, info: 2, debug: 3 }

/** Prefixed logger used by every seam. */
export class Logger {
  private readonly source: () => string

  /** @param level A level name, or a getter so `.volatile()` changes apply live. */
  constructor(level: string | (() => string)) {
    this.source = typeof level === 'function' ? level : () => level
  }

  /** Resolved on every call: the settings page can change it without a restart. */
  private get level(): LogLevel {
    const raw = this.source()
    return (['silent', 'error', 'info', 'debug'] as const).includes(raw as LogLevel) ? (raw as LogLevel) : 'error'
  }

  /** Whether a level would be printed. */
  enabled(level: Exclude<LogLevel, 'silent'>): boolean {
    return RANK[level] <= RANK[this.level]
  }

  error(message: string, error?: unknown): void {
    if (!this.enabled('error')) return
    if (error === undefined) console.warn(`[ctx-vm] ${message}`)
    else console.warn(`[ctx-vm] ${message}:`, describe(error))
  }

  info(message: string): void {
    if (!this.enabled('info')) return
    console.info(`[ctx-vm] ${message}`)
  }

  debug(message: string): void {
    if (!this.enabled('debug')) return
    console.debug(`[ctx-vm] ${message}`)
  }
}

function describe(error: unknown): string {
  if (error instanceof Error) return error.stack ?? error.message
  try {
    return typeof error === 'string' ? error : JSON.stringify(error)
  } catch {
    return String(error)
  }
}
