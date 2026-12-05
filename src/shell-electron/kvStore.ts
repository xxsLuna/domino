import { createHash } from 'node:crypto'
import {
  copyFile,
  mkdir,
  readdir,
  readFile,
  rename,
  stat,
  unlink,
  writeFile
} from 'node:fs/promises'
import { join } from 'node:path'

/**
 * The main-process key/value store behind the renderer's `secure` bridge.
 *
 * It used to be ONE encrypted JSON file that every get re-read and every set
 * re-read, re-encrypted, pretty-printed and rewrote — with screens, views,
 * history and graphs all inside, a few MB of disk + DPAPI work per tap, every
 * op queued behind the last. Now:
 *
 * - Bulk values live in memory behind a byte budget (see `maxBulkBytes`): a
 *   cold start reads the freshest files first and stops at the budget, and
 *   once full the least recently used CLEAN value is dropped to make room —
 *   its per-key file is up to date and stays the source of truth, so a later
 *   get re-reads it on demand, byte-identical. A value with a pending write
 *   is never dropped: only what is already on disk can be evicted.
 * - Secrets (BYOK keys, per-domino LLM overrides, auth tokens) stay in the
 *   encrypted `secure-store.json`, written compactly on a short debounce.
 *   When the OS cipher is NOT available the store refuses to write a secret
 *   in plaintext (a user believes the keychain protects it): the value lives
 *   in memory for this session only and `keyStatus()` reports the situation
 *   so the UI can say so. A legacy `plain:…` value from an older build keeps
 *   working (read, reported, never rewritten).
 * - Everything else is bulk: one small file per key under `kv/`, written on
 *   its own debounce, so a history write rewrites only the history. Every
 *   bulk value is encrypted whenever the OS cipher is available — views,
 *   history and page blobs embed records, and [data] / API snapshots are
 *   private response bodies; before the split they all lived in the
 *   encrypted file. Per-key files keep that cheap. Older plaintext files
 *   still load and are re-encrypted on their next write.
 * - Existing installs migrate on first load: bulk keys move out of the
 *   secure file once.
 * - A corrupt secure file is copied aside (`secure-store.corrupt-<ts>.json`)
 *   and the store starts empty instead of refusing every write forever.
 * - A secure file that exists but can't be READ (EBUSY / EPERM from an
 *   antivirus or backup lock, EACCES) is never overwritten from an empty
 *   start: every write first re-reads it and merges what is on disk under
 *   the in-memory secrets; while it stays unreadable, secret writes wait.
 * - Write failures are reported through `onError` (the renderer surfaces
 *   them); `flush()` writes everything pending — call it before quitting.
 */

export interface Cipher {
  available(): boolean
  /** plain → base64 ciphertext */
  encrypt(value: string): string
  /** base64 ciphertext → plain (throws when it can't) */
  decrypt(stored: string): string
}

/** What the renderer needs to know about secret persistence (Settings). */
export interface KeyStatus {
  /** False when the OS cipher can't encrypt: a saved secret lives for this session only. */
  encryptionAvailable: boolean
  /** Secret keys an older build left on disk unencrypted (`plain:…`). */
  unencryptedKeys: string[]
}

export interface KvStoreOptions {
  /** userData directory. */
  dir: string
  cipher: Cipher
  /** Write debounce; default 250ms. */
  debounceMs?: number
  /**
   * Byte budget for bulk values held in memory; default
   * `DEFAULT_BULK_BUDGET_BYTES`, `Infinity` to keep everything. Past the
   * budget the least recently used clean values are evicted back to their
   * per-key files and re-read on the next get. Secrets never count against
   * it and are never evicted.
   */
  maxBulkBytes?: number
  onError?: (key: string, err: Error) => void
  log?: (message: string) => void
}

/** What the bulk cache may hold by default: 32 MiB of values. */
export const DEFAULT_BULK_BUDGET_BYTES = 32 * 1024 * 1024

/**
 * The budget accounting unit: a V8 string costs up to two bytes per character
 * (UTF-16 for non-Latin1 text — this app's payloads carry Korean), so the
 * estimate is deliberately conservative: staying under it keeps the values'
 * real RSS contribution under it too.
 */
export function estimateBulkBytes(key: string, value: string): number {
  return 2 * (key.length + value.length)
}

