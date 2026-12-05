import type { DominoSource, KeyValueStorage } from './prefs'
import { hashContext } from './session'

/**
 * Identity + raw-text cache for domino files.
 *
 * Every way a domino can be addressed gets one stable key (text sources are
 * keyed by content hash, so two different uploads no longer collide on a
 * single "text" slot), and the raw text of every open is kept locally so a
 * reopen is instant — and still works offline — instead of re-reading or
 * re-fetching. Two layers: a session-memory LRU (the big-file fast path,
 * and the only copy when the platform storage runs out of room) over the
 * stored blobs in the KeyValueStorage.
 */

/** LRU cap on cached source texts; matches the recents list's scale. */
const MAX_CACHED_TEXTS = 10
/**
 * A single cached text over this many chars is skipped: it matches the cap
 * the loader puts on files it accepts at all (MAX_DOMINO_CHARS in the
 * renderer's loadDomino), so the cache forgets nothing the app could open —
 * a larger text was never readable in the first place, and the recents list
 * still points at it (see `remembered` sources in prefs).
 */
const MAX_TEXT_CHARS = 4_000_000
/**
 * Total budget for stored texts, in chars (≈ bytes in the UTF-16 counting
 * the storage audit uses): two max-size embedded apps plus a handful of
 * ordinary ones, newest-first by LRU. The old per-text thresholds (512 KB,
 * and 1.5 MB for a [screens] embed) had big files fall out of the cache
 * entirely and re-read + re-parse on every reopen; one total budget keeps
 * them cached without letting the cache grow across sessions. On web the
 * browser's own quota usually refuses the big writes first — quota relief
 * drops the text cache before anything else, and a refused write is simply
 * a cold cache next time (memory holds the text meanwhile, and the failed
 * hash stops being retried this session).
 */
const MAX_CACHED_CHARS_TOTAL = 8_000_000
/**
 * Memory-layer budget, smaller than the stored one because RAM is paid by
 * every open tab: about two max-size apps' worth of text. Without it a web
 * upload whose storage write hit the quota could not be reopened at all in
 * the session that opened it.
 */
const MAX_MEM_TEXT_CHARS = 6_000_000
/**
 * A text source up to this many chars is carried by the recents list itself
 * (a hand-written .domino comfortably fits) and needs no cache; larger ones
 * live only in this module (prefs collapses them to hash pointers). The
 * old recents shape stored every upload whole, and one big file blew the
 * browser's quota for the entire app — the split keeps the recents key small
 * whatever gets uploaded while big opens still reopen instantly.
 */
export const RECENT_INLINE_TEXT_LIMIT = 64_000

const INDEX_KEY = 'domino:text-index'
const textKey = (hash: string): string => `domino:text:${hash}`

interface IndexEntry {
  key: string
  hash: string
  at: number
  /**
   * Size of the blob this entry points at, for the total budget. Entries
   * written by an older build lack it and are charged as nothing — the next
   * put rewrites them with a size, so the accounting heals on its own.
   */
  chars?: number
}

/** A text source the recents list carries inline (so the cache must not). */
export function inlineRecent(source: DominoSource): boolean {
  return source.type === 'text' && source.text.length <= RECENT_INLINE_TEXT_LIMIT
}

/** Stable identity for a domino source; text sources hash their content. */
export function sourceKey(source: DominoSource): string {
  switch (source.type) {
    case 'url':
      return `url:${source.url}`
    case 'file':
      return `file:${source.path}`
    case 'text':
      return `text:${hashContext(source.text)}`
    case 'remembered':
      // The same content's inline form keys identically: re-uploading a
      // remembered file updates its entry instead of adding a twin.
      return `text:${source.hash}`
  }
}

/**
 * Inline domino://…?c= payloads travel inside the URL itself — caching them
 * would only duplicate megabytes of text that needs no fetch anyway. Small
 * text sources need no cache either: the recents list already holds them.
 */
function cacheable(source: DominoSource): boolean {
  if (source.type === 'text') return !inlineRecent(source)
  if (source.type === 'url' && source.url.trim().startsWith('domino://')) {
    try {
      return !new URL(source.url.trim()).searchParams.has('c')
    } catch {
      return true
    }
  }
  return true
}

async function loadIndex(storage: KeyValueStorage): Promise<IndexEntry[]> {
  try {
    const raw = await storage.get(INDEX_KEY)
    const parsed = raw ? JSON.parse(raw) : null
    if (!Array.isArray(parsed)) return []
    return parsed.filter(
      (e): e is IndexEntry =>
        e && typeof e.key === 'string' && typeof e.hash === 'string' && typeof e.at === 'number'
    )
  } catch {
    return [] // corrupt index just means a cold cache, never a failed open
  }
}

/* ------------------------------ memory layer ------------------------------ */

