import { beforeEach, describe, expect, it } from 'vitest'
import type { DominoSource, KeyValueStorage } from './prefs'
import { pushRecent } from './prefs'
import { hashContext } from './session'
import {
  __resetTextMemory,
  clearCachedText,
  getCachedText,
  putCachedText,
  sourceKey,
  textForHash
} from './registry'

function memStorage(): KeyValueStorage & { map: Map<string, string> } {
  const map = new Map<string, string>()
  return {
    map,
    async get(k) {
      return map.get(k) ?? null
    },
    async set(k, v) {
      map.set(k, v)
    },
    async remove(k) {
      map.delete(k)
    }
  }
}

const url = (u: string): DominoSource => ({ type: 'url', url: u })
const file = (p: string): DominoSource => ({ type: 'file', path: p })
const text = (t: string): DominoSource => ({ type: 'text', text: t })

beforeEach(() => {
  // The memory layer is module state: tests must not inherit each other's cache.
  __resetTextMemory()
})

describe('sourceKey', () => {
  it('gives each distinct text upload its own key (old code collided on "text")', () => {
    expect(sourceKey(text('a'))).not.toBe(sourceKey(text('b')))
    expect(sourceKey(text('a'))).toBe(sourceKey(text('a')))
  })

  it('keys a remembered pointer exactly like the same content inline', () => {
    expect(sourceKey({ type: 'remembered', hash: hashContext('a'), size: 1 })).toBe(
      sourceKey(text('a'))
    )
  })

  it('separates url and file sources by address', () => {
    expect(sourceKey(url('https://x/a.domino'))).toBe(sourceKey(url('https://x/a.domino')))
    expect(sourceKey(url('https://x/a.domino'))).not.toBe(sourceKey(url('https://x/b.domino')))
    expect(sourceKey(file('/p/a.domino'))).not.toBe(sourceKey(file('/p/b.domino')))
    expect(sourceKey(url('https://x/a.domino'))).not.toBe(sourceKey(file('https://x/a.domino')))
  })
})

