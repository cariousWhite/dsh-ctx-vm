/**
 * Token estimation.
 *
 * Real numbers always come from the provider (`assistant/message.usage`);
 * this estimator only sizes *increments* — a tool result we are about to
 * externalize, a block we are about to freeze. It is deliberately simple and
 * deterministic so decisions never drift between runs.
 */

/** Latin characters per token for code-ish English text. */
const ASCII_PER_TOKEN = 4
/** Non-ASCII characters (CJK, emoji) cost roughly one token each. */
const NON_ASCII_PER_TOKEN = 1

/** Cheap deterministic estimate, monotone in both byte classes. */
export function estimateTokens(text: string): number {
  if (text.length === 0) return 0
  let ascii = 0
  let wide = 0
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0
    if (code < 0x80) ascii += 1
    else wide += 1
  }
  return estimateFromCounts(ascii, wide)
}

/**
 * Token estimate from character classes counted elsewhere.
 *
 * Callers that already walked a string (or several strings) use this instead of
 * {@link estimateTokens} so the two never drift: a CJK character costs one token
 * here exactly as it does there.
 */
export function estimateFromCounts(ascii: number, wide: number): number {
  return Math.ceil(ascii / ASCII_PER_TOKEN + wide / NON_ASCII_PER_TOKEN)
}

/** Longest prefix of `text` whose estimate stays within `maxTokens`. */
export function truncateToTokens(text: string, maxTokens: number): string {
  if (maxTokens <= 0) return ''
  if (estimateTokens(text) <= maxTokens) return text
  let low = 0
  let high = text.length
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (estimateTokens(text.slice(0, mid)) <= maxTokens) low = mid
    else high = mid - 1
  }
  return text.slice(0, low)
}

/** Estimated tokens for a UTF-8 byte length when the text is known ASCII-ish. */
export function estimateTokensFromBytes(bytes: number): number {
  return Math.ceil(bytes / ASCII_PER_TOKEN)
}

/** Count lines the way `wc -l` does, treating a trailing newline as a terminator. */
export function countLines(text: string): number {
  if (text.length === 0) return 0
  let lines = 0
  for (let index = 0; index < text.length; index++) {
    if (text.charCodeAt(index) === 10) lines += 1
  }
  return text.endsWith('\n') ? lines : lines + 1
}
