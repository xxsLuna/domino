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
 *
 * The cipher is ASYNCHRONOUS (Electron 45 deprecated the synchronous
 * `safeStorage` methods and removes them in 46), and that changes what a
 * failure may prove: an early `available() === false` can be a key provider
 * that simply has not started yet, so NO cipher outcome — unavailable,
 * transient rejection, permanent rejection — is ever treated as "this value
 * is gone". The rules that keep that promise:
 *
 * 1. A read result distinguishes absent from unreadable (`StoredRead`), so
 *    no path can "clean up" a value merely because it could not open it.
 * 2. A save that cannot encrypt is kept as a pending save: memory serves it,
 *    the stored bytes stay, and `flush()` retries the encryption (after
 *    awaiting any in-flight `set()`, so a save issued just before a window
 *    closes is not lost).
 * 3. Stored bytes are only deleted or overwritten by a decision made with
 *    their contents known: a `remove()` of a value this session could not
 *    read defers (the bytes stay; the first later read that opens them
 *    applies the removal), and a key this store has seen encrypted is never
 *    rewritten as plaintext while the cipher is away. Symmetrically, a secret
 *    is newly written as plaintext only where its OWN stored entry already
 *    was one (a legacy `plain:…`): a brand-new secret never first touches
 *    disk unencrypted. A deferred removal is recorded by NAME in
 *    `kv/pending-removals.json` (names only — never a value, never
 *    ciphertext), so a restart cannot resurrect a key the user deleted: every
 *    later load retries the removal and keeps the name while the lock holds.
 * 4. Every ciphertext the store is about to persist — a plain write, a
 *    key-rotation rewrite, or the Linux/KDE rescue (`legacyDecrypt`) — is
 *    verified by DECRYPTING IT BACK (`encryptVerified`) before anything is
 *    replaced, and the rescue additionally keeps the original bytes in
 *    `secure-store.pre-async.json` until a LATER run reads the new copy
 *    successfully. Any step failing leaves the original untouched.
 *    Electron 46 removes the sync API the rescue needs, so the 46 bump is
 *    gated on electron/electron#55760 being fixed.
 *
 * Logs carry key names and failure classes only — never a value, never
 * ciphertext.
 */

/** What one decrypt returned: the value, and what the OS wants done about its bytes. */
export interface Decrypted {
  plain: string
  /**
   * The OS key rotated (or the value was migrated off another provider), so
   * these ciphertext bytes are owed a fresh encryption: the store re-encrypts
   * and rewrites the entry instead of reading it on a stale key forever.
   */
  reEncrypt: boolean
}

/**
 * The result of reading a STORED value: "not there" is a different answer
 * from "there, but it will not open right now", and every caller that could
 * rewrite or delete a file branches on the difference.
 */
export type StoredRead =
  | { state: 'ok'; plain: string; reEncrypt: boolean }
  | { state: 'absent' }
  | { state: 'undecryptable' }

/**
 * A cipher failure the OS expects to outgrow — a locked keychain, a secret
 * service that is still starting, a key provider that has not initialized.
 * The store treats it as "not now": retry on the next read, report a lock,
 * never drop the value.
 */
export class TransientCipherError extends Error {}

export interface Cipher {
  /** Whether the OS cipher can encrypt right now. */
  available(): Promise<boolean>
  /** plain → base64 ciphertext (rejects when it can't). */
  encrypt(value: string): Promise<string>
  /** base64 ciphertext → plain (rejects when it can't). */
  decrypt(stored: string): Promise<Decrypted>
  /**
   * Linux/KDE only: read ciphertext the ASYNC provider cannot open because a
   * sync-based build wrote it under a different wallet entry. Returning plain
   * makes the store verify a re-encrypted copy and keep the original bytes in
   * the pre-async backup; returning null (or being absent) means "no rescue",
   * and the value stays on disk unreadable. electron/electron#55760 — and the
   * Electron 46 bump is gated on that fix, because 46 removes this fallback's
   * only tool.
   */
  legacyDecrypt?(stored: string): Promise<string | null>
}

