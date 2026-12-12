/**
 * Host compaction suppression (Step 5).
 *
 * DSH nests the compactor inside each preset group
 * (`dsh-web-app/presets/standard.patch.yml:72-86`), so a profile-level patch
 * cannot reach it. The only supported lever is a global `internal/config`
 * waterfall that rewrites the resolved plugin list, which is what
 * `billion-context` does — with three safeguards this module keeps:
 *
 * 1. Inactive -> the resolved config is returned untouched.
 * 2. The hook lives in its own entry so disabling it never leaves a preset
 *    waiting on a service that will not exist (that state blocks session
 *    creation outright).
 * 3. Rows are matched by module name and rewritten recursively, because the
 *    compactor sits inside a `group` row's `config` array.
 */

/** Compactor rows that must stand down when takeover is active. */
export const SUPPRESSED_PACKAGES = ['@deepseek-ai/dsh-compaction-basic', '@deepseek-ai/dsh-command-compact'] as const

/** One row of a resolved Cordis plugin list. */
export interface PluginRow {
  id?: unknown
  name?: unknown
  group?: unknown
  config?: unknown
  disabled?: unknown
  inject?: unknown
  [key: string]: unknown
}

/** Result of one rewrite pass. */
export interface SuppressionResult {
  plugins: PluginRow[]
  changed: number
  /** Rows that were already disabled before the rewrite. */
  alreadyDisabled: number
}

function isRow(value: unknown): value is PluginRow {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Whether a row names one of the suppressed packages. */
export function isCompactorRow(row: PluginRow): boolean {
  return typeof row.name === 'string' && (SUPPRESSED_PACKAGES as readonly string[]).includes(row.name)
}

/**
 * Recursively disable compactor rows.
 *
 * @param plugins - resolved plugin list.
 * @returns a new list plus counters; the input is never mutated.
 */
export function suppressCompaction(plugins: readonly unknown[]): SuppressionResult {
  let changed = 0
  let alreadyDisabled = 0
  const walk = (rows: readonly unknown[]): PluginRow[] =>
    rows.map((candidate) => {
      if (!isRow(candidate)) return candidate as PluginRow
      if (isCompactorRow(candidate)) {
        if (candidate.disabled === true) {
          alreadyDisabled += 1
          return candidate
        }
        changed += 1
        return { ...candidate, disabled: true }
      }
      if (candidate.group === true && Array.isArray(candidate.config)) {
        const rewritten = walk(candidate.config as readonly unknown[])
        const touched = rewritten.some((row, index) => row !== (candidate.config as readonly unknown[])[index])
        return touched ? { ...candidate, config: rewritten } : candidate
      }
      return candidate
    })
  return { plugins: walk(plugins), changed, alreadyDisabled }
}

/** Outcome of one `internal/config` interception. */
export interface RewriteOutcome {
  config: unknown
  changed: number
}

/**
 * Rewrite one resolved config when takeover is active.
 * @param resolved - the value the inner chain produced.
 * @param active - whether takeover is enabled for this profile.
 */
export function rewriteResolvedConfig(resolved: unknown, active: boolean): RewriteOutcome {
  if (!active) return { config: resolved, changed: 0 }
  if (!isRow(resolved) || !Array.isArray(resolved['plugins'])) return { config: resolved, changed: 0 }
  const result = suppressCompaction(resolved['plugins'] as readonly unknown[])
  if (result.changed === 0) return { config: resolved, changed: 0 }
  return { config: { ...resolved, plugins: result.plugins }, changed: result.changed }
}