/** Keys that must stay in the encrypted single file. */
export function isSecretKey(key: string): boolean {
  return (
    key === 'domino:llm-config' ||
    key.startsWith('domino:llm-config:') ||
    key.startsWith('domino:token:')
  )
}

/**
 * Bulk keys whose values are private response data: [api] bodies, [data]
 * source bodies (the same kind of data), session variables and feeds. Every
 * bulk value is encrypted when the cipher is available (see writeBulk); this
 * names the ones that hold response bodies by design.
 */
export function isSensitiveBulkKey(key: string): boolean {
  return (
    key.startsWith('domino:apisnaps:') ||
    key.startsWith('domino:datasnaps:') ||
    key.startsWith('domino:sessionvars:') ||
    key.startsWith('domino:feeds:')
  )
}

const SECURE_FILE = 'secure-store.json'
const BULK_DIR = 'kv'

/** One bulk file per key; the name is a hash so any key is a safe filename. */
export function bulkFileName(key: string): string {
  return `${createHash('sha1').update(key).digest('hex')}.json`
}

interface BulkFile {
  k: string
  /** plain value */
  v?: string
  /** encrypted value (base64), for sensitive keys */
  e?: string
}

export class KvStore {
  /** secret key → stored form (base64 ciphertext; legacy builds also wrote `plain:…`). */
  private secrets = new Map<string, string>()
  /**
   * Secret key → plain value. A read cache, and the sole home of secrets set
   * while the OS cipher was unavailable: those are never written to disk
   * (plaintext would promise a protection the OS keyring is not providing),
   * so they simply live here for the rest of the session.
   */
  private readonly secretPlain = new Map<string, string>()
  /** Legacy `plain:…` secrets on load are reported once, through `log`. */
  private legacyPlainWarned = false
  /**
   * bulk key → plain value, least recently used FIRST: the map order is the
   * eviction order. Only CLEAN values (the file on disk matches) and values
   * mid-flush live here; reads re-populate it, `enforceBudget` drains it.
   */
  private readonly bulk = new Map<string, string>()
  /** bulk key → its `estimateBulkBytes` share, present for every cached key. */
  private readonly bulkBytesByKey = new Map<string, number>()
  /** What `bulkBytesByKey` adds up to. */
  private bulkMemory = 0
  /** Bulk keys whose per-key file holds the current value (an evicted one reads back from it). */
  private readonly onDisk = new Set<string>()
  /** Secrets removed in memory while the file was unreadable — they stay removed on merge. */
  private readonly removedSecrets = new Set<string>()
  /** Bulk keys whose file must be (re)written or deleted. */
  private readonly dirtyBulk = new Set<string>()
  /**
   * Bulk keys mid-flush: the value being written (undefined = a removal).
   * Neither the eviction nor the read path may treat these as clean — the
   * disk copy is stale until the pass ends.
   */
  private readonly inFlight = new Map<string, string | undefined>()
  private readonly budget: number
  private loaded: Promise<void> | null = null
  private secretsDirty = false
  /**
   * The secure file exists but could not be read (a lock, a permission
   * error): what is in memory is NOT the whole store, so it must never be
   * written over the file until a re-read succeeds.
   */
  private secretsUnreadable = false
  private timer: ReturnType<typeof setTimeout> | null = null
  private writing: Promise<void> = Promise.resolve()

  constructor(private readonly opts: KvStoreOptions) {
    const budget = opts.maxBulkBytes ?? 0
    this.budget = budget > 0 ? budget : DEFAULT_BULK_BUDGET_BYTES
  }

  private get securePath(): string {
    return join(this.opts.dir, SECURE_FILE)
  }

  private get bulkDir(): string {
    return join(this.opts.dir, BULK_DIR)
  }

  private load(): Promise<void> {
    if (!this.loaded) this.loaded = this.doLoad()
    return this.loaded
  }

  private async doLoad(): Promise<void> {
    await this.loadBulk()
    await this.loadSecrets()
  }

  private async loadSecrets(): Promise<void> {
    const data = await this.readSecrets()
    if (data) this.absorbSecrets(data)
    if (this.secretsDirty || this.dirtyBulk.size) this.schedule()
  }