/** hash → text, in least-recently-used order (Maps iterate by insertion). */
const memTexts = new Map<string, string>()
let memChars = 0
/**
 * Blobs a storage write already refused this session (web localStorage
 * quotes what it cannot hold): re-trying a megabyte write that failed
 * seconds ago only costs time and one false "storage failed" alarm per
 * reopen. Memory serves the text meanwhile; a restart tries again.
 */
const refused = new Set<string>()

function memRecall(hash: string): string | null {
  const text = memTexts.get(hash)
  if (text === undefined) return null
  memTexts.delete(hash) // re-insert last: this hash is the freshest now
  memTexts.set(hash, text)
  return text
}

function memStore(hash: string, text: string): void {
  if (text.length > MAX_TEXT_CHARS) return
  const previous = memTexts.get(hash)
  if (previous !== undefined) {
    memTexts.delete(hash)
    memChars -= previous.length
  }
  memTexts.set(hash, text)
  memChars += text.length
  while (memChars > MAX_MEM_TEXT_CHARS) {
    const oldest = memTexts.keys().next()
    if (oldest.done) break
    const gone = memTexts.get(oldest.value)!
    memTexts.delete(oldest.value)
    memChars -= gone.length
  }
}

/** Cached text by content hash: memory first, then the stored blob. */
export async function textForHash(storage: KeyValueStorage, hash: string): Promise<string | null> {
  const hit = memRecall(hash)
  if (hit !== null) return hit
  try {
    return await storage.get(textKey(hash))
  } catch {
    return null
  }
}

/** Drop every remembered text (test seam; stored blobs are not touched). */
export function __resetTextMemory(): void {
  memTexts.clear()
  memChars = 0
  refused.clear()
}

/* --------------------------------- reads ---------------------------------- */

/** Cached raw text for this source, or null (uncached / corrupt / evicted). */
export async function getCachedText(
  storage: KeyValueStorage,
  source: DominoSource
): Promise<string | null> {
  if (!cacheable(source)) return null
  // Text sources carry their own address (the content hash): no index needed,
  // and a `remembered` pointer resolves even after its storage write failed.
  if (source.type === 'text') return await textForHash(storage, hashContext(source.text))
  if (source.type === 'remembered') return await textForHash(storage, source.hash)
  try {
    const entry = (await loadIndex(storage)).find((e) => e.key === sourceKey(source))
    if (!entry) return null
    return await textForHash(storage, entry.hash)
  } catch {
    return null
  }
}

/* --------------------------------- writes --------------------------------- */

/**
 * Store raw text for this source and bump it to the front of the LRU. The
 * memory layer always takes it (within its own budget); the stored copy is
 * best-effort — a storage failure, quota included, must not fail the open
 * that triggered it.
 */
export async function putCachedText(
  storage: KeyValueStorage,
  source: DominoSource,
  text: string
): Promise<void> {
  if (!cacheable(source) || !text || text.length > MAX_TEXT_CHARS) return
  try {
    const key = sourceKey(source)
    const hash = hashContext(text)
    memStore(hash, text)
    if (refused.has(hash)) return // storage said no to exactly this text already
    const index = await loadIndex(storage)
    const candidate: IndexEntry[] = [
      { key, hash, at: Date.now(), chars: text.length },
      ...index.filter((e) => e.key !== key)
    ].slice(0, MAX_CACHED_TEXTS)
    // Trim to the total budget, newest (front) first: what no longer fits
    // falls off the LRU tail, and its blob is removed below unless a kept
    // entry still references the same content.
    const kept: IndexEntry[] = []
    let charged = 0
    for (const entry of candidate) {
      if (kept.length > 0 && charged + (entry.chars ?? 0) > MAX_CACHED_CHARS_TOTAL) break
      kept.push(entry)
      charged += entry.chars ?? 0
    }
    try {
      // Write the blob before the index: a crash in between leaves an
      // orphaned blob (harmless), never an index entry pointing at missing
      // text.
      await storage.set(textKey(hash), text)
    } catch (err) {
      refused.add(hash)
      throw err
    }
    const live = new Set(kept.map((e) => e.hash))
    for (const e of index) {
      if (!live.has(e.hash)) await storage.remove(textKey(e.hash))
    }
    await storage.set(INDEX_KEY, JSON.stringify(kept))
  } catch {
    // Best-effort cache: dropping the write costs a re-fetch next time.
  }
}

/** Drop a source's cached text (used when a cached copy turns out corrupt). */
export async function clearCachedText(
  storage: KeyValueStorage,
  source: DominoSource
): Promise<void> {
  if (!cacheable(source)) return
  try {
    const key = sourceKey(source)
    const index = await loadIndex(storage)
    const gone = index.filter((e) => e.key === key)
    const next = index.filter((e) => e.key !== key)
    const live = new Set(next.map((e) => e.hash))
    for (const e of gone) {
      if (!live.has(e.hash)) await storage.remove(textKey(e.hash))
    }
    await storage.set(INDEX_KEY, JSON.stringify(next))
  } catch {
    // Best-effort again: a stale entry just re-fetches next time.
  }
}