/** What the renderer needs to know about secret persistence (Settings). */
export interface KeyStatus {
  /** False when the OS cipher can't encrypt: a saved secret lives for this session only. */
  encryptionAvailable: boolean
  /** Secret keys an older build left on disk unencrypted (`plain:…`). */
  unencryptedKeys: string[]
  /**
   * Stored values this session could not open — permanently unreadable, or
   * unreadable while the cipher is away (they are retried once it returns).
   * The bytes are kept; saving the key again replaces them.
   */
  undecryptableKeys: string[]
  /** True when a stored value could not be read because the OS keyring is locked or still starting. */
  temporarilyLocked: boolean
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
/** Original ciphertexts rescued from the sync wallet, kept until a later run reads their replacements. */
const PRE_ASYNC_FILE = 'secure-store.pre-async.json'
const BULK_DIR = 'kv'
/**
 * Removals a locked keyring deferred, kept across restarts: a JSON array of
 * KEY NAMES only — never a value, never ciphertext — so this file can leak a
 * deleted key's name, never what it held.
 */
const PENDING_REMOVALS_FILE = 'pending-removals.json'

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
   * Secret key → plain value. A read cache, and the session's answer for
   * secrets that could not be persisted yet (`pendingSaves`): those live here
   * while their stored copy — if any — stays exactly as it was.
   */
  private readonly secretPlain = new Map<string, string>()
  /** Legacy `plain:…` secrets on load are reported once, through `log`. */
  private legacyPlainWarned = false
  /**
   * Bulk keys still parked in the secure file because their value could not be
   * decrypted yet. They are written back VERBATIM by every secure-file rewrite
   * until a read finally moves them to their own file, so an unreadable value
   * is never dropped from the file it is still the only copy of.
   */
  private readonly heldMigration = new Map<string, string>()
  /**
   * Keys whose stored copy this session could not open (permanently, or while
   * the cipher was away). Reported, retried by the next read, and never
   * removed from a file rewrite.
   */
  private readonly undecryptable = new Set<string>()
  /** Keys whose last read hit a locked or still-starting keyring; cleared per key by a read that works. */
  private readonly lockedKeys = new Set<string>()
  /** True once any read has hit a lock, so the notice is logged once; follows `lockedKeys`. */
  private lockedNoted = false
  /**
   * Saves that could not be encrypted (no cipher, or a transient rejection):
   * memory serves the new value, `flush()` retries the encryption, and the
   * stored copy — never deleted by a save that could not write — is what the
   * next start reads if the cipher never comes back.
   */
  private readonly pendingSaves = new Map<string, string>()
  /**
   * Keys the user removed while their stored copy was unreadable. The bytes
   * stay (removing them would be a cipher failure posing as a delete); the
   * first later read that opens them applies the removal for real. The set is
   * mirrored to `kv/pending-removals.json` (names only) so a restart neither
   * resurrects the key nor forgets the delete — the next load retries it.
   */
  private readonly lockedRemovals = new Set<string>()
  /**
   * Bulk keys known to be stored ENCRYPTED (read from an `e` file, held as one
   * in the secure file, or written as one): while the cipher is away their
   * file is left alone rather than rewritten as plaintext.
   */
  private readonly everEncrypted = new Set<string>()
  /**
   * Bulk keys whose write is on hold to avoid that downgrade, so the reason is
   * logged once per key instead of on every pass.
   */
  private readonly heldWrites = new Set<string>()
  /** The `cipher.available()` probe, asked once; cleared whenever a cipher call fails. */
  private cipherProbe: Promise<boolean> | null = null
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
  /** `set()`/`remove()` calls still running their crypto; `flush()` waits for these. */
  private readonly inflightOps = new Set<Promise<void>>()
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

  private get preAsyncPath(): string {
    return join(this.opts.dir, PRE_ASYNC_FILE)
  }

  private get bulkDir(): string {
    return join(this.opts.dir, BULK_DIR)
  }

  private get pendingRemovalsPath(): string {
    return join(this.bulkDir, PENDING_REMOVALS_FILE)
  }

  private load(): Promise<void> {
    if (!this.loaded) this.loaded = this.doLoad()
    return this.loaded
  }

  private async doLoad(): Promise<void> {
    // The deferred-removal names load FIRST: from here on those keys read as
    // gone, and every path that could rewrite or drop their bytes knows they
    // are owed a removal until the settle pass below lands it.
    await this.loadPendingRemovals()
    await this.loadBulk()
    await this.loadSecrets()
    await this.settlePreAsyncBackups()
    await this.settlePendingRemovals()
  }