  /**
   * Read and parse the secure file. Missing → `{}` (a fresh store). Unreadable
   * → null, with `secretsUnreadable` set. Corrupt → copied aside and `{}`;
   * when even the copy fails it counts as unreadable (never overwritten).
   */
  private async readSecrets(): Promise<Record<string, unknown> | null> {
    let raw: string
    try {
      raw = await readFile(this.securePath, 'utf-8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        this.secretsUnreadable = false
        return {}
      }
      this.secretsUnreadable = true
      this.opts.log?.(`secure store unreadable: ${(err as Error).message}`)
      return null
    }
    try {
      const parsed: unknown = JSON.parse(raw)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        this.secretsUnreadable = false
        return parsed as Record<string, unknown>
      }
    } catch {
      /* corrupt — handled below */
    }
    // Keep the bytes (a BYOK key may still be recoverable), start clean.
    const aside = join(this.opts.dir, `secure-store.corrupt-${Date.now()}.json`)
    try {
      await copyFile(this.securePath, aside)
      this.opts.log?.(`secure store was corrupt; kept a copy at ${aside}`)
      this.secretsUnreadable = false
      return {}
    } catch (err) {
      // No copy, no overwrite: the only bytes of the BYOK key stay put.
      this.secretsUnreadable = true
      this.opts.log?.(
        `secure store corrupt and could not be copied aside: ${(err as Error).message}`
      )
      return null
    }
  }

  /**
   * Take the secure file's entries in. Keys already in memory win (they are
   * newer), keys removed in memory stay removed; bulk keys older builds kept
   * there migrate out to their own files.
   */
  private absorbSecrets(data: Record<string, unknown>): void {
    for (const [key, stored] of Object.entries(data)) {
      if (typeof stored !== 'string') continue
      if (isSecretKey(key)) {
        // In-memory wins (newer), including session-only secrets: a disk copy
        // of a key set without a cipher is exactly the stale value that was
        // dropped on disk, and must not resurrect.
        const inMemory = this.secrets.has(key) || this.secretPlain.has(key)
        if (!inMemory && !this.removedSecrets.has(key)) this.secrets.set(key, stored)
        if (stored.startsWith('plain:') && !this.legacyPlainWarned) {
          this.legacyPlainWarned = true
          // Older builds wrote this prefix when the OS cipher was missing.
          // The value keeps working (decode strips it); `keyStatus` tells the
          // UI so the user is warned, and it is never rewritten here.
          this.opts.log?.(`secure store holds a legacy unencrypted secret (${key})`)
        }
        continue
      }
      // Migration: bulk data that older builds kept in the secure file. A
      // per-key file (loaded or evicted-lazy) is newer and wins; the value
      // is pending until its file lands, so it is cached and marked dirty.
      const plain = this.decode(stored)
      if (plain !== null && !this.onDisk.has(key) && !this.bulk.has(key)) {
        this.remember(key, plain)
        this.dirtyBulk.add(key)
      }
      this.secretsDirty = true
    }
  }

  /** The file was unreadable: try again, merging what is on disk under memory. */
  private async retrySecrets(): Promise<boolean> {
    if (!this.secretsUnreadable) return true
    const data = await this.readSecrets()
    if (!data) return false
    this.absorbSecrets(data)
    this.removedSecrets.clear()
    return true
  }

  /**
   * One pass over the bulk directory: every intact file is remembered as
   * "on disk", and the freshest (by file mtime — the only recency a cold
   * start has) are cached, newest first, until the budget is spent. The
   * rest are read back on demand, so a store larger than the budget costs
   * a directory listing and one read per file, not its whole byte count:
   * a value that does not fit the budget is parsed and dropped on the spot.
   */
  private async loadBulk(): Promise<void> {
    let names: string[]
    try {
      names = await readdir(this.bulkDir)
    } catch {
      return // no bulk directory yet
    }
    const files = await Promise.all(
      names
        .filter((n) => n.endsWith('.json'))
        .map(async (name) => {
          const file = join(this.bulkDir, name)
          try {
            return { file, mtimeMs: (await stat(file)).mtimeMs }
          } catch {
            return null // vanished mid-listing
          }
        })
    )
    type Loaded = { key: string; plain: string; mtimeMs: number }
    const keep: Loaded[] = []
    let bytes = 0
    const ordered = files
      .filter((f): f is { file: string; mtimeMs: number } => f !== null)
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
    for (const entry of ordered) {
      let plain: string | null = null
      let key: string | null = null
      try {
        const parsed = JSON.parse(await readFile(entry.file, 'utf-8')) as BulkFile
        if (parsed && typeof parsed.k === 'string') {
          key = parsed.k
          if (typeof parsed.v === 'string') plain = parsed.v
          else if (typeof parsed.e === 'string') plain = this.decode(parsed.e)
        }
      } catch {
        /* a torn or foreign file — skip it */
      }
      if (key === null || plain === null) continue
      this.onDisk.add(key)
      // Read freshest first, so the budget goes to the likeliest reuse; a
      // value that does not fit the budget is dropped here, not cached and
      // drained. (The first, freshest file is kept even alone over budget —
      // same exemption enforceBudget gives it.)
      if (keep.length && bytes + estimateBulkBytes(key, plain) > this.budget) continue
      keep.push({ key, plain, mtimeMs: entry.mtimeMs })
      bytes += estimateBulkBytes(key, plain)
    }
    // Cache oldest-first (descending mtime came out newest-first): the bulk
    // map's insertion order is the eviction order.
    keep.sort((a, b) => a.mtimeMs - b.mtimeMs)
    for (const f of keep) this.remember(f.key, f.plain)
  }

  /** Cache a value known to be intact on disk (or about to be written), at the LRU's fresh end. */
  private remember(key: string, plain: string): void {
    this.bulkMemory -= this.bulkBytesByKey.get(key) ?? 0
    this.bulk.delete(key) // re-insert: map order is the eviction order
    this.bulk.set(key, plain)
    const bytes = estimateBulkBytes(key, plain)
    this.bulkBytesByKey.set(key, bytes)
    this.bulkMemory += bytes
  }

  /** Drop a value from the cache; its file (current, or pending removal) stays the record. */
  private drop(key: string): void {
    this.bulkMemory -= this.bulkBytesByKey.get(key) ?? 0
    this.bulkBytesByKey.delete(key)
    this.bulk.delete(key)
  }

  /**
   * Drain the cache back to the budget, evicting the least recently used
   * CLEAN values first. A pending write is never evicted (its bytes exist
   * nowhere else), and the freshest entry stays even over budget — one
   * value bigger than the whole cap must not re-read its file on every get.
   */
  private enforceBudget(): void {
    if (this.bulkMemory <= this.budget) return
    let freshest: string | undefined
    for (const key of this.bulk.keys()) freshest = key
    for (const key of [...this.bulk.keys()]) {
      if (this.bulkMemory <= this.budget) return
      if (key === freshest) return // everything left is pending, or the one entry in use
      if (this.dirtyBulk.has(key) || this.inFlight.has(key)) continue
      this.drop(key)
    }
  }

  /** Stored secret form → plain (null when it can't be decrypted). */
  private decode(stored: string): string | null {
    // A legacy `plain:` value (older build, no cipher) keeps working: strip
    // the marker and hand back the key — the user is warned, not orphaned.
    if (stored.startsWith('plain:')) return stored.slice(6)
    if (!this.opts.cipher.available()) return stored
    try {
      return this.opts.cipher.decrypt(stored)
    } catch {
      return null
    }
  }

  /**
   * Plain → stored form. Only ever called with the cipher available: an
   * unavailable cipher means the secret is kept session-only instead (see
   * `set`) — the old `plain:` write path would have left a BYOK key readable
   * on disk while the user believed the keychain protected it.
   */
  private encode(value: string): string {
    return this.opts.cipher.encrypt(value)
  }

  async get(key: string): Promise<string | null> {
    await this.load()
    if (isSecretKey(key)) {
      const cached = this.secretPlain.get(key)
      if (cached !== undefined) return cached
      // Values reappear once the lock on the file is released.
      if (!this.secrets.has(key) && this.secretsUnreadable) await this.retrySecrets()
      const stored = this.secrets.get(key)
      if (stored === undefined) return null
      const plain = this.decode(stored)
      if (plain !== null) this.secretPlain.set(key, plain)
      return plain
    }
    return this.readBulk(key)
  }

  /**
   * Serve one bulk value: the cache first, then the per-key file of an
   * evicted one (which re-enters the cache at the fresh end). A key with a
   * pending write answers from memory alone — a value pending removal must
   * not resurrect from the stale file still sitting on disk.
   */
  private async readBulk(key: string): Promise<string | null> {
    if (this.dirtyBulk.has(key) || this.inFlight.has(key)) return this.bulk.get(key) ?? null
    const hit = this.bulk.get(key)
    if (hit !== undefined) {
      this.remember(key, hit) // touch: moves to the fresh end of the LRU
      return hit
    }
    if (!this.onDisk.has(key)) return null // never set (or its file is gone): no probe
    const plain = await this.readBulkFile(key)
    if (plain === null) return null
    // A set or remove that landed during the read outranks the disk copy.
    if (this.dirtyBulk.has(key) || this.inFlight.has(key)) return this.bulk.get(key) ?? null
    if (!this.onDisk.has(key)) return null // its removal flushed mid-read
    this.remember(key, plain)
    this.enforceBudget()
    return plain
  }

  /** Read one bulk file; a missing or torn one takes the key out of `onDisk`. */
  private async readBulkFile(key: string): Promise<string | null> {
    try {
      const parsed = JSON.parse(
        await readFile(join(this.bulkDir, bulkFileName(key)), 'utf-8')
      ) as BulkFile
      if (parsed && typeof parsed.k === 'string' && parsed.k === key) {
        if (typeof parsed.v === 'string') return parsed.v
        if (typeof parsed.e === 'string') {
          const plain = this.decode(parsed.e)
          if (plain !== null) return plain
        }
      }
    } catch {
      /* gone or torn */
    }
    this.onDisk.delete(key)
    return null
  }

  async getMany(keys: string[]): Promise<Array<string | null>> {
    await this.load()
    return Promise.all(keys.map((key) => this.get(key)))
  }

  async set(key: string, value: string): Promise<void> {
    await this.load()
    if (isSecretKey(key)) {
      if (this.opts.cipher.available()) {
        this.secrets.set(key, this.encode(value))
        this.secretsDirty = true
      } else {
        // No OS cipher: refuse to write the secret in plaintext. The value
        // lives in `secretPlain` for this session (every read of it — this
        // one and the app's own API calls — answers from there), and any
        // older stored copy is dropped so a stale key cannot resurface on
        // the next start claiming to be protected.
        if (this.secrets.delete(key)) this.secretsDirty = true
      }
      this.secretPlain.set(key, value)
      this.removedSecrets.delete(key)
    } else {
      // Cached at the fresh end and marked dirty BEFORE the budget drain:
      // this value exists only in memory until the debounce writes it.
      this.remember(key, value)
      this.dirtyBulk.add(key)
      this.enforceBudget()
    }
    this.schedule()
  }

  async remove(key: string): Promise<void> {
    await this.load()
    if (isSecretKey(key)) {
      if (this.secrets.delete(key)) this.secretsDirty = true
      this.secretPlain.delete(key)
      if (this.secretsUnreadable) {
        this.removedSecrets.add(key)
        this.secretsDirty = true
      }
    } else {
      // The tombstone rides the flush; the value (if still cached) leaves
      // the budget accounting with it, the file on the next pass.
      this.drop(key)
      this.dirtyBulk.add(key)
    }
    this.schedule()
  }

  async entries(): Promise<Array<[string, string]>> {
    await this.load()
    const out: Array<[string, string]> = []
    // `secretPlain` also holds session-only secrets (set without a cipher):
    // they are real values the app is running on, so management sees them.
    const secretKeys = new Set([...this.secrets.keys(), ...this.secretPlain.keys()])
    for (const key of secretKeys) {
      const plain = await this.get(key)
      if (plain !== null) out.push([key, plain])
    }
    // Cached bulk values, then the evicted ones: storage management sizes
    // every key, so a value back on disk is read from it — read-only, the
    // cache (and the budget) stays untouched.
    for (const entry of this.bulk) out.push(entry)
    for (const key of this.onDisk) {
      if (this.bulk.has(key) || this.dirtyBulk.has(key) || this.inFlight.has(key)) continue
      const plain = await this.readBulkFile(key)
      if (plain !== null) out.push([key, plain])
    }
    return out
  }

  /**
   * Bulk-cache accounting for diagnostics and tests (after the store has
   * loaded). `memoryBytes` is the `estimateBulkBytes` sum the budget applies
   * to; pending writes can put it over the budget until their pass lands.
   */
  bulkStats(): { budgetBytes: number; memoryBytes: number; cachedKeys: number; diskKeys: number } {
    return {
      budgetBytes: this.budget,
      memoryBytes: this.bulkMemory,
      cachedKeys: this.bulk.size,
      diskKeys: this.onDisk.size
    }
  }

  /** Cached bulk keys in eviction order (first one out when the budget drains). */
  bulkCachedKeys(): string[] {
    return [...this.bulk.keys()]
  }

  /**
   * Secret-persistence status for the UI (Settings): whether a save can be
   * encrypted at all right now, and which keys an older build left on disk
   * unencrypted. The renderer translates both into a warning line.
   */
  async keyStatus(): Promise<KeyStatus> {
    await this.load()
    return {
      encryptionAvailable: this.opts.cipher.available(),
      unencryptedKeys: [...this.secrets.entries()]
        .filter(([, stored]) => stored.startsWith('plain:'))
        .map(([key]) => key)
    }
  }

  /** Anything not yet on disk? */
  get dirty(): boolean {
    return this.secretsDirty || this.dirtyBulk.size > 0
  }

  private schedule(): void {
    if (this.timer !== null) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = null
      void this.flush()
    }, this.opts.debounceMs ?? 250)
    this.timer.unref?.()
  }

  /** Write everything pending; one write pass at a time. */
  flush(): Promise<void> {
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
    const run = this.writing.then(() => this.writePending())
    this.writing = run.catch(() => undefined)
    return run
  }

  private async writePending(): Promise<void> {
    await this.load()
    const keys = [...this.dirtyBulk]
    this.dirtyBulk.clear()
    let bulkOk = true
    if (keys.length) {
      // The flush values are captured here, before the first await: from
      // this point to the pass's end the keys are in flight — neither a new
      // eviction nor a new set may rewrite what this pass owes the disk.
      for (const key of keys) this.inFlight.set(key, this.bulk.get(key))
      try {
        await mkdir(this.bulkDir, { recursive: true })
        bulkOk = (
          await Promise.all(keys.map((key) => this.writeBulk(key, this.inFlight.get(key))))
        ).every(Boolean)
      } catch (err) {
        for (const key of keys) this.dirtyBulk.add(key)
        this.report(BULK_DIR, err)
        bulkOk = false
      } finally {
        this.inFlight.clear()
      }
    }
    // Everything this pass made clean is now eviction-eligible again: drain
    // any backlog the pending writes left above the budget.
    this.enforceBudget()
    // Never drop migrated bulk keys from the secure file before they landed
    // in their own files: the secure rewrite waits for a clean bulk pass.
    if (this.secretsDirty && bulkOk) {
      // Never write over a file we could not read: re-read and merge first;
      // still unreadable → keep everything pending and say so.
      if (!(await this.retrySecrets())) {
        this.report('secure-store', new Error('secure store is unreadable; not overwriting it'))
        return
      }
      this.secretsDirty = false
      const data: Record<string, string> = Object.fromEntries(this.secrets)
      try {
        await atomicWrite(this.securePath, JSON.stringify(data))
      } catch (err) {
        this.secretsDirty = true
        this.report('secure-store', err)
      }
    }
  }

  /** Write (or unlink) one bulk key; `value` is the snapshot the pass captured. */
  private async writeBulk(key: string, value: string | undefined): Promise<boolean> {
    const file = join(this.bulkDir, bulkFileName(key))
    try {
      if (value === undefined) {
        await unlink(file).catch((err: NodeJS.ErrnoException) => {
          if (err.code !== 'ENOENT') throw err
        })
        this.onDisk.delete(key)
        return true
      }
      // Encrypted whenever the cipher is there (every bulk value may hold
      // records); plain only where the OS offers no cipher at all.
      const body: BulkFile = this.opts.cipher.available()
        ? { k: key, e: this.opts.cipher.encrypt(value) }
        : { k: key, v: value }
      await atomicWrite(file, JSON.stringify(body))
      this.onDisk.add(key)
      return true
    } catch (err) {
      this.dirtyBulk.add(key) // retried on the next pass
      this.report(key, err)
      return false
    }
  }

  private report(key: string, err: unknown): void {
    const error = err instanceof Error ? err : new Error(String(err))
    this.opts.log?.(`storage write failed for ${key}: ${error.message}`)
    try {
      this.opts.onError?.(key, error)
    } catch {
      /* reporting must not break the store */
    }
  }
}

/** Temp file + rename: a crash never leaves a half-written file; 0600 keeps it this user's. */
async function atomicWrite(dest: string, body: string): Promise<void> {
  const tmp = `${dest}.${process.pid}.tmp`
  await writeFile(tmp, body, { encoding: 'utf-8', mode: 0o600 })
  await rename(tmp, dest)
}
