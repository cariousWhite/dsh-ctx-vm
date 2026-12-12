/**
 * Boot/assembly diagnostics.
 *
 * A plugin that registers nothing looks exactly like a plugin that registers
 * into a scope nobody reads, and neither surfaces in the session log. These
 * lines go to `<DSH_HOME>/dsh-ctx-vm/diag.log` so a single restart answers
 * "did the section actually reach the assembled prompt?".
 *
 * The log is append-only across a long run, so it rotates at 2 MB into
 * `diag.log.1` instead of growing without bound.
 */
import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs'
import { join } from 'node:path'

const MAX_BYTES = 2 * 1024 * 1024
const prepared = new Set<string>()

/** Append one diagnostic line into `dir`; never throws. */
export function diagLine(dir: string, line: string): void {
  try {
    const file = join(dir, 'diag.log')
    if (!prepared.has(dir)) {
      mkdirSync(dir, { recursive: true })
      prepared.add(dir)
    }
    try {
      if (statSync(file).size > MAX_BYTES) renameSync(file, `${file}.1`)
    } catch {
      // No file yet on the first write: nothing to rotate.
    }
    appendFileSync(file, `${new Date().toISOString()} ${line}\n`, 'utf8')
  } catch {
    // Diagnostics must never affect the plugin.
  }
}