  private async loadSecrets(): Promise<void> {
    const data = await this.readSecrets()
    if (data) await this.absorbSecrets(data)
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
   * there migrate out to their own files — and one that cannot be decrypted
   * YET is held (`heldMigration`) so the rewrite below keeps its bytes instead
   * of dropping the only copy.
   */
  private async absorbSecrets(data: Record<string, unknown>): Promise<void> {
    const reEncrypt: string[] = []
    for (const [key, stored] of Object.entries(data)) {
      if (typeof stored !== 'string') continue
      if (isSecretKey(key)) {
        // In-memory wins (newer), including session-only secrets: a disk copy
        // of a key whose newer value is a pending save is exactly the stale
        // value the session replaced, and must not resurrect over it. A
        // pending removal is deliberately NOT part of this check: the entry
        // has to load and ride rewrites verbatim until the settle (or a read)
        // can open it — dropping an unopened value because a name said so
        // would let one stale pending file erase a re-saved key.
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
      // A removal this run loaded from the pending file (or the session
      // already deferred): the entry is the held copy — keep it verbatim
      // through rewrites; the settle/read path drops it once a read can open
      // it. A key that already has its own file keeps the old rule: the file
      // supersedes this stale secure-file copy, whatever the deferral says.
      if (this.lockedRemovals.has(key) && !this.onDisk.has(key) && !this.bulk.has(key)) {
        this.heldMigration.set(key, stored)
        continue
      }
      // Migration: bulk data that older builds kept in the secure file. A
      // per-key file (loaded or evicted-lazy) is newer and wins; the value
      // is pending until its file lands, so it is cached and marked dirty.
      if (!this.onDisk.has(key) && !this.bulk.has(key)) {
        const got = await this.readStored(stored, key)
        if (got.state !== 'ok') {
          this.heldMigration.set(key, stored)
          if (!stored.startsWith('plain:')) this.everEncrypted.add(key)
          continue
        }
        this.remember(key, got.plain)
        this.dirtyBulk.add(key)
        if (got.reEncrypt) reEncrypt.push(key)
      }
      this.secretsDirty = true // its own file replaces the entry here
    }
    for (const key of reEncrypt) this.queueReEncrypt(key)
  }

  /** The file was unreadable: try again, merging what is on disk under memory. */
  private async retrySecrets(): Promise<boolean> {
    if (!this.secretsUnreadable) return true
    const data = await this.readSecrets()
    if (!data) return false
    await this.absorbSecrets(data)
    this.removedSecrets.clear()
    return true
  }

  /**
   * One pass over the bulk directory: every intact file is remembered as
   * "on disk", and the freshest (by file mtime — the only recency a cold
   * start has) are cached, newest first, until the budget is spent. The
   * rest are read back on demand, so a store larger than the budget costs
   * a directory listing and one read per file, not its whole byte count:
   * a value that cannot fit the budget is not even decrypted (a later get
   * pays for that one — except when the cipher is already known to be away,
   * where the attempt would fail anyway and the key is reported unreadable
   * instead), and a value that only the CIPHER cannot read stays a known key
   * on disk instead of vanishing from the store.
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
            const info = await stat(file)
            return { file, mtimeMs: info.mtimeMs, size: info.size }
          } catch {
            return null // vanished mid-listing
          }
        })
    )
    type Loaded = { key: string; plain: string; mtimeMs: number }
    const keep: Loaded[] = []
    const reEncrypt: string[] = []
    let bytes = 0
    const ordered = files
      .filter((f): f is { file: string; mtimeMs: number; size: number } => f !== null)
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
    for (const entry of ordered) {
      let plain: string | null = null
      let key: string | null = null
      let ciphertext: string | null = null
      try {
        const parsed = JSON.parse(await readFile(entry.file, 'utf-8')) as BulkFile
        if (parsed && typeof parsed.k === 'string') {
          key = parsed.k
          if (typeof parsed.v === 'string') plain = parsed.v
          else if (typeof parsed.e === 'string') ciphertext = parsed.e
        }
      } catch {
        /* a torn or foreign file — skip it */
      }
      if (key === null) continue
      // An encrypted file is ours whatever the cipher then makes of its bytes,
      // so the key is known — and owed its ciphertext — before the decrypt is
      // even tried.
      if (ciphertext !== null) this.everEncrypted.add(key)
      this.onDisk.add(key)
      // Read freshest first, so the budget goes to the likeliest reuse. The
      // file size stands in for the value's cost here: reading a file that
      // turns out not to fit is cheap, paying a decrypt for one that cannot fit
      // is not. (The first, freshest file is kept even alone over budget — same
      // exemption enforceBudget gives it.)
      if (keep.length && bytes + entry.size * 2 > this.budget) {
        // Over budget: normally a later get pays the decrypt. But with the
        // cipher known to be away it can never succeed here, and reporting
        // the key as unreadable now is what keeps an unavailable keyring from
        // reading as "this key does not exist".
        if (ciphertext !== null && !(await this.cipherAvailable())) {
          this.markUndecryptable(key, 'unavailable')
        }
        continue
      }
      if (plain === null) {
        if (ciphertext === null) continue
        const got = await this.readStored(ciphertext, key)
        if (got.state !== 'ok') continue // unreadable right now: retried by the next read
        plain = got.plain
        if (got.reEncrypt) reEncrypt.push(key)
      }
      if (this.lockedRemovals.has(key)) continue // a deferred removal: the file goes, the value does not
      if (keep.length && bytes + estimateBulkBytes(key, plain) > this.budget) continue
      keep.push({ key, plain, mtimeMs: entry.mtimeMs })
      bytes += estimateBulkBytes(key, plain)
    }
    // Cache oldest-first (descending mtime came out newest-first): the bulk
    // map's insertion order is the eviction order.
    keep.sort((a, b) => a.mtimeMs - b.mtimeMs)
    for (const f of keep) this.remember(f.key, f.plain)
    for (const key of reEncrypt) this.queueReEncrypt(key)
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

  /**
   * Whether the OS cipher can work, asked ONCE and remembered: every bulk
   * write and every secret read would otherwise pay for a probe. The cache is
   * dropped whenever a cipher call fails, so a keychain that came and went is
   * re-asked instead of being believed forever.
   */
  private async cipherAvailable(): Promise<boolean> {
    if (this.cipherProbe === null) {
      // Never a rejection: a probe that cannot answer means "not now", and the
      // callers below already have a path for that.
      this.cipherProbe = this.opts.cipher.available().catch(() => false)
    }
    return this.cipherProbe
  }

  /** A cipher call just failed: the cached answer is no longer trustworthy. */
  private forgetCipherProbe(): void {
    this.cipherProbe = null
  }

  /**
   * The OS offered a new key for these bytes (or the Linux rescue verified a
   * re-encrypted copy): re-encrypt a BULK value from the cache on the next
   * flush. Only a cached value is queued — a dirty bulk key whose value is not
   * cached would be read as a removal by the flush and unlink the file.
   */
  private queueReEncrypt(key: string): void {
    if (!this.bulk.has(key)) return
    this.dirtyBulk.add(key)
    this.schedule()
  }

  /** Replace a secret's ciphertext with one the OS's current key produced. */
  private async reEncryptSecret(key: string, plain: string): Promise<void> {
    try {
      this.secrets.set(key, await this.encryptVerified(plain))
      this.secretsDirty = true
    } catch (err) {
      // The old ciphertext still opens; keep it and say the rewrite failed.
      this.forgetCipherProbe()
      this.report(key, err, 're-encrypt')
    }
  }

  /**
   * Encrypt AND prove it: the fresh ciphertext is decrypted back and must
   * return the exact input. An OS cipher that hands back bytes it cannot open
   * would otherwise write unreadable data over (or instead of) a value that
   * worked — the round-trip is what makes a bad re-encryption a reported
   * failure instead of a loss.
   */
  private async encryptVerified(plain: string): Promise<string> {
    const stored = await this.encode(plain)
    const back = await this.opts.cipher.decrypt(stored)
    if (back.plain !== plain) throw new Error('the re-encrypted copy does not read back')
    return stored
  }

