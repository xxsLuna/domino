import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  KvStore,
  TransientCipherError,
  bulkFileName,
  estimateBulkBytes,
  isSecretKey,
  isSensitiveBulkKey,
  type Cipher
} from './kvStore'

/** The stand-in's ciphertext bytes, sync so an assertion can name them. */
const enc = (v: string): string => Buffer.from(`enc:${v}`).toString('base64')

/** What the stand-in's `decrypt` does: throws on anything it did not write. */
const dec = (s: string): string => {
  const plain = Buffer.from(s, 'base64').toString()
  if (!plain.startsWith('enc:')) throw new Error('bad ciphertext')
  return plain.slice(4)
}

/**
 * Reversible stand-in for the ASYNC safeStorage (Electron 45 deprecated the sync
 * shape): base64 with a marker, and `reEncrypt: false` — see the
 * `reEncrypting and unreadable values` block for the cases that vary it.
 */
const cipher: Cipher = {
  available: async () => true,
  encrypt: async (v) => enc(v),
  decrypt: async (s) => ({ plain: dec(s), reEncrypt: false })
}

/** An OS with no usable keyring: the store must refuse to write secrets. */
const noCipher: Cipher = {
  available: async () => false,
  // like the real module without a keyring: encryption itself cannot run
  encrypt: async () => {
    throw new Error('no keyring on this machine')
  },
  decrypt: async () => {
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
    expect(bulk).toEqual({ k: 'domino:screens:App|', e: enc('{"v":2}') })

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
    expect(dec(file.e)).toBe('49')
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
    expect(dec(file.e!)).toBe('new')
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
    await writeFile(secure, JSON.stringify({ 'domino:llm-config': enc('byok') }))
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
          'domino:llm-config': enc('{"apiKey":"k"}'),
          'domino:screens:A|': enc('[1,2]'),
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
        JSON.stringify({ k: keys[0], e: enc('SENTINEL') })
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
      // The save waits on the cipher; a save that exists nowhere else is dirty.
      expect(kv.dirty).toBe(true)
      // Nothing persisted at all — no secure file, so no readable key either.
      await expect(readFile(join(dir, 'secure-store.json'), 'utf-8')).rejects.toThrow()
      // The rest of the session still gets the key (every later read, the
      // app's own API calls included, answers from memory)…
      expect(await kv.get('domino:llm-config')).toBe('{"apiKey":"sk-1"}')
      expect(await kv.entries()).toEqual([['domino:llm-config', '{"apiKey":"sk-1"}']])
      // …and the UI learns that a save cannot be encrypted.
      expect(await kv.keyStatus()).toEqual({
        encryptionAvailable: false,
        unencryptedKeys: [],
        undecryptableKeys: [],
        temporarilyLocked: false
      })
      // Quit and restart: the session value is gone, not resurrected.
      const reopened = openNoCipher()
      expect(await reopened.get('domino:llm-config')).toBeNull()
      // Removing it in-session simply drops it.
      await kv.remove('domino:llm-config')
      expect(await kv.get('domino:llm-config')).toBeNull()
    })

    it('a legacy plain: entry does not extend plaintext to a new key', async () => {
      // Scope of the plaintext exemption: the key whose own stored entry is
      // already `plain:…` — not every key on a machine that once had one.
      // (Reproduces the review probe: BRAND-NEW-KEY must never hit disk while
      // the cipher is away, even next to a legacy plaintext entry.)
      const secure = join(dir, 'secure-store.json')
      await writeFile(secure, JSON.stringify({ 'domino:token:legacy': 'plain:old-token' }))
      const kv = new KvStore({ dir, cipher: noCipher, debounceMs: 5 })
      await kv.set('domino:llm-config', 'BRAND-NEW-KEY')
      await kv.flush()
      let stored = JSON.parse(await readFile(secure, 'utf-8')) as Record<string, string>
      expect(stored['domino:llm-config']).toBeUndefined() // session-only: never on disk
      expect(stored['domino:token:legacy']).toBe('plain:old-token') // the old entry rides on
      expect(await kv.get('domino:llm-config')).toBe('BRAND-NEW-KEY') // memory serves it
      // The legacy key itself may be re-saved as plaintext: this machine has
      // already stored THAT key unencrypted, and refusing would eat the edit.
      await kv.set('domino:token:legacy', 're-entered')
      await kv.flush()
      stored = JSON.parse(await readFile(secure, 'utf-8')) as Record<string, string>
      expect(stored['domino:token:legacy']).toBe('plain:re-entered')
      expect(stored['domino:llm-config']).toBeUndefined() // still nothing written for the new key
    })

    it('a save while the keyring is locked keeps the stored copy and lands when it returns', async () => {
      const state = { locked: false }
      // A keyring that locks mid-session: availability still answers true, but
      // every cipher call rejects "temporarily". The save must not DELETE the
      // stored ciphertext — a busy keyring may fake any async flip.
      const flaky: Cipher = {
        available: async () => true,
        encrypt: async (v) => {
          if (state.locked) throw new TransientCipherError('temporarily unavailable')
          return enc(v)
        },
        decrypt: async (s) => {
          if (state.locked) throw new TransientCipherError('temporarily unavailable')
          return { plain: dec(s), reEncrypt: false }
        }
      }
      const secure = join(dir, 'secure-store.json')
      const errors: string[] = []
      const kv = new KvStore({ dir, cipher: flaky, debounceMs: 5, onError: (k) => errors.push(k) })
      await kv.set('domino:llm-config', '{"apiKey":"old"}')
      await kv.flush()
      const before = await readFile(secure)
      state.locked = true
      await kv.set('domino:llm-config', '{"apiKey":"new"}')
      await kv.flush()
      expect(await kv.get('domino:llm-config')).toBe('{"apiKey":"new"}') // session memory serves
      expect(errors).toContain('domino:llm-config') // the refused save is reported
      expect(await readFile(secure)).toEqual(before) // no delete branch ran
      expect(await kv.keyStatus()).toMatchObject({
        temporarilyLocked: true,
        undecryptableKeys: []
      })
      // A fresh instance during the outage reads the SAME original the earlier
      // build wrote: locked (reported), not gone — and it opens again,
      // untouched, once the keyring returns.
      const witness = new KvStore({ dir, cipher: flaky, debounceMs: 5 })
      expect(await witness.get('domino:llm-config')).toBeNull()
      expect((await witness.keyStatus()).temporarilyLocked).toBe(true)
      state.locked = false
      expect(await witness.get('domino:llm-config')).toBe('{"apiKey":"old"}')
      // flush() retries the encryption once the lock is gone: no restart and
      // no re-typing, and the pending save clears.
      await kv.flush()
      expect(kv.dirty).toBe(false)
      expect(await open().get('domino:llm-config')).toBe('{"apiKey":"new"}')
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
        unencryptedKeys: ['domino:llm-config'],
        undecryptableKeys: [],
        temporarilyLocked: false
      })
      expect(logs.join('\n')).toContain('legacy unencrypted secret')
      await kv.flush()
      expect(await readFile(secure, 'utf-8')).toBe(bytes) // untouched on disk
      // A re-save with the cipher back encrypts it in place.
      await kv.set('domino:llm-config', '{"apiKey":"old"}')
      await kv.flush()
      const stored = JSON.parse(await readFile(secure, 'utf-8')) as Record<string, string>
      expect(stored['domino:llm-config']).toBe(enc('{"apiKey":"old"}'))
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

  describe('async cipher: preserved values, rotated keys, migrated stores', () => {
    /** The rotating stub's ciphertext: same shape as `enc`, plus its key generation. */
    const gen = (generation: number, v: string): string =>
      Buffer.from(`enc${generation}:${v}`).toString('base64')
    /**
     * A cipher on a machine whose OS key rotates: every encrypt stamps the
     * next generation, and once `rotate()` happened, a read of bytes stamped
     * at or before the rotation asks for a rewrite — exactly once per string,
     * so a read that only proves a fresh copy opens (the store's round-trip
     * verification) is never itself a rewrite request.
     */
    const rotatingCipher = (): { cipher: Cipher; rotate: () => void } => {
      let generation = 0
      let rotatedAfter = 0
      const asked = new Set<string>()
      return {
        rotate: () => {
          rotatedAfter = generation
        },
        cipher: {
          available: async () => true,
          encrypt: async (v) => gen(++generation, v),
          decrypt: async (s) => {
            const text = Buffer.from(s, 'base64').toString()
            const stamped = /^enc(\d*):/.exec(text)
            if (!stamped) throw new Error('bad ciphertext')
            const reEncrypt = rotatedAfter >= Number(stamped[1] || 0) && !asked.has(s)
            if (reEncrypt) asked.add(s)
            return { plain: text.slice(text.indexOf(':') + 1), reEncrypt }
          }
        }
      }
    }

    it('opens ciphertext written by the synchronous API without rewriting it', async () => {
      // Ciphertext an older (sync-API) build wrote: same bytes, same OS key,
      // so the async path must read it and leave the file exactly as it was.
      const secure = join(dir, 'secure-store.json')
      const bytes = JSON.stringify({ 'domino:llm-config': enc('{"apiKey":"k"}') })
      await writeFile(secure, bytes)
      const kv = open()
      expect(await kv.get('domino:llm-config')).toBe('{"apiKey":"k"}')
      await kv.flush()
      expect(await readFile(secure, 'utf-8')).toBe(bytes)
      expect(await kv.keyStatus()).toMatchObject({
        undecryptableKeys: [],
        temporarilyLocked: false
      })
    })

    it('re-encrypts a secret whose key the OS says has rotated', async () => {
      const { cipher: rotating, rotate } = rotatingCipher()
      const seed = new KvStore({ dir, cipher: rotating, debounceMs: 5 })
      await seed.set('domino:llm-config', '{"apiKey":"k"}')
      await seed.flush()
      const secure = join(dir, 'secure-store.json')
      const before = JSON.parse(await readFile(secure, 'utf-8')) as Record<string, string>
      expect(before['domino:llm-config']).toBe(gen(1, '{"apiKey":"k"}'))
      // The key rotates; the next read of the old bytes is told to rewrite them.
      rotate()
      const reopened = new KvStore({ dir, cipher: rotating, debounceMs: 5 })
      expect(await reopened.get('domino:llm-config')).toBe('{"apiKey":"k"}')
      await reopened.flush()
      const after = JSON.parse(await readFile(secure, 'utf-8')) as Record<string, string>
      expect(after['domino:llm-config']).toBe(gen(2, '{"apiKey":"k"}')) // rewritten on the new key
      expect(after['domino:llm-config']).not.toBe(before['domino:llm-config'])
      // The rewrite proved itself (round-trip), so the OS is done asking.
      expect(
        await new KvStore({ dir, cipher: rotating, debounceMs: 5 }).get('domino:llm-config')
      ).toBe('{"apiKey":"k"}')
    })

    it('re-encrypts a bulk value whose key the OS says has rotated', async () => {
      const { cipher: rotating, rotate } = rotatingCipher()
      rotate() // the key already rotated before this store first read the file
      const key = 'domino:view:A|::auth:false'
      const file = join(dir, 'kv', bulkFileName(key))
      await mkdir(join(dir, 'kv'), { recursive: true })
      await writeFile(file, JSON.stringify({ k: key, e: enc('one') })) // stamped before the rotation
      const kv = new KvStore({ dir, cipher: rotating, debounceMs: 5 })
      expect(await kv.get(key)).toBe('one')
      await kv.flush()
      const body = JSON.parse(await readFile(file, 'utf-8')) as { k: string; e: string }
      expect(body.e).toBe(gen(1, 'one')) // re-encrypted through its own file
      expect(kv.dirty).toBe(false)
    })

    it('a save whose fresh ciphertext cannot be read back keeps the stored value', async () => {
      // The OS agrees to encrypt but hands back bytes nobody can open — the
      // save path must treat that as a failed write, not as a new value:
      // the working ciphertext stays on disk, the save waits as pending.
      const blind: Cipher = {
        available: async () => true,
        encrypt: async (v) => Buffer.from(`fresh:${v}`).toString('base64'),
        decrypt: async (s) => {
          const text = Buffer.from(s, 'base64').toString()
          if (text.startsWith('enc:')) return { plain: text.slice(4), reEncrypt: false }
          throw new Error('Error while decrypting the ciphertext provided to safeStorage')
        }
      }
      const secure = join(dir, 'secure-store.json')
      const bytes = JSON.stringify({ 'domino:llm-config': enc('old') })
      await writeFile(secure, bytes)
      const errors: string[] = []
      const kv = new KvStore({ dir, cipher: blind, debounceMs: 5, onError: (k) => errors.push(k) })
      await kv.set('domino:llm-config', 'new')
      await kv.flush()
      expect(await readFile(secure, 'utf-8')).toBe(bytes) // the old ciphertext still stands
      expect(errors).toContain('domino:llm-config') // the refused save is reported
      expect(await kv.get('domino:llm-config')).toBe('new') // the session still serves the save
      expect(kv.dirty).toBe(true) // and it stays owed until a cipher that works returns
    })

    it('a locked keyring keeps the stored value and answers again after the unlock', async () => {
      const state = { locked: true }
      const lockable: Cipher = {
        available: async () => true,
        encrypt: async (v) => enc(v),
        decrypt: async (s) => {
          if (state.locked) throw new TransientCipherError('temporarily unavailable')
          return { plain: dec(s), reEncrypt: false }
        }
      }
      const file = join(dir, 'kv', bulkFileName('domino:history:A|::auth:true'))
      await mkdir(join(dir, 'kv'), { recursive: true })
      await writeFile(
        file,
        JSON.stringify({ k: 'domino:history:A|::auth:true', e: enc('["yesterday"]') })
      )
      const kv = new KvStore({ dir, cipher: lockable, debounceMs: 5 })
      // Not readable right now — and not treated as absent either.
      expect(await kv.get('domino:history:A|::auth:true')).toBeNull()
      const status = await kv.keyStatus()
      expect(status.temporarilyLocked).toBe(true)
      expect(status.undecryptableKeys).toEqual([]) // nothing written off yet
      expect(kv.bulkStats().diskKeys).toBe(1) // the key is still known to be on disk
      await kv.flush()
      expect((await readFile(file, 'utf-8')).includes('"v"')).toBe(false) // no plaintext rewrite
      // The lock goes away: the same read succeeds, no restart needed.
      state.locked = false
      expect(await kv.get('domino:history:A|::auth:true')).toBe('["yesterday"]')
      expect((await kv.keyStatus()).undecryptableKeys).toEqual([])
    })

    it('bytes that will not open are kept, reported, and never rewritten', async () => {
      const dead: Cipher = {
        available: async () => true,
        encrypt: async (v) => enc(v),
        decrypt: async (s) => {
          // A keyring from a moved machine: its OWN bytes open, the foreign
          // ciphertext does not.
          const text = Buffer.from(s, 'base64').toString()
          if (!text.startsWith('enc:')) {
            throw new Error('Error while decrypting the ciphertext provided to safeStorage')
          }
          return { plain: text.slice(4), reEncrypt: false }
        }
      }
      const stored = 'bW92ZWQtYm95b25kLWtleQ==' // a ciphertext from another machine
      const secure = join(dir, 'secure-store.json')
      await writeFile(secure, JSON.stringify({ 'domino:llm-config': stored }))
      const kv = new KvStore({ dir, cipher: dead, debounceMs: 5 })
      expect(await kv.get('domino:llm-config')).toBeNull()
      expect((await kv.keyStatus()).undecryptableKeys).toEqual(['domino:llm-config'])
      // An unrelated write rewrites the secure file: the unreadable entry rides
      // along verbatim instead of being dropped as if it never existed.
      await kv.set('domino:history:A|::auth:false', 'h')
      await kv.flush()
      expect(JSON.parse(await readFile(secure, 'utf-8'))).toEqual({ 'domino:llm-config': stored })
      expect(kv.dirty).toBe(false)
    })

    it('does not downgrade an encrypted bulk value while the cipher is away', async () => {
      const key = 'domino:view:A|::auth:false'
      const file = join(dir, 'kv', bulkFileName(key))
      await mkdir(join(dir, 'kv'), { recursive: true })
      await writeFile(file, JSON.stringify({ k: key, e: enc('one') }))
      const kv = new KvStore({ dir, cipher: noCipher, debounceMs: 5 })
      await kv.set(key, 'two')
      await kv.flush()
      const body = JSON.parse(await readFile(file, 'utf-8')) as { v?: string; e?: string }
      expect(body.v, 'stored encrypted: never rewritten as plaintext').toBeUndefined()
      expect(typeof body.e).toBe('string')
      expect(await kv.get(key)).toBe('two') // memory serves the new value meanwhile
      expect(kv.dirty).toBe(true) // and the write waits for the keyring
    })

    it('holds an unreadable bulk entry in the secure file until it can move out', async () => {
      const held = 'bm90LW91cnMtY3lwaGVydGV4dA=='
      const secure = join(dir, 'secure-store.json')
      await writeFile(
        secure,
        JSON.stringify({ 'domino:llm-config': enc('{"apiKey":"k"}'), 'domino:screens:A|': held })
      )
      const state = { broken: true }
      const stubborn: Cipher = {
        available: async () => true,
        encrypt: async (v) => enc(v),
        decrypt: async (s) => {
          if (s === held) {
            if (state.broken) throw new Error('Error while decrypting the ciphertext')
            return { plain: Buffer.from(s, 'base64').toString(), reEncrypt: false }
          }
          return { plain: dec(s), reEncrypt: false }
        }
      }
      const kv = new KvStore({ dir, cipher: stubborn, debounceMs: 5 })
      expect(await kv.get('domino:llm-config')).toBe('{"apiKey":"k"}')
      expect(await kv.get('domino:screens:A|')).toBeNull()
      // A save forces the rewrite this key would otherwise be dropped by.
      await kv.set('domino:llm-config', '{"apiKey":"k2"}')
      await kv.flush()
      const after = JSON.parse(await readFile(secure, 'utf-8')) as Record<string, string>
      expect(Object.keys(after).sort()).toEqual(['domino:llm-config', 'domino:screens:A|'])
      expect(after['domino:screens:A|']).toBe(held)
      // Once it can be read it migrates out, and only then leaves the file.
      state.broken = false
      expect(await kv.get('domino:screens:A|')).toBe('not-ours-cyphertext')
      await kv.flush()
      const final = JSON.parse(await readFile(secure, 'utf-8')) as Record<string, string>
      expect(Object.keys(final)).toEqual(['domino:llm-config'])
      expect(await open().get('domino:screens:A|')).toBe('not-ours-cyphertext')
    })

    it('reads a sync-written KDE ciphertext once and never needs the sync API again', async () => {
      // electron/electron#55760: on KWallet the async provider reads a different
      // entry, so an older build's bytes need one sync read that re-encrypts
      // them onto the async key.
      const oldBytes = Buffer.from('sync:wallet-old').toString('base64')
      let legacyCalls = 0
      const migrated: Cipher = {
        available: async () => true,
        encrypt: async (v) => enc(v),
        decrypt: async (s) => {
          const text = Buffer.from(s, 'base64').toString()
          if (text.startsWith('sync:')) {
            throw new Error('Error while decrypting the ciphertext provided to safeStorage')
          }
          if (!text.startsWith('enc:')) throw new Error('bad ciphertext')
          return { plain: text.slice(4), reEncrypt: false }
        },
        legacyDecrypt: async (s) => {
          legacyCalls++
          const text = Buffer.from(s, 'base64').toString()
          return text.startsWith('sync:') ? text.slice(5) : null
        }
      }
      const secure = join(dir, 'secure-store.json')
      await writeFile(secure, JSON.stringify({ 'domino:llm-config': oldBytes }))
      const kv = new KvStore({ dir, cipher: migrated, debounceMs: 5 })
      expect(await kv.get('domino:llm-config')).toBe('wallet-old')
      await kv.flush()
      expect(legacyCalls).toBe(1)
      expect((await kv.keyStatus()).undecryptableKeys).toEqual([])
      const stored = JSON.parse(await readFile(secure, 'utf-8')) as Record<string, string>
      expect(stored['domino:llm-config']).toBe(enc('wallet-old')) // on the async key now
      // The original bytes wait in the pre-async backup until a LATER run
      // proves the replacement reads (a half-migrated wallet stays recoverable).
      expect(JSON.parse(await readFile(join(dir, 'secure-store.pre-async.json'), 'utf-8'))).toEqual(
        { 'domino:llm-config': oldBytes }
      )
      const reopened = new KvStore({ dir, cipher: migrated, debounceMs: 5 })
      expect(await reopened.get('domino:llm-config')).toBe('wallet-old')
      expect(legacyCalls).toBe(1) // idempotent: the rescue ran exactly once
      // This run read the replacement, so the backup has nothing left to keep.
      await expect(readFile(join(dir, 'secure-store.pre-async.json'), 'utf-8')).rejects.toThrow()
    })

    it('keeps the old ciphertext when a rotation rewrite does not read back', async () => {
      // The OS asked for a rewrite, but its own fresh bytes will not open.
      // The store must refuse the swap: persisting unopenable bytes over a
      // working ciphertext would turn a bad encrypt into a data loss.
      let decrypts = 0
      const stiff: Cipher = {
        available: async () => true,
        encrypt: async (v) => Buffer.from(`rot:${v}`).toString('base64'),
        decrypt: async (s) => {
          const text = Buffer.from(s, 'base64').toString()
          if (text.startsWith('enc:')) {
            if (++decrypts === 1) return { plain: text.slice(4), reEncrypt: true }
            return { plain: text.slice(4), reEncrypt: false }
          }
          throw new Error('Error while decrypting the ciphertext provided to safeStorage')
        }
      }
      const secure = join(dir, 'secure-store.json')
      await writeFile(secure, JSON.stringify({ 'domino:llm-config': enc('k') }))
      const errors: string[] = []
      const kv = new KvStore({ dir, cipher: stiff, debounceMs: 5, onError: (k) => errors.push(k) })
      expect(await kv.get('domino:llm-config')).toBe('k') // the value still serves
      await kv.flush()
      expect(errors).toContain('domino:llm-config') // the refused rewrite is reported
      expect(
        (JSON.parse(await readFile(secure, 'utf-8')) as Record<string, string>)['domino:llm-config']
      ).toBe(enc('k')) // the old bytes survive the failed rewrite
    })

    it('a failed decrypt leaves the secure file byte-identical, hash before and after', async () => {
      const dead: Cipher = {
        available: async () => true,
        encrypt: async (v) => enc(v),
        decrypt: async () => {
          throw new Error('Error while decrypting the ciphertext provided to safeStorage')
        }
      }
      const secure = join(dir, 'secure-store.json')
      const body = JSON.stringify({
        'domino:llm-config': 'bW92ZWQtYm95b25kLWtleQ==',
        'domino:token:A|': 'dG9rZW4tb3V0LW9mLXBsYWNl'
      })
      await writeFile(secure, body)
      const hash = (): Promise<string> =>
        readFile(secure).then((b) => createHash('sha256').update(b).digest('hex'))
      const before = await hash()
      const kv = new KvStore({ dir, cipher: dead, debounceMs: 5 })
      expect(await kv.get('domino:llm-config')).toBeNull()
      expect(await kv.get('domino:token:A|')).toBeNull()
      await kv.flush()
      expect(await hash()).toBe(before) // a failed read alone never rewrites the file
      expect((await kv.keyStatus()).undecryptableKeys.sort()).toEqual([
        'domino:llm-config',
        'domino:token:A|'
      ])
    })

    it('removing a secret this session could not read defers until a read can delete it', async () => {
      const secure = join(dir, 'secure-store.json')
      const stored = 'bW92ZWQtYm95b25kLWtleQ=='
      await writeFile(secure, JSON.stringify({ 'domino:token:A|': stored }))
      const state = { broken: true }
      const moody: Cipher = {
        available: async () => true,
        encrypt: async (v) => enc(v),
        decrypt: async (s) => {
          if (state.broken) throw new Error('Error while decrypting the ciphertext')
          return { plain: Buffer.from(s, 'base64').toString(), reEncrypt: false }
        }
      }
      const kv = new KvStore({ dir, cipher: moody, debounceMs: 5 })
      expect(await kv.get('domino:token:A|')).toBeNull() // classified unreadable first
      await kv.remove('domino:token:A|')
      expect(await kv.get('domino:token:A|')).toBeNull() // served as gone in-session
      await kv.flush()
      // The user's delete is real, but the cipher's failure is not a licence
      // to destroy bytes: the entry rides on until a read can open (and drop) it.
      expect(JSON.parse(await readFile(secure, 'utf-8'))).toEqual({ 'domino:token:A|': stored })
      expect((await kv.keyStatus()).undecryptableKeys).toEqual(['domino:token:A|'])
      state.broken = false
      expect(await kv.get('domino:token:A|')).toBeNull() // the deferred removal applies
      await kv.flush()
      expect(JSON.parse(await readFile(secure, 'utf-8'))).toEqual({})
      expect(await open().get('domino:token:A|')).toBeNull()
    })

    it('removing an unreadable bulk value keeps its file too', async () => {
      const key = 'domino:view:A|::auth:false'
      const file = join(dir, 'kv', bulkFileName(key))
      await mkdir(join(dir, 'kv'), { recursive: true })
      await writeFile(file, JSON.stringify({ k: key, e: 'bW92ZWQtYm95b25kLWtleQ==' }))
      const dead: Cipher = {
        available: async () => true,
        encrypt: async (v) => enc(v),
        decrypt: async () => {
          throw new Error('Error while decrypting the ciphertext')
        }
      }
      const kv = new KvStore({ dir, cipher: dead, debounceMs: 5 })
      await kv.remove(key) // removal reads first to know what it deletes; it cannot read → defer
      expect(await kv.get(key)).toBeNull()
      expect(kv.bulkStats().diskKeys).toBe(1) // the file survives the removal attempt
      const body = JSON.parse(await readFile(file, 'utf-8')) as { e?: string }
      expect(typeof body.e).toBe('string') // ciphertext intact
    })

    it('does not trust a rescued value whose re-encrypted copy will not open', async () => {
      // The KDE rescue must round-trip: if the freshly async-encrypted copy
      // cannot be decrypted back, the original stays and the key reports as
      // unreadable — no backup, no swap, no silent trust in the new key.
      const oldBytes = Buffer.from('sync:wallet-old').toString('base64')
      const secure = join(dir, 'secure-store.json')
      await writeFile(secure, JSON.stringify({ 'domino:llm-config': oldBytes }))
      let legacyCalls = 0
      const brokenKde: Cipher = {
        available: async () => true,
        encrypt: async (v) => enc(v),
        decrypt: async () => {
          // nothing opens through the async provider, not even its own write
          throw new Error('Error while decrypting the ciphertext provided to safeStorage')
        },
        legacyDecrypt: async (s) => {
          legacyCalls++
          const text = Buffer.from(s, 'base64').toString()
          return text.startsWith('sync:') ? text.slice(5) : null
        }
      }
      const kv = new KvStore({ dir, cipher: brokenKde, debounceMs: 5 })
      expect(await kv.get('domino:llm-config')).toBeNull()
      expect(legacyCalls).toBe(1)
      expect((await kv.keyStatus()).undecryptableKeys).toEqual(['domino:llm-config'])
      await kv.flush()
      expect(JSON.parse(await readFile(secure, 'utf-8'))).toEqual({
        'domino:llm-config': oldBytes
      }) // original untouched
      await expect(readFile(join(dir, 'secure-store.pre-async.json'), 'utf-8')).rejects.toThrow()
    })
  })

  describe('pending removals across restarts', () => {
    const BULK = 'domino:history:A|::auth:true'
    const SECRET = 'domino:token:A|'
    // `dir` is re-made per test: every path is resolved lazily.
    const pendingPath = (): string => join(dir, 'kv', 'pending-removals.json')
    const bulkFile = (): string => join(dir, 'kv', bulkFileName(BULK))
    /** The names on the pending file; empty when the file is absent (nothing owed). */
    const pendingNames = async (): Promise<string[]> => {
      try {
        const parsed: unknown = JSON.parse(await readFile(pendingPath(), 'utf-8'))
        return Array.isArray(parsed) ? [...(parsed as string[])].sort() : []
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []
        throw err
      }
    }
    /** A keyring that can lock and unlock: while locked, every cipher call rejects "temporarily". */
    const lockable = (state: { locked: boolean }): Cipher => ({
      available: async () => true,
      encrypt: async (v) => {
        if (state.locked) throw new TransientCipherError('temporarily unavailable')
        return enc(v)
      },
      decrypt: async (s) => {
        if (state.locked) throw new TransientCipherError('temporarily unavailable')
        return { plain: dec(s), reEncrypt: false }
      }
    })

    it('a remove during a lock keeps the bytes and records only the name', async () => {
      const state = { locked: false }
      const seed = new KvStore({ dir, cipher: lockable(state), debounceMs: 5 })
      await seed.set(BULK, 'SENTINEL-VALUE')
      await seed.set(SECRET, 'sk-SUPERSECRET-42')
      await seed.flush()
      state.locked = true
      const kv = new KvStore({ dir, cipher: lockable(state), debounceMs: 5 })
      expect(await kv.get(BULK)).toBeNull() // classified locked first, as any app read does
      expect(await kv.get(SECRET)).toBeNull()
      await kv.remove(BULK)
      await kv.remove(SECRET)
      await kv.remove(BULK) // removing twice cannot double the name
      await kv.flush()
      // The bytes are still there — a cipher failure may not pose as a delete…
      const body = JSON.parse(await readFile(bulkFile(), 'utf-8')) as { e?: string }
      expect(typeof body.e).toBe('string')
      expect(JSON.parse(await readFile(join(dir, 'secure-store.json'), 'utf-8'))).toHaveProperty(
        SECRET
      )
      // …but the removal is written down, and the session serves the keys as gone.
      expect(await pendingNames()).toEqual([BULK, SECRET])
      expect(await kv.get(BULK)).toBeNull()
      expect(await kv.get(SECRET)).toBeNull()
      // 0600, like every other stored file.
      expect(((await stat(pendingPath())).mode & 0o077) === 0).toBe(true)
    })

    it('records nothing but key names: no value, no ciphertext', async () => {
      const state = { locked: false }
      const seed = new KvStore({ dir, cipher: lockable(state), debounceMs: 5 })
      await seed.set(BULK, 'SENTINEL-BULK-VALUE')
      await seed.flush()
      state.locked = true
      const kv = new KvStore({ dir, cipher: lockable(state), debounceMs: 5 })
      await kv.remove(BULK) // a locked remove: deferral is what gets persisted
      const raw = await readFile(pendingPath(), 'utf-8')
      const names: unknown = JSON.parse(raw)
      expect(names).toEqual([BULK]) // the exact shape: an array of names, nothing else
      expect((names as unknown[]).every((n) => typeof n === 'string')).toBe(true)
      expect(raw).not.toContain('SENTINEL-BULK-VALUE')
      expect(raw).not.toContain(enc('SENTINEL-BULK-VALUE'))
    })

    it('a restart with the keyring unlocked lands the removal at load and empties the list', async () => {
      // Disk as a locked session would leave it: bytes on disk, names pending.
      await mkdir(join(dir, 'kv'), { recursive: true })
      await writeFile(bulkFile(), JSON.stringify({ k: BULK, e: enc('SENTINEL-VALUE') }))
      await writeFile(
        join(dir, 'secure-store.json'),
        JSON.stringify({ [SECRET]: enc('sk-SUPERSECRET-42') })
      )
      await writeFile(pendingPath(), JSON.stringify([BULK, SECRET]))
      const state = { locked: false }
      const kv = new KvStore({ dir, cipher: lockable(state), debounceMs: 5 })
      expect(await kv.get(BULK)).toBeNull() // the load itself deleted it…
      expect(await kv.get(SECRET)).toBeNull()
      await expect(readFile(bulkFile(), 'utf-8')).rejects.toThrow() // …the file went at load…
      await kv.flush()
      expect(JSON.parse(await readFile(join(dir, 'secure-store.json'), 'utf-8'))).toEqual({})
      expect(await pendingNames()).toEqual([]) // …and the owed list is empty again
      expect(await kv.entries()).toEqual([])
      expect(await kv.keyStatus()).toEqual({
        encryptionAvailable: true,
        unencryptedKeys: [],
        undecryptableKeys: [],
        temporarilyLocked: false
      })
    })

    it('a lock that outlives the restart keeps the list and retries on the next start', async () => {
      await mkdir(join(dir, 'kv'), { recursive: true })
      await writeFile(bulkFile(), JSON.stringify({ k: BULK, e: enc('SENTINEL-VALUE') }))
      await writeFile(pendingPath(), JSON.stringify([BULK]))
      const state = { locked: true }
      const first = new KvStore({ dir, cipher: lockable(state), debounceMs: 5 })
      expect(await first.get(BULK)).toBeNull()
      expect(await pendingNames()).toEqual([BULK]) // the lock held: the name stays owed…
      const body = JSON.parse(await readFile(bulkFile(), 'utf-8')) as { e?: string }
      expect(typeof body.e).toBe('string') // …and so do the bytes
      expect((await first.keyStatus()).temporarilyLocked).toBe(true)
      await first.flush()
      expect(await pendingNames()).toEqual([BULK])
      // The next start tries again — and this one can delete for real.
      state.locked = false
      const second = new KvStore({ dir, cipher: lockable(state), debounceMs: 5 })
      expect(await second.get(BULK)).toBeNull()
      await expect(readFile(bulkFile(), 'utf-8')).rejects.toThrow()
      expect(await pendingNames()).toEqual([])
    })

    it('a corrupt pending file is ignored and the rest of the store keeps working', async () => {
      const seed = open()
      await seed.set(BULK, 'intact')
      await seed.flush()
      await writeFile(pendingPath(), '{not json')
      const logs: string[] = []
      const kv = open({ log: (m) => logs.push(m) })
      expect(await kv.get(BULK)).toBe('intact') // the store reads and writes as usual
      expect(logs.join('\n')).toContain('pending removals') // the dead file is noted…
      await kv.set(BULK, 'still working')
      await kv.flush()
      expect(await open().get(BULK)).toBe('still working')
      // …and the unusable file is replaced by the (empty) truth: no debris.
      await expect(readFile(pendingPath(), 'utf-8')).rejects.toThrow()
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
