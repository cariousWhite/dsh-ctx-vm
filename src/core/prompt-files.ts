/**
 * Prompt variants as files, not as compiled constants.
 *
 * The point of the summary test is to edit an instruction and immediately see
 * what the model does with it. Compiling the text into `lib/` makes every
 * iteration a rebuild plus a DSH restart, which is both slow and destructive:
 * the process that is holding the transcript is the one being restarted.
 *
 * So a variant lives in `prompts/*.md` with a small front-matter header, and is
 * read on every call. The compiled `PROMPT_VARIANTS` remain as the fallback for
 * a checkout without that directory (tests, a packed install).
 */
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PROMPT_VARIANTS, resolveVariant as resolveCompiled, type PromptVariant } from './prompt-variants.ts'

/** Where variant files live, relative to the built module (lib/core -> repo root). */
export function promptsDir(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'prompts')
}

interface FrontMatter {
  fields: Record<string, string>
  body: string
}

/** Split `---` front matter from the instruction body. */
function parseFrontMatter(text: string): FrontMatter | undefined {
  const normalised = text.replace(/\r\n/g, '\n')
  if (!normalised.startsWith('---\n')) return undefined
  const end = normalised.indexOf('\n---\n', 4)
  if (end < 0) return undefined
  const fields: Record<string, string> = {}
  for (const line of normalised.slice(4, end).split('\n')) {
    const colon = line.indexOf(':')
    if (colon <= 0) continue
    fields[line.slice(0, colon).trim()] = line.slice(colon + 1).trim()
  }
  return { fields, body: normalised.slice(end + 5).replace(/^\n+/, '') }
}

/** Parse one variant file, or undefined when it is not a variant. */
export function parseVariantFile(text: string, fallbackId: string): PromptVariant | undefined {
  const parsed = parseFrontMatter(text)
  if (parsed === undefined) return undefined
  const id = parsed.fields.id ?? fallbackId
  const sections = (parsed.fields.sections ?? '').split(',').map((section) => section.trim()).filter((section) => section.length > 0)
  if (id.length === 0 || sections.length === 0 || parsed.body.trim().length === 0) return undefined
  const [aimLow, aimHigh] = (parsed.fields.aim ?? '').split('-').map((value) => Number.parseInt(value.trim(), 10))
  const cap = Number.parseInt(parsed.fields.cap ?? '', 10)
  return {
    id,
    title: parsed.fields.title ?? id,
    sections,
    aimTokens: [Number.isFinite(aimLow) ? (aimLow as number) : 0, Number.isFinite(aimHigh) ? (aimHigh as number) : 0],
    hardCapTokens: Number.isFinite(cap) ? cap : 1_000,
    instruction: () => parsed.body.trimEnd(),
  }
}

/**
 * Every variant available on disk, newest file first.
 *
 * A file that cannot be parsed is skipped rather than thrown: a broken edit must
 * not take the whole research loop down with it.
 */
export function loadVariantFiles(dir = promptsDir()): PromptVariant[] {
  let names: string[]
  try {
    names = readdirSync(dir).filter((name) => name.endsWith('.md')).sort()
  } catch {
    return []
  }
  const variants: PromptVariant[] = []
  for (const name of names) {
    try {
      const variant = parseVariantFile(readFileSync(join(dir, name), 'utf8'), name.replace(/\.md$/, ''))
      if (variant !== undefined) variants.push(variant)
    } catch {
      // Unreadable file: skip it, the report names what did load.
    }
  }
  return variants
}

/** Everything callable: files when present, compiled fallbacks otherwise. */
export function availableVariants(dir = promptsDir()): PromptVariant[] {
  const files = loadVariantFiles(dir)
  return files.length > 0 ? files : [...PROMPT_VARIANTS]
}

/** Resolve one variant by id, falling back to the first available. */
export function resolveAnyVariant(id: string | undefined, dir = promptsDir()): PromptVariant {
  const variants = availableVariants(dir)
  if (id === undefined || id.length === 0) return variants[0] as PromptVariant
  const found = variants.find((variant) => variant.id === id)
  if (found !== undefined) return found
  // The compiled set is still reachable even when files exist, so an old id in a
  // note keeps working.
  try {
    return resolveCompiled(id)
  } catch {
    throw new Error(`unknown prompt variant "${id}"; available: ${variants.map((variant) => variant.id).join(', ')}`)
  }
}