  /**
   * Stored secret form → plain, for one key. The result says WHICH of "absent"
   * and "there but unreadable" it is, and a failure never discards anything:
   * the stored bytes stay where they are, the key is reported (`keyStatus`),
   * and the next read tries again — so neither a locked keychain nor a key
   * provider that has not started yet can look like empty data.
   */
  private async readStored(stored: string, key: string): Promise<StoredRead> {
    // A legacy `plain:` value (older build, no cipher) keeps working: strip
    // the marker and hand back the key — the user is warned, not orphaned.
    if (stored.startsWith('plain:'))
      return { state: 'ok', plain: stored.slice(6), reEncrypt: false }
    if (!(await this.cipherAvailable())) {
      // What sits here is a ciphertext from a moment when there WAS a cipher
      // (an older build's unprotected write carries a `plain:` marker), so it
      // is unreadable-but-kept rather than a value to serve — handing back the
      // base64 would send a blob out as the user's API key. A false this early
      // may also be a provider that has not started (electron#51759), so it is
      // reported AND retried: availability is asked again next time.
      this.forgetCipherProbe()
      this.markUndecryptable(key, 'unavailable')
      return { state: 'undecryptable' }
    }
    try {
      const got = await this.opts.cipher.decrypt(stored)
      this.undecryptable.delete(key)
      this.lockedKeys.delete(key)
      this.clearLockedNoticeIfSettled()
      return { state: 'ok', plain: got.plain, reEncrypt: got.reEncrypt }
    } catch (err) {
      this.forgetCipherProbe() // the probe may have been the lie; re-ask later
      const transient = err instanceof TransientCipherError
      if (!transient && this.opts.cipher.legacyDecrypt) {
        const rescued = await this.rescueSyncCiphertext(key, stored)
        if (rescued) return rescued
      }
      if (transient) {
        this.lockedKeys.add(key)
        this.noteLocked()
      } else {
        this.markUndecryptable(key, 'permanent')
      }
      return { state: 'undecryptable' }
    }
  }

  /**
   * Linux/KDE (electron/electron#55760): a sync-based build filed these bytes
   * where the async provider does not look, so the sync API can still read
   * them. The rescue is loss-safe end to end: re-encrypt through the async
   * path, DECRYPT THE NEW COPY BACK (round-trip) before believing it, and keep
   * the original bytes in `secure-store.pre-async.json` until a later run's
   * async read opens the replacement. Any step failing leaves the original
   * untouched and reports the key unreadable.
   */
  private async rescueSyncCiphertext(key: string, stored: string): Promise<StoredRead | null> {
    let plain: string | null
    try {
      plain = (await this.opts.cipher.legacyDecrypt?.(stored)) ?? null
    } catch {
      return null
    }
    if (plain === null) return null
    try {
      // Round-trip proof that the async path can open re-encrypted values;
      // the copy that gets persisted is separately verified where it is
      // written (reEncryptSecret / writeBulk), as encryption is not
      // byte-deterministic across calls.
      await this.encryptVerified(plain)
    } catch {
      this.forgetCipherProbe()
      this.markUndecryptable(key, 'permanent')
      return null
    }
    try {
      await this.savePreAsyncBackup(key, stored)
    } catch {
      this.markUndecryptable(key, 'permanent') // the safety net failed, so the swap does not happen
      return null
    }
    this.undecryptable.delete(key)
    this.lockedKeys.delete(key)
    return { state: 'ok', plain, reEncrypt: true }
  }

