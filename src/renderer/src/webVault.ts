import type { BulkKeyValueStorage } from '@core/session/kv'

/**
 * webVault — the web build's session-only secret store (#118).
 *
 * On the web a saved LLM key used to land in localStorage as plain JSON: any
 * XSS, any shared origin, any disk/backup peek could read it. Desktop has
 * safeStorage, Android has the Keystore; a browser tab has neither — so on
 * web, secrets are kept IN MEMORY ONLY. They never touch localStorage,
 * sessionStorage, IndexedDB or Cache Storage, and die with the tab: after a
 * reload (or a new tab, or a restart) the key is re-entered. There is no
 * "remember on this device" opt-in yet — that option would only reopen the
 * plaintext hole until a wrapped-at-rest store (P1) exists, so P0 is
 * re-entry, period.
 *
 * Scope: the values that can CARRY a secret — `domino:llm-config` and
 * `domino:llm-config:<id>` (their `apiKey` field only: provider, baseUrl,
 * model and the tuning knobs are not secrets and stay stored) plus the whole
 * value of every `domino:token:<id>` and `domino:sessionvars:<id>`. Every
 * other `domino:*` value persists in localStorage exactly as before.
 *
 * Lifetime (P2, web only): an idle watch wipes the vault (default 10 minutes
 * without a user interaction, configurable in Settings, 0 turns it off), and
 * Settings carries a manual "clear key" button. After a wipe the config
 * reads back key-less, so the next provider call is refused and the UI asks
 * for the key again — the unlock prompt UI itself is P1 territory; in P0 the
 * re-entry IS the unlock. (A visibility-change wipe stays deliberately out:
 * tab switches must not lock the user out of a session that is still live.)
 *
 * First run on this build migrates what an older build left in localStorage:
 * every plaintext secret is read into the vault, the storage copy is
 * stripped (llm-config) or deleted (token/sessionvars), and one
 * user-facing notice is armed for the next screen.
 *
 * The module takes the underlying key-value store as an interface so it is
 * unit-testable in node; only platform.ts and the Settings screen touch the
 * real localStorage / the timer.
 */

/** The slice of localStorage the vault needs (injectable for tests). */
export interface PlainKv {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
  keys(): string[]
}

/** The bare global LLM config key and the per-domino override prefix. */
const LLM_KEY = 'domino:llm-config'
const LLM_PREFIX = 'domino:llm-config:'
const TOKEN_PREFIX = 'domino:token:'
const VARS_PREFIX = 'domino:sessionvars:'

/** Non-secret user setting: idle wipe timeout in MINUTES (0 = never). */
export const KEY_IDLE_SETTING = 'domino:key-idle'
export const DEFAULT_KEY_IDLE_MINUTES = 10

/** One-shot flag: migration moved plaintext secrets out of storage. */
const MIGRATION_NOTICE = 'domino:key-session-notice'

/**
 * Test-BUILD-only mutation switch: with `domino:webkey-store=plain` set
 * before the first storage access, the vault persists like the OLD plaintext
 * build — the exact regression the disk-grep test must catch. The switch
 * only exists in builds compiled with VITE_WEBKEY_ALLOW_PLAIN=1 (the e2e
 * preview): a production bundle ignores the setting outright, so no other
 * app on the same origin can downgrade secret storage through it.
 */
const STORE_MODE_SETTING = 'domino:webkey-store'

/** How often the idle watch looks at the clock. */
const IDLE_CHECK_MS = 15_000

const ACTIVITY_EVENTS = ['pointerdown', 'keydown', 'wheel', 'touchstart'] as const

function isLlmKey(key: string): boolean {
  return key === LLM_KEY || key.startsWith(LLM_PREFIX)
}

function isWholeValueSecret(key: string): boolean {
  return key.startsWith(TOKEN_PREFIX) || key.startsWith(VARS_PREFIX)
}

/**
 * Pure idle decision: has the tab been quiet past the timeout? A disabled
 * (0 / invalid) timeout never fires; the vault being empty is the caller's
 * guard, not this function's.
 */
export function shouldLockVault(
  lastActivityAt: number,
  now: number,
  idleMinutes: number
): boolean {
  if (!Number.isFinite(idleMinutes) || idleMinutes <= 0) return false
  return now - lastActivityAt >= idleMinutes * 60_000
}

/** What Settings shows and drives on the web; null elsewhere. */
export interface WebKeyControls {
  /** The idle-wipe timeout in minutes (0 = never). */
  idleMinutes(): number
  setIdleMinutes(minutes: number): void
  /** Wipe every secret from memory; true when something was actually held. */
  lock(): boolean
  hasSecrets(): boolean
  /** Fires after a wipe (idle or manual). Returns an unsubscribe. */
  onLocked(cb: () => void): () => void
}

