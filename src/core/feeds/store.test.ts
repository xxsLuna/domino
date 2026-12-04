import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import {
  feedsKey,
  fetchFeed,
  loadFeeds,
  normalizeFeedUrl,
  saveFeeds,
  MAX_FEEDS,
  type FeedEntry
} from './store'
import type { KeyValueStorage } from '../session/prefs'

function memStorage(initial: Record<string, string> = {}): KeyValueStorage {
  const map = new Map(Object.entries(initial))
  return {
    async get(key: string) {
      return map.get(key) ?? null
    },
    async set(key: string, value: string) {
      map.set(key, value)
    },
    async remove(key: string) {
      map.delete(key)
    }
  }
}

describe('normalizeFeedUrl', () => {
  it('accepts https anywhere', () => {
    expect(normalizeFeedUrl('https://example.com/feed.xml')).toBe('https://example.com/feed.xml')
    expect(normalizeFeedUrl('  https://example.com/rss  ')).toBe('https://example.com/rss')
  })

  it('accepts plain http only on this machine (transport contract: loopback http)', () => {
    expect(normalizeFeedUrl('http://127.0.0.1:8787/feed.xml')).toBe('http://127.0.0.1:8787/feed.xml')
    expect(normalizeFeedUrl('http://localhost:5173/feed')).toBe('http://localhost:5173/feed')
    expect(normalizeFeedUrl('http://[::1]:8787/feed.xml')).toBe('http://[::1]:8787/feed.xml')
  })

  it('rejects public http and other protocols', () => {
    expect(normalizeFeedUrl('http://example.com/feed.xml')).toBeNull()
    expect(normalizeFeedUrl('http://192.168.1.5/feed.xml')).toBeNull()
    expect(normalizeFeedUrl('ftp://example.com/feed')).toBeNull()
    expect(normalizeFeedUrl('javascript:alert(1)')).toBeNull()
  })

  it('rejects garbage', () => {
    expect(normalizeFeedUrl('')).toBeNull()
    expect(normalizeFeedUrl('not a url')).toBeNull()
    expect(normalizeFeedUrl('example.com/feed.xml')).toBeNull()
  })

  it('fences https away from private space — FEED fetches skip the [api] guard', () => {
    // FEED sources fetch directly, so the [api] external fence must exist here
    // too: cloud metadata and LAN probes over https are the classic SSRF.
    expect(normalizeFeedUrl('https://169.254.169.254/latest/meta-data/')).toBeNull()
    expect(normalizeFeedUrl('https://10.0.0.5/feed.xml')).toBeNull()
    expect(normalizeFeedUrl('https://[::ffff:127.0.0.1]:8787/feed.xml')).toBeNull()
    expect(normalizeFeedUrl('https://router.local/feed.xml')).toBeNull()
    expect(normalizeFeedUrl('https://100.64.0.1/feed.xml')).toBeNull()
    expect(normalizeFeedUrl('https://example.com/feed.xml')).not.toBeNull()
  })

  it('rejects credentials hidden in the URL', () => {
    expect(normalizeFeedUrl('https://admin:s3cret@corp.example/feed.xml')).toBeNull()
    expect(normalizeFeedUrl('http://user@127.0.0.1:8787/feed.xml')).toBeNull()
  })
})

describe('fetchFeed keeps its fence across redirects', () => {
  // A feed that answers `302 Location: https://169.254.169.254/…` used to walk
  // out of the fence on its own; `fetchGuarded` re-runs it per hop. The stub
  // records every request, so a refusal that was never followed is visible.
  let server: Server
  let base = ''
  const hits: string[] = []

  beforeAll(async () => {
    server = createServer((req, res) => {
      const path = new URL(req.url ?? '/', 'http://stub.invalid').pathname
      hits.push(path)
      if (path === '/to-metadata') {
        res.writeHead(302, { location: 'https://169.254.169.254/latest/meta-data/' })
        res.end()
        return
      }
      if (path === '/feed.xml') {
        res.writeHead(200, { 'content-type': 'application/rss+xml' })
        res.end('<?xml version="1.0"?><rss><channel><title>Feed</title></channel></rss>')
        return
      }
      res.writeHead(404, {})
      res.end()
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })

  it('refuses a feed whose redirect leaves for the metadata range', async () => {
    hits.length = 0
    const r = await fetchFeed(`${base}/to-metadata`)
    expect(r.status).toBe(0)
    expect(r.error).toContain('feed URL must be https')
    expect(hits).toEqual(['/to-metadata']) // the hop was never requested
  })

  it('still reads a feed that stays inside the fence', async () => {
    const r = await fetchFeed(`${base}/feed.xml`)
    expect(r.status).toBe(200) // (no DOMParser in the node env: parsing is null, the fetch is the point)
  })
})

describe('feed store round-trip', () => {
  it('persists entries and drops malformed ones on load', async () => {
    const storage = memStorage({
      [feedsKey('app')]: JSON.stringify([
        { url: 'https://a.test/x', title: 'A' },
        { url: 'http://bad', title: 'B' }, // http to public host → dropped
        { title: 'no-url' },
        'junk'
      ])
    })
    const loaded = await loadFeeds(storage, 'app')
    expect(loaded).toHaveLength(1)
    expect(loaded[0]).toEqual({ url: 'https://a.test/x', title: 'A' })
  })

  it('caps subscriptions at MAX_FEEDS when loading', async () => {
    const many = Array.from({ length: MAX_FEEDS + 5 }, (_, i) => ({
      url: `https://f${i}.test/rss`,
      title: `f${i}`
    }))
    const storage = memStorage({ [feedsKey('app')]: JSON.stringify(many) })
    const loaded = await loadFeeds(storage, 'app')
    expect(loaded.length).toBeLessThanOrEqual(MAX_FEEDS)
  })

  it('a storage failure on save never rejects', async () => {
    const broken: KeyValueStorage = {
      async get() {
        return null
      },
      async set() {
        throw new Error('quota')
      },
      async remove() {}
    }
    const entries: FeedEntry[] = [{ url: 'https://a.test/x', title: 'A' }]
    await expect(saveFeeds(broken, 'app', entries)).resolves.toBeUndefined()
  })
})