  /** Merge one entry into the pre-async backup file (temp + rename, same directory). */
  private async savePreAsyncBackup(key: string, stored: string): Promise<void> {
    let data: Record<string, string> = {}
    try {
      const parsed: unknown = JSON.parse(await readFile(this.preAsyncPath, 'utf-8'))
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        data = parsed as Record<string, string>
      }
    } catch {
      /* no usable backup yet */
    }
    data[key] = stored
    const tmp = `${this.preAsyncPath}.${process.pid}.tmp`
    await writeFile(tmp, JSON.stringify(data), { encoding: 'utf-8', mode: 0o600 })
    await rename(tmp, this.preAsyncPath)
  }

  /**
   * A rescue's replacement has proven itself once the NEXT run reads it, so
   * those backup entries (and an emptied backup file) go away at load.
   */
  private async settlePreAsyncBackups(): Promise<void> {
    let data: Record<string, string>
    try {
      const parsed: unknown = JSON.parse(await readFile(this.preAsyncPath, 'utf-8'))
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
      data = parsed as Record<string, string>
    } catch {
      return // no backups
    }
    let left = 0
    for (const key of Object.keys(data)) {
      const stored = this.secrets.get(key)
      if (stored === undefined) {
        delete data[key] // replaced (or removed): the backup has nothing left to protect
        continue
      }
      const probe = await this.opts.cipher.decrypt(stored).catch(() => null)
      if (!probe) this.forgetCipherProbe() // the failure may have been the probe lying
      if (probe)
        delete data[key] // this run's async read opens it: the original may go
      else left++
    }
    try {
      if (left === 0) await unlink(this.preAsyncPath).catch(() => undefined)
      else await atomicWrite(this.preAsyncPath, JSON.stringify(data))
    } catch {
      /* the backup outlives another run; harmless */
    }
  }

  /** A stored value that will not open right now, per class (key names only, never bytes). */
  private markUndecryptable(key: string, cause: 'unavailable' | 'permanent'): void {
    // Only the retryable class also counts as "locked": bytes that are dead
    // for good are reported as undecryptable without implying a lock.
    if (cause !== 'permanent') this.lockedKeys.add(key)
    if (this.undecryptable.has(key)) return
    this.undecryptable.add(key)
    // Key names and class only — never a value, never ciphertext.
    this.opts.log?.(`decrypt failed: ${cause} key=${key}`)
    if (cause !== 'permanent') this.noteLocked()
  }

  /** A stored value met a locked or still-starting keyring (reported once). */
  private noteLocked(): void {
    if (this.lockedNoted) return
    this.lockedNoted = true
    this.opts.log?.('the OS keyring is locked or still starting; stored values are on hold')
  }

  /** The lock warning has nothing left to warn about. */
  private clearLockedNoticeIfSettled(): void {
    if (this.lockedKeys.size === 0) this.lockedNoted = false
  }

  /**
   * Plain → stored form. Only ever called with the cipher available: an
   * unavailable cipher means the secret is kept as a pending save instead —
   * the old `plain:` write path would have left a BYOK key readable on disk
   * while the user believed the keychain protected it.
   */
  private async encode(value: string): Promise<string> {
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
      const got = await this.readStored(stored, key)
      if (got.state !== 'ok') return null
      if (this.lockedRemovals.has(key)) {
        await this.applyLockedRemoval(key)
        return null
      }
      this.secretPlain.set(key, got.plain)
      if (got.reEncrypt) await this.reEncryptSecret(key, got.plain)
      return got.plain
    }
    return this.readBulk(key)
  }

  /**
   * Serve one bulk value: the cache first, then the per-key file of an
   * evicted one (which re-enters the cache at the fresh end), then a value an
   * older build left in the secure file and that this session could not read
   * yet. A key with a pending write answers from memory alone — a value
   * pending removal must not resurrect from the stale file still sitting on
   * disk.
   */
  private async readBulk(key: string): Promise<string | null> {
    if (this.dirtyBulk.has(key) || this.inFlight.has(key)) return this.bulk.get(key) ?? null
    const hit = this.bulk.get(key)
    if (hit !== undefined) {
      this.remember(key, hit) // touch: moves to the fresh end of the LRU
      return hit
    }
    if (!this.onDisk.has(key)) return this.readHeld(key) // no file: maybe still in the secure file
    const got = await this.readBulkFile(key)
    if (got.state !== 'ok') return null
    // A set or remove that landed during the read outranks the disk copy.
    if (this.dirtyBulk.has(key) || this.inFlight.has(key)) return this.bulk.get(key) ?? null
    if (!this.onDisk.has(key)) return null // its removal flushed mid-read
    if (this.lockedRemovals.has(key)) {
      await this.applyLockedRemoval(key)
      return null
    }
    this.remember(key, got.plain)
    this.enforceBudget()
    if (got.reEncrypt) this.queueReEncrypt(key)
    return got.plain
  }

  /**
   * A bulk value still parked in the secure file: readable now means it moves
   * out (cached, marked for its own file, and released from the secure rewrite
   * that has been carrying it verbatim). Unreadable still means it stays put.
   */
  private async readHeld(key: string): Promise<string | null> {
    const stored = this.heldMigration.get(key)
    if (stored === undefined) return null
    const got = await this.readStored(stored, key)
    if (got.state !== 'ok') return null
    if (this.lockedRemovals.has(key)) {
      await this.applyLockedRemoval(key)
      return null
    }
    this.heldMigration.delete(key)
    this.secretsDirty = true // it leaves the secure file once its own file lands
    this.remember(key, got.plain)
    this.dirtyBulk.add(key)
    this.enforceBudget()
    if (got.reEncrypt) this.queueReEncrypt(key)
    return got.plain
  }

  /**
   * Read one bulk file. A missing, foreign or torn one is `absent` and takes
   * the key out of `onDisk` — those bytes are genuinely not there. One the
   * cipher will not open is `undecryptable`: the file is on disk, the key is
   * known, and the next read tries again once the keyring is back.
   */
  private async readBulkFile(key: string): Promise<StoredRead> {
    let parsed: BulkFile
    try {
      parsed = JSON.parse(
        await readFile(join(this.bulkDir, bulkFileName(key)), 'utf-8')
      ) as BulkFile
    } catch {
      this.onDisk.delete(key) // gone or torn
      return { state: 'absent' }
    }
    if (!parsed || typeof parsed.k !== 'string' || parsed.k !== key) {
      this.onDisk.delete(key) // foreign file
      return { state: 'absent' }
    }
    if (typeof parsed.v === 'string') return { state: 'ok', plain: parsed.v, reEncrypt: false }
    if (typeof parsed.e === 'string') {
      this.everEncrypted.add(key)
      const got = await this.readStored(parsed.e, key)
      return got.state === 'ok' ? got : { state: 'undecryptable' }
    }
    this.onDisk.delete(key) // neither form: nothing readable here
    return { state: 'absent' }
  }

  async getMany(keys: string[]): Promise<Array<string | null>> {
    await this.load()
    return Promise.all(keys.map((key) => this.get(key)))
  }

  async set(key: string, value: string): Promise<void> {
    return this.track(this.doSet(key, value))
  }

  private async doSet(key: string, value: string): Promise<void> {
    await this.load()
    // A fresh save outranks a removal that could not land — and its persisted
    // name goes with the deferral, or the next start would delete this save.
    if (this.lockedRemovals.delete(key)) await this.persistPendingRemovals()
    if (isSecretKey(key)) {
      if (await this.cipherAvailable()) {
        try {
          this.secrets.set(key, await this.encryptVerified(value))
          this.secretsDirty = true
          this.pendingSaves.delete(key)
          this.undecryptable.delete(key)
          this.lockedKeys.delete(key) // a fresh save is a fresh start for this key
        } catch (err) {
          // The OS refused to ENCRYPT (locked, or starting late): the save
          // becomes a pending save and the stored copy is left ALONE — deleting
          // it here would let a keyring that is merely busy destroy the key,
          // which is exactly what an async availability flip can fake. The key
          // is locked, not dead: reported as a lock, retried by `flush()`.
          this.forgetCipherProbe()
          this.pendingSaves.set(key, value)
          this.lockedKeys.add(key)
          this.noteLocked()
          this.report(key, err, 'encrypt')
        }
      } else if (this.secrets.get(key)?.startsWith('plain:')) {
        // THIS key is already stored unencrypted (a legacy `plain:` entry):
        // replacing it in plaintext is continuing an informed choice, not a
        // cipher failure pretending to be one. Any OTHER key — especially a
        // brand-new secret — must not inherit that: without a cipher it stays
        // a pending save, never written to disk in plaintext.
        this.secrets.set(key, `plain:${value}`)
        this.secretsDirty = true
        this.pendingSaves.delete(key)
        this.undecryptable.delete(key)
      } else {
        // No OS cipher (or one not up yet): nothing is deleted, nothing is
        // written in plaintext. The session serves the new value from memory,
        // `flush()` keeps retrying the encryption, and whatever is on disk
        // survives unchanged until the cipher — or the user — decides.
        this.pendingSaves.set(key, value)
        this.noteLocked()
      }
      this.secretPlain.set(key, value)
      this.removedSecrets.delete(key)
    } else {
      // Cached at the fresh end and marked dirty BEFORE the budget drain:
      // this value exists only in memory until the debounce writes it. A held
      // secure-file copy stays until writeBulk's replacement lands (see
      // writePending's carry-over), so a cipher that is away holds the write
      // without losing the old bytes either way.
      this.remember(key, value)
      this.dirtyBulk.add(key)
      this.enforceBudget()
    }
    this.schedule()
  }

  async remove(key: string): Promise<void> {
    return this.track(this.doRemove(key))
  }

  private async doRemove(key: string): Promise<void> {
    await this.load()
    this.pendingSaves.delete(key)
    if (isSecretKey(key)) {
      const known = this.secretPlain.has(key)
      this.secretPlain.delete(key)
      if (!known && this.storedUnreadable(key)) {
        // The user deleted a key whose stored bytes this session could not
        // open. Deleting those bytes would be the cipher failure's loss posing
        // as the user's choice, so the removal waits: the entry is served as
        // gone, kept verbatim by rewrites, and dropped by the first read that
        // can open it. (The failed read already reported the key; the deferral
        // itself adds nothing to report.) The name is written down too — a
        // restart must not resurrect the key the user deleted.
        this.lockedRemovals.add(key)
        this.noteLocked()
        await this.persistPendingRemovals()
        return
      }
      if (this.secrets.delete(key)) this.secretsDirty = true
      this.undecryptable.delete(key)
      this.lockedKeys.delete(key)
      if (this.secretsUnreadable) {
        this.removedSecrets.add(key)
        this.secretsDirty = true
      }
    } else {
      // A removal of a value the session never read must read it first: only
      // then can it tell "delete these bytes" from "a cipher failure pretends
      // the key was never here".
      if (!this.bulk.has(key) && this.onDisk.has(key)) {
        const got = await this.readBulkFile(key)
        if (got.state === 'undecryptable') {
          this.lockedRemovals.add(key)
          await this.persistPendingRemovals()
          return
        }
      } else if (!this.bulk.has(key) && this.heldMigration.has(key)) {
        const got = await this.readStored(this.heldMigration.get(key)!, key)
        if (got.state !== 'ok') {
          this.lockedRemovals.add(key)
          await this.persistPendingRemovals()
          return
        }
      }
      // The tombstone rides the flush; the value (if still cached) leaves
      // the budget accounting with it, the file on the next pass. A value an
      // older build left in the secure file is released here too: removing it
      // is the user's informed call, so its held bytes may finally leave that
      // file.
      if (this.heldMigration.delete(key)) this.secretsDirty = true
      this.drop(key)
      this.undecryptable.delete(key)
      this.lockedKeys.delete(key)
      this.dirtyBulk.add(key)
    }
    this.schedule()
  }

  /** Does this key have a stored copy that will not open right now? */
  private storedUnreadable(key: string): boolean {
    return this.undecryptable.has(key) || this.lockedKeys.has(key)
  }

  /** A `remove()` that could not delete unreadable bytes finally can: drop every trace. */
  private async applyLockedRemoval(key: string): Promise<void> {
    this.lockedRemovals.delete(key)
    this.undecryptable.delete(key)
    this.lockedKeys.delete(key)
    this.secretPlain.delete(key)
    if (this.secrets.delete(key)) this.secretsDirty = true
    if (this.heldMigration.delete(key)) this.secretsDirty = true
    if (this.onDisk.has(key) || this.bulk.has(key)) {
      this.drop(key)
      this.dirtyBulk.add(key) // dirty without a cached value = unlink on the next pass
    }
    this.schedule()
    await this.persistPendingRemovals() // the applied removal leaves the pending list too
  }

  /**
   * Names whose removal a locked keyring deferred, read BEFORE anything else
   * loads so a key deleted in an earlier run serves as gone while its bytes
   * wait for the settle pass below. A file that will not open or will not
   * parse is ignored with one log line (names only — never values): the worst
   * case stays the pre-persistence bug (a deleted key reappears), never loss.
   */
  private async loadPendingRemovals(): Promise<void> {
    let raw: string
    try {
      raw = await readFile(this.pendingRemovalsPath, 'utf-8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT')
        this.opts.log?.(`pending removals unreadable: ${(err as Error).message}`)
      return
    }
    let names: unknown
    try {
      names = JSON.parse(raw)
    } catch {
      names = null
    }
    if (!Array.isArray(names)) {
      this.opts.log?.('pending removals were corrupt; starting with an empty list')
      return
    }
    for (const name of names) if (typeof name === 'string') this.lockedRemovals.add(name)
  }

  /**
   * Try to land every loaded pending removal now that the store is read. The
   * user's decision is on file; the rule that bytes go only with their
   * contents known still holds: a value this run can open (or one already
   * gone) is deleted for real, one the keyring still holds stays on the list
   * for the next start. What survives is written back — names only, and no
   * file at all once nothing is pending.
   */
  private async settlePendingRemovals(): Promise<void> {
    for (const key of [...this.lockedRemovals]) await this.finalizePendingRemoval(key)
    if (this.secretsDirty || this.dirtyBulk.size) this.schedule()
    await this.persistPendingRemovals()
  }

  /**
   * One pending name: verify its bytes are openable (or absent), then delete.
   * The return says whether the removal landed — false means the keyring (or
   * an outside file lock) still holds, so the name waits for the next start.
   */
  private async finalizePendingRemoval(key: string): Promise<boolean> {
    if (isSecretKey(key)) {
      // The whole secure file is unreadable: nothing here is knowable, keep
      // the name. (If the file opens later this session, the merge loads the
      // entry and rewrites carry it verbatim; a read then applies the removal.)
      if (this.secretsUnreadable) return false
      const stored = this.secrets.get(key)
      if (stored !== undefined) {
        const got = await this.readStored(stored, key)
        if (got.state !== 'ok') return false // still locked: the bytes (and the name) stay
        this.secrets.delete(key)
        this.secretsDirty = true
      }
    } else {
      if (this.onDisk.has(key) || this.bulk.has(key)) {
        const got = await this.readBulkFile(key)
        if (got.state === 'undecryptable') return false
        try {
          await unlink(join(this.bulkDir, bulkFileName(key)))
        } catch (err) {
          // Already gone satisfies the removal; a file something else holds
          // (EBUSY/EPERM) keeps the name for the next start.
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
            this.opts.log?.(`pending removal could not delete ${key}: ${(err as Error).message}`)
            return false
          }
        }
      }
      const held = this.heldMigration.get(key)
      if (held !== undefined) {
        const got = await this.readStored(held, key)
        if (got.state !== 'ok') return false
        this.heldMigration.delete(key)
        this.secretsDirty = true
      }
    }
    this.lockedRemovals.delete(key)
    this.undecryptable.delete(key)
    this.lockedKeys.delete(key)
    this.secretPlain.delete(key)
    this.onDisk.delete(key)
    this.everEncrypted.delete(key)
    this.drop(key)
    this.clearLockedNoticeIfSettled()
    return true
  }

  /** Chains `persistPendingRemovals` so one mirror write is in flight; it never rejects. */
  private pendingRemovalsWrite: Promise<void> = Promise.resolve()

  /**
   * Mirror `lockedRemovals` to disk: names only, atomic, 0600, and no file at
   * all once nothing is pending. Writes are chained and snapshot at write
   * time, so two deferrals landing together cannot undo each other. Failure
   * is one log line: the session still serves the removal, and losing the
   * mirror only restores the pre-persistence bug (a deleted key reappears),
   * never data loss.
   */
  private persistPendingRemovals(): Promise<void> {
    const run = this.pendingRemovalsWrite.then(async () => {
      try {
        if (this.lockedRemovals.size === 0) {
          await unlink(this.pendingRemovalsPath).catch((err: NodeJS.ErrnoException) => {
            if (err.code !== 'ENOENT') throw err
          })
          return
        }
        await mkdir(this.bulkDir, { recursive: true })
        await atomicWrite(this.pendingRemovalsPath, JSON.stringify([...this.lockedRemovals]))
      } catch (err) {
        this.opts.log?.(`pending removals not persisted: ${(err as Error).message}`)
      }
    })
    this.pendingRemovalsWrite = run
    return run
  }

  async entries(): Promise<Array<[string, string]>> {
    await this.load()
    const out: Array<[string, string]> = []
    // `secretPlain` also holds session-only secrets (set without a cipher):
    // they are real values the app is running on, so management sees them.
    const secretKeys = new Set([...this.secrets.keys(), ...this.secretPlain.keys()])
    for (const key of secretKeys) {
      if (this.lockedRemovals.has(key)) continue
      const plain = await this.get(key)
      if (plain !== null) out.push([key, plain])
    }
    // Cached bulk values, then the evicted ones: storage management sizes
    // every key, so a value back on disk is read from it — read-only, the
    // cache (and the budget) stays untouched, and so does any re-encryption
    // the OS may ask for (a size scan is not the place to rewrite).
    for (const entry of this.bulk) out.push(entry)
    for (const key of this.onDisk) {
      if (this.bulk.has(key) || this.dirtyBulk.has(key) || this.inFlight.has(key)) continue
      if (this.lockedRemovals.has(key)) continue
      const got = await this.readBulkFile(key)
      if (got.state === 'ok') out.push([key, got.plain])
    }
    for (const [key, stored] of this.heldMigration) {
      if (this.bulk.has(key) || this.dirtyBulk.has(key) || this.inFlight.has(key)) continue
      if (this.lockedRemovals.has(key)) continue
      const got = await this.readStored(stored, key)
      if (got.state === 'ok') out.push([key, got.plain])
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
   * encrypted at all right now, which keys an older build left on disk
   * unencrypted, which stored values will not open (kept, but the user has to
   * save again), and whether the keyring is only locked. The renderer turns
   * each into one warning line.
   */
  async keyStatus(): Promise<KeyStatus> {
    await this.load()
    return {
      encryptionAvailable: await this.cipherAvailable(),
      unencryptedKeys: [...this.secrets.entries()]
        .filter(([, stored]) => stored.startsWith('plain:'))
        .map(([key]) => key),
      undecryptableKeys: [...this.undecryptable].filter(
        (key) =>
          this.secrets.has(key) ||
          this.onDisk.has(key) ||
          this.heldMigration.has(key) ||
          this.lockedRemovals.has(key)
      ),
      temporarilyLocked: this.lockedKeys.size > 0
    }
  }

  /** Anything not yet on disk? (A save waiting on the cipher counts: it exists nowhere else.) */
  get dirty(): boolean {
    return this.secretsDirty || this.dirtyBulk.size > 0 || this.pendingSaves.size > 0
  }

  private schedule(): void {
    if (this.timer !== null) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = null
      void this.flush()
    }, this.opts.debounceMs ?? 250)
    this.timer.unref?.()
  }

  /** Track a `set()`/`remove()` so `flush()` can wait for its crypto. */
  private track(op: Promise<void>): Promise<void> {
    this.inflightOps.add(op)
    void op.catch(() => undefined).then(() => this.inflightOps.delete(op))
    return op
  }

  /**
   * Write everything pending; one write pass at a time. In-flight `set()`s
   * are awaited first — their crypto is session-time work, and a save issued
   * a moment before the window closes belongs to this pass, not to the void.
   */
  flush(): Promise<void> {
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
    const run = (async (): Promise<void> => {
      while (this.inflightOps.size) await Promise.allSettled([...this.inflightOps])
      await this.writing
      await this.retryPendingSaves()
      await this.writePending()
    })()
    this.writing = run.catch(() => undefined)
    return run
  }

  /** Encrypt what a missing cipher held back; still missing, it stays pending and dirty. */
  private async retryPendingSaves(): Promise<void> {
    for (const [key, value] of [...this.pendingSaves]) {
      try {
        if (isSecretKey(key)) {
          this.secrets.set(key, await this.encryptVerified(value))
          this.secretsDirty = true
          this.undecryptable.delete(key)
          this.lockedKeys.delete(key)
        }
        this.pendingSaves.delete(key)
      } catch {
        this.forgetCipherProbe() // the refusal may have been a keyring still starting
      }
    }
    this.clearLockedNoticeIfSettled()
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
      // A bulk entry an older build left here that this session could not read
      // yet goes back VERBATIM: it still owes its own file, and dropping it
      // from the only place its bytes exist would turn a locked keychain into
      // lost data.
      for (const [key, stored] of this.heldMigration) {
        if (!this.onDisk.has(key)) data[key] = stored
      }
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
    let body: BulkFile
    try {
      if (value === undefined) {
        await unlink(file).catch((err: NodeJS.ErrnoException) => {
          if (err.code !== 'ENOENT') throw err
        })
        this.onDisk.delete(key)
        this.everEncrypted.delete(key)
        this.heldMigration.delete(key)
        return true
      }
      // Encrypted whenever the cipher is there (every bulk value may hold
      // records); plain only where the OS offers no cipher at all — and never
      // for a key this store has seen encrypted, where a keychain that is only
      // AWAY would otherwise rewrite protected data as readable plaintext.
      // Holding the write keeps the value dirty: the next pass with a cipher
      // lands it, and the file on disk stays the intact older copy until then.
      if (await this.cipherAvailable()) {
        body = { k: key, e: await this.encryptVerified(value) }
      } else if (this.everEncrypted.has(key)) {
        this.forgetCipherProbe()
        this.markUndecryptable(key, 'unavailable')
        this.dirtyBulk.add(key)
        if (!this.heldWrites.has(key)) {
          this.heldWrites.add(key)
          this.opts.log?.(`not rewriting ${key} as plaintext: it is stored encrypted`)
        }
        return false
      } else {
        body = { k: key, v: value }
      }
      await atomicWrite(file, JSON.stringify(body))
      this.onDisk.add(key)
      this.heldWrites.delete(key)
      if ('e' in body) this.everEncrypted.add(key)
      return true
    } catch (err) {
      this.forgetCipherProbe()
      this.dirtyBulk.add(key) // retried on the next pass
      this.report(key, err)
      return false
    }
  }

  private report(key: string, err: unknown, action = 'write'): void {
    const error = err instanceof Error ? err : new Error(String(err))
    // Key names and the action only: never a value, never ciphertext.
    this.opts.log?.(`${action} failed: key=${key} (${error.message})`)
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