describe('text cache', () => {
  it('round-trips cached text per source', async () => {
    const s = memStorage()
    expect(await getCachedText(s, url('https://x/a.domino'))).toBeNull()
    await putCachedText(s, url('https://x/a.domino'), '[meta]\nname = A')
    expect(await getCachedText(s, url('https://x/a.domino'))).toBe('[meta]\nname = A')
    expect(await getCachedText(s, url('https://x/other.domino'))).toBeNull()
  })

  it('keeps small text sources out of the cache (the recents list carries them)', async () => {
    const s = memStorage()
    await putCachedText(s, text('hello'), 'hello')
    await putCachedText(s, url('domino://app?c=AAAA'), 'AAAA')
    expect(s.map.size).toBe(0)
  })

  it('caches a large text upload so a pointer in recents can reopen it', async () => {
    const s = memStorage()
    const big = 'x'.repeat(100_000)
    await putCachedText(s, text(big), big)
    expect(s.map.size).toBeGreaterThan(0)
    expect(await getCachedText(s, text(big))).toBe(big)
    expect(
      await getCachedText(s, { type: 'remembered', hash: hashContext(big), size: big.length })
    ).toBe(big)
  })

  it('serves a remembered pointer from memory when the storage write hit the quota', async () => {
    // Web shape: localStorage refuses megabytes; the open must still reopen
    // this session, quietly, and stop re-attempting the doomed write.
    let attempts = 0
    const s = memStorage()
    const realSet = s.set
    s.set = async (k, v) => {
      if (v.length > 50_000) {
        attempts++
        throw new Error('QuotaExceededError')
      }
      await realSet(k, v)
    }
    const big = 'y'.repeat(100_000)
    await putCachedText(s, text(big), big) // the storage write fails inside
    expect(await getCachedText(s, text(big))).toBe(big) // memory holds it
    await putCachedText(s, text(big), big) // reopen: no re-attempt of a refused blob
    expect(attempts).toBe(1)
  })

  it('resolves a pointer from stored text after the memory layer is gone', async () => {
    const s = memStorage()
    const big = 'z'.repeat(100_000)
    await putCachedText(s, text(big), big)
    __resetTextMemory() // the page reloaded; only the stored blob remains
    expect(await textForHash(s, hashContext(big))).toBe(big)
  })

  it('evicts the least recently used entry beyond the count cap', async () => {
    const s = memStorage()
    for (let i = 0; i < 12; i++) {
      await putCachedText(s, url(`https://x/${i}.domino`), `body-${i}`)
    }
    expect(await getCachedText(s, url('https://x/0.domino'))).toBeNull()
    expect(await getCachedText(s, url('https://x/1.domino'))).toBeNull()
    expect(await getCachedText(s, url('https://x/2.domino'))).toBe('body-2')
    expect(await getCachedText(s, url('https://x/11.domino'))).toBe('body-11')
  })

  it('evicts for the total byte budget, not just the entry count', async () => {
    // Budget 8M chars, 3 entries of 3M: the oldest can no longer fit.
    const s = memStorage()
    const big = (c: string) => c.repeat(3_000_000)
    await putCachedText(s, url('https://x/1.domino'), big('1'))
    await putCachedText(s, url('https://x/2.domino'), big('2'))
    await putCachedText(s, url('https://x/3.domino'), big('3'))
    // LRU + memory together: the first entry is gone from both layers.
    expect(await getCachedText(s, url('https://x/1.domino'))).toBeNull()
    expect(await getCachedText(s, url('https://x/2.domino'))).not.toBeNull()
    expect(await getCachedText(s, url('https://x/3.domino'))).not.toBeNull()
    // its blob was removed too — the store does not rot with orphans
    expect(s.map.get('domino:text-index')).toContain('https://x/3.domino')
    expect(JSON.parse(s.map.get('domino:text-index')!)).toHaveLength(2)
    expect([...s.map.keys()].filter((k) => k.startsWith('domino:text:'))).toHaveLength(2)
  })

  it('reuses one slot when the same source is re-fetched with new text', async () => {
    const s = memStorage()
    await putCachedText(s, url('https://x/a.domino'), 'v1')
    await putCachedText(s, url('https://x/a.domino'), 'v2')
    expect(await getCachedText(s, url('https://x/a.domino'))).toBe('v2')
    // the old blob was removed, not left behind
    expect([...s.map.keys()].filter((k) => k.startsWith('domino:text:')).length).toBe(1)
  })

  it('drops oversized texts instead of blowing the storage budget', async () => {
    const s = memStorage()
    const huge = 'x'.repeat(4_000_001) // past MAX_TEXT_CHARS: never openable anyway
    await putCachedText(s, url('https://x/big.domino'), huge)
    expect(await getCachedText(s, url('https://x/big.domino'))).toBeNull()
    expect(s.map.size).toBe(0)
  })

  it('shares blobs between sources with identical content and keeps them while referenced', async () => {
    const s = memStorage()
    await putCachedText(s, url('https://x/a.domino'), 'same body')
    await putCachedText(s, url('https://x/b.domino'), 'same body')
    expect([...s.map.keys()].filter((k) => k.startsWith('domino:text:')).length).toBe(1)
    await clearCachedText(s, url('https://x/a.domino'))
    // b still needs it
    expect(await getCachedText(s, url('https://x/b.domino'))).toBe('same body')
    await clearCachedText(s, url('https://x/b.domino'))
    expect(await getCachedText(s, url('https://x/b.domino'))).toBeNull()
    // only the (now empty) index may remain — no blobs
    expect([...s.map.keys()].filter((k) => k.startsWith('domino:text:'))).toEqual([])
  })

  it('tolerates a corrupt index by treating the cache as cold', async () => {
    const s = memStorage()
    s.map.set('domino:text-index', '{not json')
    expect(await getCachedText(s, url('https://x/a.domino'))).toBeNull()
    await putCachedText(s, url('https://x/a.domino'), 'body')
    expect(await getCachedText(s, url('https://x/a.domino'))).toBe('body')
  })

  it('ignores malformed index entries', async () => {
    const s = memStorage()
    s.map.set('domino:text-index', JSON.stringify([{ key: 1, hash: null }, null, 'x']))
    expect(await getCachedText(s, url('https://x/a.domino'))).toBeNull()
    await putCachedText(s, url('https://x/a.domino'), 'body')
    expect(await getCachedText(s, url('https://x/a.domino'))).toBe('body')
  })
})

