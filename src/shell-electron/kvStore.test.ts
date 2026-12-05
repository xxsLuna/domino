import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  KvStore,
  bulkFileName,
  estimateBulkBytes,
  isSecretKey,
  isSensitiveBulkKey,
  type Cipher
} from './kvStore'

/** Reversible stand-in for safeStorage: base64 with a marker. */
const cipher: Cipher = {
  available: () => true,
  encrypt: (v) => Buffer.from(`enc:${v}`).toString('base64'),
  decrypt: (s) => {
    const plain = Buffer.from(s, 'base64').toString()
    if (!plain.startsWith('enc:')) throw new Error('bad ciphertext')
    return plain.slice(4)
  }
}

/** An OS with no usable keyring: the store must refuse to write secrets. */
const noCipher: Cipher = {
  available: () => false,
  encrypt: (v) => Buffer.from(`enc:${v}`).toString('base64'),
  decrypt: () => {
    throw new Error('no keyring on this machine')
  }
}

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'domino-kv-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

const open = (extra: Partial<ConstructorParameters<typeof KvStore>[0]> = {}): KvStore =>
  new KvStore({ dir, cipher, debounceMs: 5, ...extra })

describe('KvStore', () => {
  it('keeps secrets encrypted in the secure file and bulk data in per-key files', async () => {
    const kv = open()
    await kv.set('domino:llm-config', '{"apiKey":"sk-1"}')
    await kv.set('domino:screens:App|', '{"v":2}')
    await kv.flush()

    const secure = JSON.parse(await readFile(join(dir, 'secure-store.json'), 'utf-8')) as Record<
      string,
      string
    >
    expect(Object.keys(secure)).toEqual(['domino:llm-config'])
    expect(secure['domino:llm-config']).not.toContain('sk-1')
    const bulk = JSON.parse(
      await readFile(join(dir, 'kv', bulkFileName('domino:screens:App|')), 'utf-8')
    ) as { k: string; e: string }
    // Encrypted at rest like every bulk value (pages embed records).
    expect(bulk).toEqual({ k: 'domino:screens:App|', e: cipher.encrypt('{"v":2}') })

    const reopened = open()
    expect(await reopened.get('domino:llm-config')).toBe('{"apiKey":"sk-1"}')
    expect(await reopened.get('domino:screens:App|')).toBe('{"v":2}')
  })

  it('a bulk write rewrites only that key', async () => {
    const kv = open()
    await kv.set('domino:llm-config', 'secret')
    await kv.set('domino:view:A|::auth:true', 'one')
    await kv.flush()
    const before = await readFile(join(dir, 'secure-store.json'), 'utf-8')
    await kv.set('domino:history:A|::auth:true', 'h')
    await kv.flush()
    expect(await readFile(join(dir, 'secure-store.json'), 'utf-8')).toBe(before)
    expect((await readdir(join(dir, 'kv'))).length).toBe(2)
  })

  it('coalesces a burst of sets into one write per key', async () => {
    const kv = open({ debounceMs: 30 })
    for (let i = 0; i < 50; i++) await kv.set('domino:view:A|::auth:true', String(i))
    expect(await kv.get('domino:view:A|::auth:true')).toBe('49') // reads are from memory
    await new Promise((r) => setTimeout(r, 80))
    const file = JSON.parse(
      await readFile(join(dir, 'kv', bulkFileName('domino:view:A|::auth:true')), 'utf-8')
    ) as { e: string }
    expect(cipher.decrypt(file.e)).toBe('49')
    expect(kv.dirty).toBe(false)
  })

  it('encrypts private API snapshots in their own file', async () => {
    const kv = open()
    await kv.set('domino:apisnaps:A|', '{"GET /me":{"email":"x@y"}}')
    await kv.flush()
    const raw = await readFile(join(dir, 'kv', bulkFileName('domino:apisnaps:A|')), 'utf-8')
    expect(raw).not.toContain('x@y')
    expect(await open().get('domino:apisnaps:A|')).toBe('{"GET /me":{"email":"x@y"}}')
  })

  it('encrypts [data] snapshots and every other bulk value on disk', async () => {
    const kv = open()
    await kv.set('domino:datasnaps:A|', '{"leads":{"rows":[{"email":"x@y"}]}}')
    await kv.set('domino:history:A|::auth:true', '{"label":"Jane Doe"}')
    await kv.flush()
    for (const key of ['domino:datasnaps:A|', 'domino:history:A|::auth:true']) {
      const file = JSON.parse(await readFile(join(dir, 'kv', bulkFileName(key)), 'utf-8')) as {
        v?: string
        e?: string
      }
      expect(file.v, key).toBeUndefined()
      expect(typeof file.e, key).toBe('string')
    }
    expect(isSensitiveBulkKey('domino:datasnaps:A|')).toBe(true)
    expect(await open().get('domino:datasnaps:A|')).toBe('{"leads":{"rows":[{"email":"x@y"}]}}')
  })

  it('still reads an old plaintext bulk file, and encrypts it on its next write', async () => {
    const key = 'domino:view:A|::auth:false'
    await mkdir(join(dir, 'kv'), { recursive: true })
    await writeFile(join(dir, 'kv', bulkFileName(key)), JSON.stringify({ k: key, v: 'old' }))
    const kv = open()
    expect(await kv.get(key)).toBe('old')
    await kv.set(key, 'new')
    await kv.flush()
    const file = JSON.parse(await readFile(join(dir, 'kv', bulkFileName(key)), 'utf-8')) as {
      e?: string
    }
    expect(cipher.decrypt(file.e!)).toBe('new')
  })

  it('never overwrites a secure file it could not read, and merges once it can', async () => {
    const secure = join(dir, 'secure-store.json')
    // A directory in its place: every read fails with a non-ENOENT error (a lock).
    await mkdir(secure)
    const errors: string[] = []
    const kv = open({ onError: (key) => errors.push(key) })
    expect(await kv.get('domino:llm-config')).toBeNull()
    await kv.set('domino:token:A|', 'tok')
    await kv.flush()
    expect(errors).toContain('secure-store')
    expect(kv.dirty).toBe(true)
    // The lock goes away: the real file holds the BYOK key.
    await rm(secure, { recursive: true })
    await writeFile(secure, JSON.stringify({ 'domino:llm-config': cipher.encrypt('byok') }))
    expect(await kv.get('domino:llm-config')).toBe('byok')
    await kv.flush()
    const reopened = open()
    expect(await reopened.get('domino:llm-config')).toBe('byok')
    expect(await reopened.get('domino:token:A|')).toBe('tok')
  })

  it('removes keys from memory and disk', async () => {
    const kv = open()
    await kv.set('domino:graph:A|', 'g')
    await kv.set('domino:token:A|', 't')
    await kv.flush()
    await kv.remove('domino:graph:A|')
    await kv.remove('domino:token:A|')
    await kv.flush()
    const reopened = open()
    expect(await reopened.get('domino:graph:A|')).toBeNull()
    expect(await reopened.get('domino:token:A|')).toBeNull()
    expect(await reopened.entries()).toEqual([])
  })

  it('migrates bulk keys out of an old all-in-one secure file', async () => {
    await writeFile(
      join(dir, 'secure-store.json'),
      JSON.stringify(
        {
          'domino:llm-config': cipher.encrypt('{"apiKey":"k"}'),
          'domino:screens:A|': cipher.encrypt('[1,2]'),
          'domino:recents': 'plain:[]'
        },
        null,
        2
      )
    )
    const kv = open()
    expect(await kv.get('domino:screens:A|')).toBe('[1,2]')
    await kv.flush()
    const secure = JSON.parse(await readFile(join(dir, 'secure-store.json'), 'utf-8')) as object
    expect(Object.keys(secure)).toEqual(['domino:llm-config'])
    const reopened = open()
    expect(await reopened.get('domino:screens:A|')).toBe('[1,2]')
    expect(await reopened.get('domino:recents')).toBe('[]')
    expect(await reopened.get('domino:llm-config')).toBe('{"apiKey":"k"}')
  })

  it('sets a corrupt secure file aside and keeps working', async () => {
    await writeFile(join(dir, 'secure-store.json'), '{broken')
    const kv = open()
    expect(await kv.get('domino:llm-config')).toBeNull()
    await kv.set('domino:llm-config', 'fresh')
    await kv.flush()
    const names = await readdir(dir)
    expect(names.some((n) => n.startsWith('secure-store.corrupt-'))).toBe(true)
    expect(await open().get('domino:llm-config')).toBe('fresh')
  })

  it('getMany and entries cover both stores', async () => {
    const kv = open()
    await kv.set('domino:token:A|', 'tok')
    await kv.set('domino:feeds:A|', '[]')
    expect(await kv.getMany(['domino:token:A|', 'domino:feeds:A|', 'nope'])).toEqual([
      'tok',
      '[]',
      null
    ])
    expect((await kv.entries()).map(([k]) => k).sort()).toEqual([
      'domino:feeds:A|',
      'domino:token:A|'
    ])
  })

  describe('bulk memory budget', () => {
    // Four same-shape keys and same-size values: every entry costs exactly
    // `s` estimateBulkBytes, so the budget arithmetic below is exact.
    const keys = ['A', 'B', 'C', 'D'].map((n) => `domino:view:${n}|::auth:false`)
    const value = 'x'.repeat(1000)
    const s = estimateBulkBytes(keys[0], value)
    const openBounded = (maxBulkBytes: number): KvStore =>
      new KvStore({ dir, cipher, debounceMs: 5, maxBulkBytes })
    const entryBytes = (n: number): number => estimateBulkBytes(keys[n], value)
    const put = (n: number, kv: KvStore): Promise<void> => kv.set(keys[n], value)

    it('holds the budget, evicts the LRU entry, and reads it back byte-identical', async () => {
      const kv = openBounded(2.5 * s)
      await put(0, kv)
      await kv.flush()
      await put(1, kv)
      await kv.flush()
      expect(kv.bulkCachedKeys()).toEqual([keys[0], keys[1]])
      await put(2, kv)
      await kv.flush()
      // C entered and pushed the budget: the LRU's oldest (A) is gone from
      // memory, and the cap held the whole way.
      expect(kv.bulkCachedKeys()).toEqual([keys[1], keys[2]])
      expect(kv.bulkStats().memoryBytes).toBe(2 * s)
      expect(kv.bulkStats().diskKeys).toBe(3)
      // The evicted value comes back exactly as written…
      expect(await kv.get(keys[0])).toBe(value)
      // …and it really came from the file: replace the file behind the
      // store, push the re-read copy out of the cache the same way C pushed
      // A out, and read once more.
      await writeFile(
        join(dir, 'kv', bulkFileName(keys[0])),
        JSON.stringify({ k: keys[0], e: cipher.encrypt('SENTINEL') })
      )
      expect(await kv.get(keys[1])).toBe(value)
      expect(await kv.get(keys[2])).toBe(value)
      expect(kv.bulkCachedKeys()).toEqual([keys[1], keys[2]])
      expect(await kv.get(keys[0])).toBe('SENTINEL')
      expect(await open().get(keys[0])).toBe('SENTINEL')
    })

    it('a get keeps the value fresh, so the LRU evicts the one nobody touched', async () => {
      const kv = openBounded(2 * s)
      await put(0, kv)
      await put(1, kv)
      await kv.flush()
      expect(await kv.get(keys[0])).toBe(value) // touch: B is the oldest now
      await put(2, kv)
      expect(kv.bulkCachedKeys()).toEqual([keys[0], keys[2]])
      await kv.flush()
      expect(kv.bulkCachedKeys()).toEqual([keys[0], keys[2]])
    })

    it('never evicts a value whose write has not landed: they all reach disk', async () => {
      const kv = openBounded(s / 2) // not even one entry fits
      await put(0, kv)
      await put(1, kv)
      await put(2, kv)
      // Nothing is on disk yet — every one of these exists only in memory,
      // so the budget must keep them even at 3x the cap.
      expect(kv.bulkCachedKeys()).toEqual([keys[0], keys[1], keys[2]])
      expect(kv.bulkStats().memoryBytes).toBe(3 * entryBytes(0))
      expect(kv.dirty).toBe(true)
      await kv.flush()
      expect(kv.dirty).toBe(false)
      const reopened = open()
      for (const key of keys.slice(0, 3)) expect(await reopened.get(key)).toBe(value)
    })

    it('a repeated set/get cycle settles at the budget instead of growing', async () => {
      const kv = openBounded(3 * s)
      for (let cycle = 0; cycle < 50; cycle++) {
        await kv.set(keys[cycle % keys.length], value)
        expect(await kv.get(keys[cycle % keys.length])).toBe(value)
        await kv.flush()
        expect(kv.bulkStats().memoryBytes, `cycle ${cycle}`).toBeLessThanOrEqual(3 * s)
      }
      // Steady state: the same three entries the fifth cycle settled on,
      // every key still on disk, nothing pending.
      expect(kv.bulkStats()).toMatchObject({ cachedKeys: 3, diskKeys: keys.length })
      expect(kv.dirty).toBe(false)
      const all = new Map(await kv.entries())
      expect([...all.keys()].sort()).toEqual([...keys].sort())
      for (const key of keys) expect(all.get(key)).toBe(value)
      const reopened = open()
      for (const key of keys) expect(await reopened.get(key)).toBe(value)
    })

    it('removing an evicted key deletes its file and does not resurrect it', async () => {
      const kv = openBounded(2 * s)
      await put(0, kv)
      await put(1, kv)
      await put(2, kv)
      await kv.flush() // A is evicted (LRU); its file is on disk
      await kv.remove(keys[0])
      expect(kv.dirty).toBe(true)
      // The tombstone is the truth: the stale file still there must not answer.
      expect(await kv.get(keys[0])).toBeNull()
      await kv.flush()
      expect((await readdir(join(dir, 'kv'))).length).toBe(2)
      expect(await open().get(keys[0])).toBeNull()
    })

    it('a cold start with more files than the budget caches the freshest and reads the rest on demand', async () => {
      const seed = open()
      await put(0, seed)
      await seed.flush()
      await put(1, seed)
      await seed.flush()
      await put(2, seed)
      await seed.flush()
      const reopened = openBounded(2.5 * s)
      // All three read back intact…
      for (const key of keys.slice(0, 3)) expect(await reopened.get(key)).toBe(value)
      // …yet the cache never held more than the budget allowed.
      expect(reopened.bulkStats().memoryBytes).toBeLessThanOrEqual(2.5 * s)
      expect(reopened.bulkStats().diskKeys).toBe(3)
    })

    it('an unbounded budget keeps everything cached', async () => {
      const kv = openBounded(Infinity)
      for (const key of keys) await kv.set(key, value)
      await kv.flush()
      expect(kv.bulkCachedKeys()).toEqual(keys)
    })
  })

  describe('refusing plaintext secrets', () => {
    const openNoCipher = (extra: Partial<ConstructorParameters<typeof KvStore>[0]> = {}): KvStore =>
      new KvStore({ dir, cipher: noCipher, debounceMs: 5, ...extra })

    it('keeps a secret session-only when the OS cipher is gone: nothing persisted, value still served', async () => {
      const kv = openNoCipher()
      await kv.set('domino:llm-config', '{"apiKey":"sk-1"}')
      await kv.flush()
      expect(kv.dirty).toBe(false)
      // Nothing persisted at all — no secure file, so no readable key either.
      await expect(readFile(join(dir, 'secure-store.json'), 'utf-8')).rejects.toThrow()
      // The rest of the session still gets the key (every later read, the
      // app's own API calls included, answers from memory)…
      expect(await kv.get('domino:llm-config')).toBe('{"apiKey":"sk-1"}')
      expect(await kv.entries()).toEqual([['domino:llm-config', '{"apiKey":"sk-1"}']])
      // …and the UI learns that a save cannot be encrypted.
      expect(await kv.keyStatus()).toEqual({ encryptionAvailable: false, unencryptedKeys: [] })
      // Quit and restart: the session value is gone, not resurrected.
      const reopened = openNoCipher()
      expect(await reopened.get('domino:llm-config')).toBeNull()
      // Removing it in-session simply drops it.
      await kv.remove('domino:llm-config')
      expect(await kv.get('domino:llm-config')).toBeNull()
    })

    it('a secret set without a cipher drops the older stored copy of that key', async () => {
      const state = { available: true }
      const toggle: Cipher = { ...cipher, available: () => state.available }
      const kv = new KvStore({ dir, cipher: toggle, debounceMs: 5 })
      await kv.set('domino:llm-config', '{"apiKey":"old"}')
      await kv.flush()
      state.available = false
      await kv.set('domino:llm-config', '{"apiKey":"new"}')
      await kv.flush()
      expect(await kv.get('domino:llm-config')).toBe('{"apiKey":"new"}')
      // The stale ciphertext left on disk would otherwise pose as the key
      // again on the next start.
      const secure = JSON.parse(await readFile(join(dir, 'secure-store.json'), 'utf-8')) as object
      expect(Object.keys(secure)).toEqual([])
      state.available = true
      expect(await open().get('domino:llm-config')).toBeNull()
    })

    it('a legacy plain: secret keeps working, is reported, and is never rewritten', async () => {
      const secure = join(dir, 'secure-store.json')
      const bytes = JSON.stringify({ 'domino:llm-config': 'plain:{"apiKey":"old"}' })
      await writeFile(secure, bytes)
      const logs: string[] = []
      const kv = open({ log: (m) => logs.push(m) })
      expect(await kv.get('domino:llm-config')).toBe('{"apiKey":"old"}')
      expect(await kv.keyStatus()).toEqual({
        encryptionAvailable: true,
        unencryptedKeys: ['domino:llm-config']
      })
      expect(logs.join('\n')).toContain('legacy unencrypted secret')
      await kv.flush()
      expect(await readFile(secure, 'utf-8')).toBe(bytes) // untouched on disk
      // A re-save with the cipher back encrypts it in place.
      await kv.set('domino:llm-config', '{"apiKey":"old"}')
      await kv.flush()
      const stored = JSON.parse(await readFile(secure, 'utf-8')) as Record<string, string>
      expect(stored['domino:llm-config']).toBe(cipher.encrypt('{"apiKey":"old"}'))
      expect((await kv.keyStatus()).unencryptedKeys).toEqual([])
    })

    it('a legacy plain: secret reads even while the cipher is still missing', async () => {
      const secure = join(dir, 'secure-store.json')
      await writeFile(secure, JSON.stringify({ 'domino:llm-config': 'plain:{"apiKey":"old"}' }))
      const kv = openNoCipher()
      expect(await kv.get('domino:llm-config')).toBe('{"apiKey":"old"}')
      const st = await kv.keyStatus()
      expect(st.encryptionAvailable).toBe(false)
      expect(st.unencryptedKeys).toEqual(['domino:llm-config'])
      await kv.flush()
      expect(await readFile(secure, 'utf-8')).toContain('plain:') // kept, not rewritten
    })
  })

  it('reports write failures', async () => {
    const errors: string[] = []
    // a FILE where the bulk directory should be makes every bulk write fail
    await writeFile(join(dir, 'kv'), 'not a dir')
    const kv = open({ onError: (key) => errors.push(key) })
    await kv.set('domino:screens:A|', 'x')
    await kv.flush()
    expect(errors.length).toBeGreaterThan(0)
    expect(kv.dirty).toBe(true) // kept for a retry
  })

  it('classifies secrets', () => {
    expect(isSecretKey('domino:llm-config')).toBe(true)
    expect(isSecretKey('domino:llm-config:A|')).toBe(true)
    expect(isSecretKey('domino:token:A|')).toBe(true)
    expect(isSecretKey('domino:screens:A|')).toBe(false)
  })
})
