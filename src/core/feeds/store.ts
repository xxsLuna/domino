import { httpFetch, readTextCapped } from '../net'
import { isLoopbackHost, isPrivateHost, type TargetChecker } from '../net/external'
import { fetchGuarded } from '../net/targets'
import type { KeyValueStorage } from '../session/prefs'
import { parseFeed, type FeedData } from './parse'

/**
 * Runtime feed subscriptions: the list the app's user built by pasting URLs,
 * persisted per domino like the schema book. The runtime fetches every entry
 * into the `@subscriptions` [data] source — snapshots refresh silently, so no
 * diff baseline needs to ride along here.
 */

export interface FeedEntry {
  url: string
  title: string
}

/** Subscriptions beyond this are refused — each one costs a fetch slot. */
export const MAX_FEEDS = 20
/** One feed body is text, not an archive; the parser caps items at 50 anyway. */
const MAX_FEED_CHARS = 500_000

export function feedsKey(dominoId: string): string {
  return `domino:feeds:${dominoId}`
}

// isLoopbackHost/isPrivateHost are shared with the [api] external guard
// (@core/net/external): the one place plain http is fetchable everywhere
// (Electron's main process opens http only on loopback, the local dev relay
// likewise). FEED sources fetch directly — no [api] guard runs on their way —
// so they need the same fence here: a shared .domino must not turn the app
// into a probe for cloud metadata (169.254) or LAN services. The fence is
// re-applied to every redirect hop (@core/net/targets), or a public feed's
// `302 Location:` would walk past it.
/** https everywhere; plain http only on this machine (dev mocks, local NAS readers). */
export function normalizeFeedUrl(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  let u: URL
  try {
    u = new URL(trimmed)
  } catch {
    return null
  }
  // A credential hidden in a URL is a leak, not a feature.
  if (u.username || u.password) return null
  if (u.protocol === 'https:') return isPrivateHost(u.hostname) ? null : u.href
  if (u.protocol === 'http:' && isLoopbackHost(u.hostname)) return u.href
  return null
}

/** What the feed fence says when it refuses a target (or one of its hops). */
export const FEED_TARGET_NOTE = 'feed URL must be https (plain http only on localhost)'

const feedTarget: TargetChecker = (u) =>
  normalizeFeedUrl(u.href) === null ? FEED_TARGET_NOTE : null

/** Load persisted subscriptions; any unreadable or malformed entry is forgotten. */
export async function loadFeeds(storage: KeyValueStorage, dominoId: string): Promise<FeedEntry[]> {
  let raw: string | null
  try {
    raw = await storage.get(feedsKey(dominoId))
  } catch {
    return []
  }
  if (!raw) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    const out: FeedEntry[] = []
    for (const value of parsed) {
      const v = value as { url?: unknown; title?: unknown } | null
      if (!v || typeof v !== 'object') continue
      if (typeof v.url !== 'string') continue
      const url = normalizeFeedUrl(v.url)
      if (!url) continue
      out.push({ url, title: typeof v.title === 'string' ? v.title : url })
      if (out.length >= MAX_FEEDS) break
    }
    return out
  } catch {
    return []
  }
}

/** Persist subscriptions; a storage failure must never break the session. */
export async function saveFeeds(
  storage: KeyValueStorage,
  dominoId: string,
  feeds: FeedEntry[]
): Promise<void> {
  try {
    await storage.set(feedsKey(dominoId), JSON.stringify(feeds.slice(0, MAX_FEEDS)))
  } catch {
    /* next successful save picks it up */
  }
}

export interface FeedFetchResult {
  /** The entry with its title refreshed from the feed, when parsing succeeded. */
  entry: FeedEntry
  /** Parsed feed body, or null when the fetch or parse failed. */
  data: FeedData | null
  /** HTTP status of the attempt; 0 = network failure. */
  status: number
  ms: number
  error?: string
}

/**
 * Fetch and parse one feed URL. Runs on the runtime's own authority — the
 * author declared this URL in [data] or the user typed it into this app — so
 * it never touches the [api] allow gate and never carries the auth token. Its
 * own fence (`normalizeFeedUrl`) applies to the URL and to every hop.
 */
export async function fetchFeed(url: string, title = url): Promise<FeedFetchResult> {
  const started = Date.now()
  try {
    const res = await fetchGuarded(
      httpFetch,
      url,
      {
        headers: { accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml' },
        signal: AbortSignal.timeout(30_000)
      },
      feedTarget
    )
    if (!res.ok) {
      return { entry: { url, title }, data: null, status: res.status, ms: Date.now() - started }
    }
    const text = await readTextCapped(res, MAX_FEED_CHARS)
    const feed = parseFeed(text)
    if (!feed) {
      return {
        entry: { url, title },
        data: null,
        status: res.status,
        ms: Date.now() - started,
        error: 'not a recognized feed format'
      }
    }
    return {
      entry: { url, title: feed.title || title },
      data: feed,
      status: res.status,
      ms: Date.now() - started
    }
  } catch (err) {
    return {
      entry: { url, title },
      data: null,
      status: 0,
      ms: Date.now() - started,
      error: (err as Error).message
    }
  }
}
