import { parseDomino } from '../domino/parse'
import type { ParseResult } from '../domino/types'
import { hashContext } from './session'

/**
 * Session cache of PARSED definitions, keyed by the hash of the exact text
 * each was parsed from.
 *
 * The text cache (registry) spares a reopen the read or fetch; this spares
 * it the parse itself — the multi-hundred-millisecond part of opening a
 * 1.5–4 MB embedded app on every reopen. Parsed specs are plain data the
 * runtime only reads (the consent gate copies before stripping), so sharing
 * one result between opens is safe; the file being edited to new text
 * changes the hash and reparses.
 *
 * Budget: total source-text chars of the cached specs (the parsed form is
 * the same order of magnitude). A few max-size apps, LRU — the same bound
 * discipline as the text cache: big-file support must never turn into an
 * unbounded leak across many opens.
 */
const MAX_SPEC_CACHE_CHARS = 6_000_000

const cache = new Map<string, { result: ParseResult; chars: number }>()
let totalChars = 0

/**
 * parseDomino with the cache in front: a text parsed before reopens with its
 * stored result. Failing texts are not cached — they stay cheap to retry and
 * the open-failure path still gets fresh diagnostics.
 */
export function parseCached(text: string): ParseResult {
  const hash = hashContext(text)
  const hit = cache.get(hash)
  // The hash is a change detector, not proof: a same-length collision would
  // otherwise serve another file's spec, so the text itself gets a peek.
  if (hit && hit.chars === text.length) {
    cache.delete(hash) // re-insert last: freshest now
    cache.set(hash, hit)
    return hit.result
  }
  const result = parseDomino(text)
  if (result.ok && result.domino) remember(hash, text, result)
  return result
}

function remember(hash: string, text: string, result: ParseResult): void {
  const previous = cache.get(hash)
  if (previous) totalChars -= previous.chars
  cache.delete(hash)
  cache.set(hash, { result, chars: text.length })
  totalChars += text.length
  while (totalChars > MAX_SPEC_CACHE_CHARS) {
    const oldest = cache.keys().next()
    if (oldest.done) break
    totalChars -= cache.get(oldest.value)!.chars
    cache.delete(oldest.value)
  }
}

/** Drop every cached spec (test seam). */
export function __resetSpecCache(): void {
  cache.clear()
  totalChars = 0
}