export interface WebVault {
  storage: BulkKeyValueStorage
  controls: WebKeyControls
  /** True ONCE when this build's first run moved plaintext secrets out. */
  consumeMigrationNotice(): Promise<boolean>
  /** Browser only: track user activity and wipe on idle. Idempotent. */
  startIdleWatch(): void
  stopIdleWatch(): void
  /** Test seam: run the idle check now (as the interval would). */
  checkIdle(now?: number): void
}

/** Parse the stored idle setting; absent or junk means the default. */
function readIdleMinutes(raw: string | null): number {
  if (raw === null) return DEFAULT_KEY_IDLE_MINUTES
  const n = Number(raw)
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_KEY_IDLE_MINUTES
}

/** The config JSON with its apiKey field removed (persist-safe). */
function withoutApiKey(parsed: Record<string, unknown>): string {
  const rest = { ...parsed }
  delete rest.apiKey
  return JSON.stringify(rest)
}

/**
 * Compile-time gate for the plaintext mutation switch: Vite inlines this
 * env read, so the production bundle folds it to `false` and the switch
 * stops existing — reading a stranger's localStorage value is not enough
 * to weaken secret storage. The e2e webServer builds with the flag set.
 */
function plainSwitchAllowed(): boolean {
  return import.meta.env.VITE_WEBKEY_ALLOW_PLAIN === '1'
}

/** The (test-build-only) localStorage half of the switch. */
function modeSettingIsPlain(plain: PlainKv): boolean {
  try {
    return plain.getItem(STORE_MODE_SETTING) === 'plain'
  } catch {
    return false
  }
}