describe('pushRecent identity', () => {
  it('keeps two different text uploads as two recents entries', async () => {
    const s = memStorage()
    await pushRecent(s, { source: text('app one'), name: 'One' })
    const list = await pushRecent(s, { source: text('app two'), name: 'Two' })
    expect(list.map((e) => e.name)).toEqual(['Two', 'One'])
  })

  it('still dedupes the same text content into one slot', async () => {
    const s = memStorage()
    await pushRecent(s, { source: text('same'), name: 'A' })
    const list = await pushRecent(s, { source: text('same'), name: 'B' })
    expect(list).toHaveLength(1)
    expect(list[0].name).toBe('B')
  })
})

describe('recents shape (the localStorage budget)', () => {
  it('carries a small upload whole, as always', async () => {
    const s = memStorage()
    const list = await pushRecent(s, { source: text('[meta]\nname = A'), name: 'A' })
    expect(list[0].source).toEqual({ type: 'text', text: '[meta]\nname = A' })
    expect(list[0].preview).toBeUndefined()
  })

  it('stores a big upload as name, size, hash and a bounded preview — never the text', async () => {
    const s = memStorage()
    const big = `[meta]\nname = Big\n\n[guide]\n${'body '.repeat(20_000)}`
    const list = await pushRecent(s, { source: text(big), name: 'Big' })
    expect(list[0].source).toEqual({
      type: 'remembered',
      hash: hashContext(big),
      size: big.length
    })
    expect(list[0].preview).toBeDefined()
    expect(list[0].preview!.length).toBeLessThanOrEqual(200)
    expect(list[0].preview).not.toMatch(/\s\s|\n/) // one clean line
    // The point of the whole exercise: the stored recents key stays tiny
    // whatever was uploaded, and no entry carries the text itself.
    const stored = s.map.get('domino:recents')!
    expect(stored.length).toBeLessThan(2_000)
    expect(stored).not.toMatch(/"text"\s*:/)
  })

  it('dedupes a remembered upload against its own pointer', async () => {
    const s = memStorage()
    const big = 'x'.repeat(100_000)
    await pushRecent(s, { source: text(big), name: 'One' })
    const list = await pushRecent(s, {
      source: { type: 'remembered', hash: hashContext(big), size: big.length },
      name: 'One'
    })
    expect(list).toHaveLength(1)
  })

  it('keeps the newest 8 entries', async () => {
    const s = memStorage()
    let list: Awaited<ReturnType<typeof pushRecent>> = []
    for (let i = 0; i < 10; i++) {
      list = await pushRecent(s, { source: text(`app ${i}`), name: `App ${i}` })
    }
    expect(list).toHaveLength(8)
    expect(list[0].name).toBe('App 9')
  })
})

describe('memory-layer LRU', () => {
  it('holds only its own budget of big uploads while storage keeps what fits', async () => {
    // Three 2.5M uploads: storage (8M budget) holds all three, memory (6M)
    // the two newest only.
    const s = memStorage()
    const big = (c: string) => c.repeat(2_500_000)
    await putCachedText(s, text(big('1')), big('1'))
    await putCachedText(s, text(big('2')), big('2'))
    await putCachedText(s, text(big('3')), big('3'))
    expect(s.map.size).toBeGreaterThanOrEqual(4) // 3 blobs + the index
    const reads: string[] = []
    const realGet = s.get
    s.get = async (k) => {
      reads.push(k)
      return realGet(k)
    }
    expect(await getCachedText(s, text(big('3')))).toBe(big('3'))
    expect(reads).toEqual([]) // the newest is pure memory — no storage read
    expect(await getCachedText(s, text(big('1')))).toBe(big('1'))
    expect(reads.length).toBe(1) // the memory-evicted one reads through
  })

  it('serves a memory hit without reading the blob', async () => {
    const s = memStorage()
    await putCachedText(s, url('https://x/a.domino'), 'body')
    const reads: string[] = []
    const realGet = s.get
    s.get = async (k) => {
      reads.push(k)
      return realGet(k)
    }
    expect(await getCachedText(s, url('https://x/a.domino'))).toBe('body')
    // only the index is consulted; the megabyte blob never leaves storage
    expect(reads).toEqual(['domino:text-index'])
  })
})
