/**
 * Content addressing and byte-deterministic serialization.
 *
 * Zone 1 must serialize to exactly the same bytes on every render, so nothing
 * here may depend on insertion order, locale, wall-clock time or float
 * formatting.
 */
import { createHash } from 'node:crypto'

/** Hex SHA-256 of raw bytes; the identity of every archived object. */
export function sha256Hex(data: string | Uint8Array): string {
  const hash = createHash('sha256')
  hash.update(typeof data === 'string' ? Buffer.from(data, 'utf8') : data)
  return hash.digest('hex')
}

/** Short handle used in model-visible text (`obj:1a2b…`). */
export function shortHandle(hex: string, length = 16): string {
  return hex.slice(0, length)
}

/**
 * Canonical JSON: object keys sorted by code unit, no whitespace, stable
 * number rendering. Used for block ids and for lineage fingerprints.
 */
export function stableStringify(value: unknown): string {
  return stringifyCanonical(value)
}

function stringifyCanonical(value: unknown): string {
  if (value === null) return 'null'
  switch (typeof value) {
    case 'undefined':
      return 'null'
    case 'boolean':
      return value ? 'true' : 'false'
    case 'number':
      return Number.isFinite(value) ? JSON.stringify(value) : 'null'
    case 'bigint':
      return JSON.stringify(value.toString())
    case 'string':
      return JSON.stringify(value)
    case 'object':
      break
    default:
      return JSON.stringify(String(value))
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stringifyCanonical(item)).join(',')}]`
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stringifyCanonical(item)}`).join(',')}}`
}

/** Fingerprint of a canonical structure. */
export function stableHash(value: unknown): string {
  return sha256Hex(stableStringify(value))
}