export function createWebVault(plain: PlainKv): WebVault {
  /** key → secret. For llm-config keys: the apiKey value itself; for
   * token/sessionvars keys: the whole stored value. */
  const memory = new Map<string, string>()
  const lockedListeners = new Set<() => void>()
  let migrated: Promise<void> | null = null
  let lastActivityAt = Date.now()
  let watchTimer: ReturnType<typeof setInterval> | null = null
  let activityHandler: (() => void) | null = null

  // The mutation switch (the e2e disk-inspection's plaintext contrast) is a
  // TEST-BUILD affordance, gated at compile time: Vite replaces the env read
  // inside plainSwitchAllowed(), so a production bundle cannot be talked
  // into plaintext by ANY localStorage value — another app on the same
  // origin storing 'plain' changes nothing, which is the whole downgrade
  // scenario this PR closes. Test builds (playwright.config.ts sets
  // VITE_WEBKEY_ALLOW_PLAIN=1) keep the switch, and the vault reads it
  // once, before anything can read or write.
  const plainMode = plainSwitchAllowed() && modeSettingIsPlain(plain)

  const ensureMigrated = (): Promise<void> => {
    if (plainMode) return Promise.resolve()
    if (!migrated) {
      migrated = (async () => {
        try {
          let moved = false
          for (const key of [...plain.keys()]) {
            if (isLlmKey(key)) {
              const raw = plain.getItem(key)
              if (raw === null) continue
              try {
                const parsed = JSON.parse(raw) as Record<string, unknown>
                if (typeof parsed.apiKey === 'string' && parsed.apiKey !== '') {
                  memory.set(key, parsed.apiKey)
                  moved = true
                }
                plain.setItem(key, withoutApiKey(parsed))
              } catch {
                // Unparseable: whatever it held is unusable — and it may
                // still spell the key out. Drop it instead of guessing.
                plain.removeItem(key)
                moved = true
              }
              continue
            }
            if (isWholeValueSecret(key)) {
              const raw = plain.getItem(key)
              if (raw === null) continue
              memory.set(key, raw)
              plain.removeItem(key)
              moved = true
            }
          }
          if (moved) plain.setItem(MIGRATION_NOTICE, '1')
        } catch {
          /* storage hostile: reads below still work, the tab just starts empty */
        }
      })()
    }
    return migrated
  }

  const get = async (key: string): Promise<string | null> => {
    if (plainMode) return plain.getItem(key)
    await ensureMigrated()
    if (isLlmKey(key)) {
      const raw = plain.getItem(key)
      const held = memory.get(key)
      if (raw === null) return held !== undefined ? JSON.stringify({ apiKey: held }) : null
      try {
        const parsed = JSON.parse(raw) as Record<string, unknown>
        delete parsed.apiKey
        if (held !== undefined) parsed.apiKey = held
        return JSON.stringify(parsed)
      } catch {
        return raw
      }
    }
    if (isWholeValueSecret(key)) return memory.get(key) ?? null
    return plain.getItem(key)
  }

  const set = async (key: string, value: string): Promise<void> => {
    if (plainMode) {
      plain.setItem(key, value)
      return
    }
    await ensureMigrated()
    if (isLlmKey(key)) {
      try {
        const parsed = JSON.parse(value) as Record<string, unknown>
        if (typeof parsed.apiKey === 'string' && parsed.apiKey !== '') {
          memory.set(key, parsed.apiKey)
          // Storing a secret is an interaction: the idle clock restarts here
          // too, or a key typed after a long quiet stretch would be wiped by
          // the very next idle check as if it had been waiting since then.
          lastActivityAt = Date.now()
        } else {
          memory.delete(key)
        }
        plain.setItem(key, withoutApiKey(parsed))
      } catch {
        // Unparseable — and an unparseable blob may still spell a key out in
        // plain text, so it is dropped the way migration drops junk rather
        // than stored whole: nothing secret-bearing survives this write in
        // memory or in storage, and the key-less read answers honestly.
        memory.delete(key)
        plain.removeItem(key)
      }
      return
    }
    if (isWholeValueSecret(key)) {
      memory.set(key, value)
      // Same clock rule as the apiKey path: storing a token refreshes idle.
      lastActivityAt = Date.now()
      // A legacy plaintext copy from an older build must not linger.
      plain.removeItem(key)
      return
    }
    plain.setItem(key, value)
  }

  const remove = async (key: string): Promise<void> => {
    if (plainMode) {
      plain.removeItem(key)
      return
    }
    await ensureMigrated()
    memory.delete(key)
    plain.removeItem(key)
  }

  const entries = async (): Promise<Array<[string, string]>> => {
    if (plainMode) {
      return plain.keys().map((k) => [k, plain.getItem(k) ?? ''] as [string, string])
    }
    await ensureMigrated()
    const out: Array<[string, string]> = []
    for (const k of plain.keys()) {
      const value = plain.getItem(k)
      if (value === null || k === MIGRATION_NOTICE) continue
      out.push([k, value])
    }
    for (const [key, secret] of memory) {
      const persisted = out.find(([k]) => k === key)
      if (persisted !== undefined) {
        if (isLlmKey(key)) {
          try {
            const parsed = JSON.parse(persisted[1]) as Record<string, unknown>
            persisted[1] = JSON.stringify({ ...parsed, apiKey: secret })
          } catch {
            /* the raw stored line stands */
          }
        } else {
          persisted[1] = secret
        }
      } else if (isLlmKey(key)) {
        out.push([key, JSON.stringify({ apiKey: secret })])
      } else {
        out.push([key, secret])
      }
    }
    return out
  }

  const lock = (): boolean => {
    if (memory.size === 0) return false
    memory.clear()
    for (const cb of [...lockedListeners]) {
      try {
        cb()
      } catch {
        /* one broken listener must not strand the rest */
      }
    }
    return true
  }

  const idleMinutes = (): number => readIdleMinutes(safeGetItem(plain, KEY_IDLE_SETTING))

  const checkIdle = (now = Date.now()): void => {
    if (memory.size > 0 && shouldLockVault(lastActivityAt, now, idleMinutes())) lock()
  }

  return {
    storage: {
      get,
      set,
      remove,
      entries,
      async getMany(keys) {
        return Promise.all(keys.map((key) => get(key).catch(() => null)))
      }
    },
    controls: {
      idleMinutes,
      setIdleMinutes(minutes: number): void {
        const n = Number.isFinite(minutes) && minutes >= 0 ? minutes : DEFAULT_KEY_IDLE_MINUTES
        plain.setItem(KEY_IDLE_SETTING, String(n))
        // Changing the guard is itself an interaction: the clock restarts.
        lastActivityAt = Date.now()
      },
      lock,
      hasSecrets: () => memory.size > 0,
      onLocked(cb: () => void): () => void {
        lockedListeners.add(cb)
        return () => {
          lockedListeners.delete(cb)
        }
      }
    },
    consumeMigrationNotice(): Promise<boolean> {
      // Awaits the migration: the flag only exists once a plaintext value
      // has actually been seen and moved — the boot notice must not race
      // the first storage read.
      return ensureMigrated().then(() => {
        if (plain.getItem(MIGRATION_NOTICE) === null) return false
        plain.removeItem(MIGRATION_NOTICE)
        return true
      })
    },
    startIdleWatch(): void {
      if (watchTimer !== null) return
      lastActivityAt = Date.now()
      activityHandler = () => {
        lastActivityAt = Date.now()
      }
      for (const ev of ACTIVITY_EVENTS) window.addEventListener(ev, activityHandler, { passive: true })
      watchTimer = setInterval(() => checkIdle(), IDLE_CHECK_MS)
    },
    stopIdleWatch(): void {
      if (watchTimer !== null) clearInterval(watchTimer)
      watchTimer = null
      if (activityHandler !== null) {
        for (const ev of ACTIVITY_EVENTS) window.removeEventListener(ev, activityHandler)
        activityHandler = null
      }
    },
    checkIdle
  }
}

function safeGetItem(plain: PlainKv, key: string): string | null {
  try {
    return plain.getItem(key)
  } catch {
    return null
  }
}
