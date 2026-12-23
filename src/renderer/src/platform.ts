import { Capacitor, registerPlugin, SystemBars, SystemBarsStyle } from '@capacitor/core'
import { SecureStorage } from '@aparajita/capacitor-secure-storage'
import { bridgedFetch, setHttpFetch, setStreamTransport, type NetTransport } from '@core/net'
import type { KeyValueStorage } from '@core/session/prefs'
import { isQuotaError, type BulkKeyValueStorage } from '@core/session/kv'
import { withQuotaRelief, type StorageErrorEvent } from '@core/session/storageAudit'
import { externalHrefFor } from '@core/ui/links'
import type { NativeStreamPlugin } from './nativeStream'
import { createWebVault, type PlainKv, type WebKeyControls, type WebVault } from './webVault'

/**
 * Platform bridge: the renderer talks to Electron through window.dominoBridge
 * when present; on Android (Capacitor) everything rides the Keystore, and on
 * web it falls back to localStorage — with ONE exception: secrets (LLM keys,
 * tokens, session vars) never persist there and live in this tab's memory
 * only (webVault, #118). Core code only ever sees the KeyValueStorage
 * interface.
 */

interface SecureStore {
  get(key: string): Promise<string | null>
  set(key: string, value: string): Promise<void>
  remove(key: string): Promise<void>
  entries?(): Promise<Array<[string, string]>>
  getMany?(keys: string[]): Promise<Array<string | null>>
  flush?(): Promise<void>
  keyStatus?(): Promise<KeyStorageStatus>
  onError?(cb: (key: string, message: string) => void): () => void
  onFlushRequest?(cb: () => Promise<void>): () => void
}

/**
 * Desktop secret-persistence status (mirrors `KeyStatus` in the main-process
 * kvStore). `encryptionAvailable: false` means a saved key is kept for this
 * session only; `unencryptedKeys` names keys an older build left on disk as
 * `plain:…` — readable, but not protected; `undecryptableKeys` names stored
 * values that will not open (they stay on disk untouched, and saving the key
 * again replaces them); `temporarilyLocked` means the OS keyring is only locked
 * or still starting, so those values are on hold and read again once it is back.
 */
export interface KeyStorageStatus {
  encryptionAvailable: boolean
  unencryptedKeys: string[]
  undecryptableKeys: string[]
  temporarilyLocked: boolean
}

interface DominoBridge {
  readFile(filePath: string): Promise<string>
  readFileUrl(fileUrl: string): Promise<string>
  onOpenFile(cb: (filePath: string) => void): void
  secure?: SecureStore
  netFetch?: NetTransport
  pathForFile?(file: File): string
  update?: UpdateBridge
}

export interface UpdateInfo {
  current: string
  version: string
  notes: string
  url: string
  assetName: string
  size: number
}

export type UpdateProgress =
  | { phase: 'download'; received: number; total: number }
  | { phase: 'install' }
  /** The download was cancelled: the partial file is gone, a retry starts over. */
  | { phase: 'cancelled' }
  /** Android: the installer took the APK — this app's part is done (0.8.0). */
  | { phase: 'handedOff' }

/**
 * Where the update dialog's update comes from: the Electron bridge, or the
 * mobile sources in UpdateDialog/nativeInstall (desktop semantics unchanged;
 * the mobile modes gained a real download→verify→handoff flow in 0.8.0).
 */
export interface UpdateSource {
  /** desktop installs in place; mobile hands the APK to the system installer. */
  mode: 'desktop' | 'mobile'
  check(): Promise<UpdateInfo | null>
  install(onProgress: (p: UpdateProgress) => void, onError: (message: string) => void): void
  /** Abort the download in flight; absent where nothing is downloaded here. */
  cancel?(): void
  /** A leftover install-attempt marker, answered once. */
  incomplete?(): Promise<UpdateAttempt | null>
  openReleases(): void
  /** Overrides the "what will happen" line when the default does not fit. */
  note?(): string
  /** The line shown once the installer owns the install (Android handoff). */
  handoffNote?(version: string): string
}

/** One install attempt the app process recorded before its installer took over. */
export interface UpdateAttempt {
  version: string
  at: string
  /** The asset file name downloaded for that attempt. */
  asset: string
}

interface UpdateBridge {
  check(): Promise<UpdateInfo | null>
  /** Present on the desktop bridge: the app process's own `app.getVersion()`. */
  version?(): Promise<string>
  /** Present on the desktop bridge: a leftover attempt marker, answered once. */
  incomplete?(): Promise<UpdateAttempt | null>
  install(onProgress: (p: UpdateProgress) => void, onError: (message: string) => void): void
  cancel(): void
  openReleases(): void
}

declare global {
  interface Window {
    dominoBridge?: DominoBridge
  }
}

export function isElectron(): boolean {
  return Boolean(window.dominoBridge)
}

/** Android/iOS shell (Capacitor), as opposed to a browser or Electron. */
export function isNativeMobile(): boolean {
  return Capacitor.isNativePlatform()
}

/**
 * Open a link OUTSIDE the current screen.
 *
 * - Phone shell (Android/iOS): an in-app browser sheet (Custom Tabs) — the
 *   app stays open and closing the sheet lands back on the same screen. The
 *   WebView refuses `target="_blank"` windows by itself, so without this an
 *   RSS row's article tap silently does nothing.
 * - Electron: `window.open` is denied by the main process and reopened with
 *   the system's default browser.
 * - Web: a new tab.
 */
export async function openExternalUrl(url: string): Promise<void> {
  if (isNativeMobile()) {
    try {
      const { Browser } = await import('@capacitor/browser')
      await Browser.open({ url })
      return
    } catch {
      /* shell without the Browser plugin: fall back to the plain path */
    }
  }
  window.open(url, '_blank', 'noopener')
}

/**
 * On the phone shell only: a pressed link leaves through the in-app browser,
 * and `window.open` (an update's release page, an APK) gets the same door —
 * a WebView has no second window for it. Other shells keep native link
 * behaviour (tabs on web, default browser on Electron).
 */
export function installLinkHandling(): void {
  if (!isNativeMobile()) return
  document.addEventListener(
    'click',
    (e) => {
      const target = e.target instanceof Element ? e.target : null
      const anchor = target?.closest('a[href]') as HTMLAnchorElement | null
      const url = externalHrefFor(anchor, window.location.origin)
      if (!url) return
      e.preventDefault()
      void openExternalUrl(url)
    },
    true
  )
  window.open = ((url?: string | URL | null) => {
    const href = url === null || url === undefined ? '' : String(url)
    if (/^https?:/i.test(href)) void openExternalUrl(href)
    return null
  }) as typeof window.open
}

/** Status/navigation bar icons readable on the current theme (edge-to-edge). */
export function syncSystemBars(theme: 'light' | 'dark'): void {
  if (!isNativeMobile()) return
  void SystemBars.setStyle({
    style: theme === 'dark' ? SystemBarsStyle.Dark : SystemBarsStyle.Light
  }).catch(() => {
    /* older shells without SystemBars: keep the default */
  })
}

/** On desktop, outbound HTTP runs in the main process — free of browser CORS. */
export function installPlatformFetch(): void {
  const transport = window.dominoBridge?.netFetch
  if (transport) {
    setHttpFetch(bridgedFetch(transport))
    return
  }
  // Android (CapacitorHttp) also bypasses CORS natively. A plain browser page
  // has neither escape hatch, so cross-origin calls ride the dev/preview
  // relay proxy (see vite.web.config.ts) — same marker header as /zen. The
  // relay only exists on the vite dev/preview server; production web hosting
  // must deploy its own endpoint at /relay with the same rules.
  if (!Capacitor.isNativePlatform()) {
    setHttpFetch(relayFetch(globalThis.fetch.bind(globalThis)))
    return
  }
  installNativeStream()
}

/**
 * Android only: streamed LLM responses open on the DominoStream plugin's own
 * socket instead of the CapacitorHttp-patched fetch — that one resolves only
 * once the whole body has arrived, so an SSE turn showed no first token until
 * the answer was complete and cancelling a turn left the native request
 * running. Everything else (feeds, [api] calls, error bodies) stays on
 * CapacitorHttp, which exists to bypass provider CORS. Without the plugin
 * (web build, older install) the stream transport simply stays unset and the
 * current fetch path keeps serving unchanged.
 */
function installNativeStream(): void {
  if (Capacitor.getPlatform() !== 'android') return
  if (!Capacitor.isPluginAvailable('DominoStream')) {
    // Instrumentation the owner contract asks for: a device run can see, on
    // the one log path the app has, that streams ride the buffered fallback.
    console.info('[domino-stream] fallback=plugin-missing (today\'s buffered fetch path)')
    return
  }
  void import('./nativeStream')
    .then(({ createNativeStreamTransport }) => {
      setStreamTransport(
        createNativeStreamTransport(registerPlugin<NativeStreamPlugin>('DominoStream'))
      )
    })
    .catch(() => {
      console.info('[domino-stream] fallback=adapter-unavailable (today\'s buffered fetch path)')
    })
}

const RELAY_CLIENT_HEADER = 'x-domino-client'
const RELAY_CLIENT_VALUE = 'domino-web'

/**
 * Rewriter turning cross-origin http(s) calls into same-origin /relay?url=…
 *
 * For url + init callers (every httpFetch call site) the relayed request is
 * rebuilt from the ORIGINAL init: copying the constructed Request instead
 * carries the body as a bare ReadableStream, which Chromium refuses to
 * dispatch without duplex mode — every POST died client-side as
 * "Failed to fetch" before ever reaching the relay.
 */
function relayFetch(inner: typeof fetch): typeof fetch {
  return (input, init) => {
    let rawUrl: string
    if (input instanceof Request) rawUrl = input.url
    else if (input instanceof URL) rawUrl = input.href
    else rawUrl = input
    let resolved: URL
    try {
      resolved = new URL(rawUrl, window.location.href)
    } catch {
      return inner(input, init)
    }
    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') return inner(input, init)
    if (resolved.origin === window.location.origin) return inner(input, init)

    const relayUrl = `/relay?url=${encodeURIComponent(resolved.href)}`
    if (input instanceof Request) {
      // No separate init to rebase onto — copy path. Our callers always pass
      // url + init, so this never carries a body (where the copy breaks).
      const relayed = new Request(relayUrl, input)
      relayed.headers.set(RELAY_CLIENT_HEADER, RELAY_CLIENT_VALUE)
      return inner(relayed)
    }
    const headers = new Headers(init?.headers)
    headers.set(RELAY_CLIENT_HEADER, RELAY_CLIENT_VALUE)
    return inner(relayUrl, { ...init, headers })
  }
}

function localStorageAdapter(): BulkKeyValueStorage {
  return {
    async get(key) {
      return window.localStorage.getItem(key)
    },
    async getMany(keys) {
      return keys.map((key) => window.localStorage.getItem(key))
    },
    async set(key, value) {
      window.localStorage.setItem(key, value)
    },
    async remove(key) {
      window.localStorage.removeItem(key)
    },
    async entries() {
      return Object.keys(window.localStorage).map((k) => [k, window.localStorage.getItem(k) ?? ''])
    }
  }
}

/**
 * Native shells store domino:* values encrypted (Android Keystore / iOS
 * Keychain) instead of plain WebView localStorage. First use migrates every
 * existing key across — copying, VERIFYING the copy, and only then deleting
 * the original; a failed copy keeps the legacy value readable forever via the
 * get() fallback, so the LLM key can never be lost by this upgrade.
 */
function secureAdapter(): BulkKeyValueStorage {
  const legacy = localStorageAdapter()
  let migrated: Promise<void> | null = null
  const ensureMigrated = (): Promise<void> => {
    if (!migrated) {
      migrated = (async () => {
        try {
          const keys = Object.keys(window.localStorage).filter((k) => k.startsWith('domino:'))
          for (const key of keys) {
            const value = window.localStorage.getItem(key)
            if (value === null) continue
            await SecureStorage.setItem(key, value)
            if ((await SecureStorage.getItem(key)) === value) {
              window.localStorage.removeItem(key)
            }
          }
        } catch {
          /* secure store unavailable — legacy fallback keeps serving reads */
        }
      })()
    }
    return migrated
  }
  const get = async (key: string): Promise<string | null> => {
    await ensureMigrated()
    const value = await SecureStorage.getItem(key)
    return value !== null ? value : legacy.get(key)
  }
  return {
    get,
    async getMany(keys) {
      return Promise.all(keys.map((key) => get(key).catch(() => null)))
    },
    async set(key, value) {
      await ensureMigrated()
      await SecureStorage.setItem(key, value)
    },
    async remove(key) {
      await ensureMigrated()
      await SecureStorage.removeItem(key)
      await legacy.remove(key)
    },
    async entries() {
      await ensureMigrated()
      const keys = await SecureStorage.keys()
      const out: Array<[string, string]> = []
      for (const key of keys) {
        const value = await SecureStorage.getItem(key)
        if (value !== null) out.push([key, value])
      }
      return out
    }
  }
}

/**
 * Web (#118): the browser has nothing like safeStorage or the Keystore, so
 * every secret that used to ride localStorage now lives in the session-only
 * vault — memory only, idle-wiped, re-entered after a reload. Under the
 * mutation switch (`domino:webkey-store=plain`) the vault persists like the
 * old plaintext build again; the disk-grep e2e test uses it to prove its own
 * teeth.
 */
function webLocalStorage(): PlainKv {
  return {
    getItem: (key) => window.localStorage.getItem(key),
    setItem: (key, value) => {
      window.localStorage.setItem(key, value)
    },
    removeItem: (key) => {
      window.localStorage.removeItem(key)
    },
    keys: () => Object.keys(window.localStorage)
  }
}

/* ------------------------- storage failure reporting ------------------------ */

export type { StorageErrorEvent }

const storageListeners = new Set<(e: StorageErrorEvent) => void>()

/**
 * Get told about storage failures (quota, disk) — the runtime shows them
 * instead of persistence silently stopping. Returns an unsubscribe.
 */
export function onStorageError(listener: (e: StorageErrorEvent) => void): () => void {
  storageListeners.add(listener)
  return () => {
    storageListeners.delete(listener)
  }
}

function emitStorageError(e: StorageErrorEvent): void {
  for (const listener of storageListeners) {
    try {
      listener(e)
    } catch {
      /* one broken listener must not hide the event from the rest */
    }
  }
}

/* --------------------------------- storage -------------------------------- */

let cached: BulkKeyValueStorage | null = null
let webVault: WebVault | null = null

export function getStorage(): KeyValueStorage {
  if (cached) return cached
  const bridge = window.dominoBridge
  const secure = bridge?.secure
  if (secure) {
    cached = withQuotaRelief(
      {
        get: (key) => secure.get(key),
        set: (key, value) => secure.set(key, value),
        remove: (key) => secure.remove(key),
        ...(secure.entries ? { entries: () => secure.entries!() } : {}),
        ...(secure.getMany ? { getMany: (keys: string[]) => secure.getMany!(keys) } : {})
      },
      emitStorageError
    )
    // The main process writes on its own debounce: its failures arrive here.
    secure.onError?.((key, message) =>
      emitStorageError({
        key,
        error: new Error(message),
        quota: isQuotaError(new Error(message)),
        recovered: false,
        evicted: []
      })
    )
  } else if (isNativeMobile()) {
    cached = withQuotaRelief(secureAdapter(), emitStorageError)
  } else {
    webVault = createWebVault(webLocalStorage())
    cached = withQuotaRelief(webVault.storage, emitStorageError)
    webVault.startIdleWatch()
  }
  return cached
}

/**
 * Web only: the session-key controls (idle timeout, manual wipe, wipe
 * event). Null on desktop/Android, where secrets sit in the keyring or the
 * Keystore and nothing here can or should wipe them.
 */
export function getWebKeyControls(): WebKeyControls | null {
  if (cached === null) getStorage()
  return webVault?.controls ?? null
}

/** Web only: wipe every session secret from memory (the "clear key" button). */
export function lockWebKeys(): boolean {
  return getWebKeyControls()?.lock() ?? false
}

/** Web only: subscribe to vault wipes (idle or manual). Elsewhere a no-op. */
export function onWebKeyLocked(cb: () => void): () => void {
  const controls = getWebKeyControls()
  return controls ? controls.onLocked(cb) : () => undefined
}

/**
 * Web only: resolves true ONCE right after this build's first run moved an
 * older build's plaintext secrets out of storage — the one-time re-entry
 * notice.
 */
export function consumeWebKeyMigrationNotice(): Promise<boolean> {
  if (cached === null) getStorage()
  return webVault ? webVault.consumeMigrationNotice() : Promise.resolve(false)
}

/**
 * Desktop only: whether a saved secret can be encrypted at all right now,
 * and whether an older build left one unencrypted on disk. Null outside
 * Electron — web (secrets are session-memory by design, see webVault) and
 * Android (Keystore) have no such failure to report and keep their existing
 * behaviour.
 */
export async function getKeyStorageStatus(): Promise<KeyStorageStatus | null> {
  const secure = window.dominoBridge?.secure
  if (!secure?.keyStatus) return null
  try {
    return await secure.keyStatus()
  } catch {
    return null // a status line is never worth breaking Settings over
  }
}

/**
 * Push buffered writes toward disk. The core stores flush their own debounced
 * writes (ScreenStore.flush / SessionStore.flush); this asks the Electron
 * main process to write what it still holds in memory. No-op elsewhere.
 */
export async function flushStorage(): Promise<void> {
  try {
    await window.dominoBridge?.secure?.flush?.()
  } catch {
    /* best effort on the way out */
  }
}

/** Renderer-side writers the main process waits for before it quits (onQuitFlush). */
const quitFlushers = new Set<() => Promise<void>>()
let quitFlushWired = false

/**
 * Register an async flush the Electron main process runs — and waits for —
 * before it quits or closes the window: pagehide alone fires too late
 * (Cmd+Q, app.quit) or is cut off by window teardown after the first IPC.
 * No-op outside Electron. Returns an unsubscribe.
 */
export function onQuitFlush(cb: () => Promise<void>): () => void {
  quitFlushers.add(cb)
  const secure = window.dominoBridge?.secure
  if (!quitFlushWired && secure?.onFlushRequest) {
    quitFlushWired = true
    secure.onFlushRequest(async () => {
      await Promise.all([...quitFlushers].map((f) => f().catch(() => undefined)))
    })
  }
  return () => {
    quitFlushers.delete(cb)
  }
}

/**
 * On the phone shell only: run the quit flushers when the app falls to the
 * background — the moment debounced screen state must reach disk. (Capacitor
 * 8 removed the old `terminate` event; activity teardown surfaces as
 * pagehide, which the store's own onAppHidden hooks already cover, and a
 * process kill cannot be caught at all — so the BACKGROUND moment is the
 * one worth taking early. The stores' writes are idempotent; a double flush
 * is harmless.)
 */
export function installTerminateFlush(): void {
  if (!isNativeMobile()) return
  void import('@capacitor/app')
    .then(({ App }) => {
      void App.addListener('appStateChange', ({ isActive }) => {
        if (isActive) return
        void Promise.allSettled([...quitFlushers].map((f) => f().catch(() => undefined)))
      })
    })
    .catch(() => {
      /* shell without the App plugin: pagehide stays the only hook */
    })
}

/**
 * Run `cb` whenever the app is about to be hidden or unloaded (pagehide,
 * tab/app switch, window close) — the moment debounced persistence must be
 * flushed. Returns an unsubscribe.
 */
export function onAppHidden(cb: () => void): () => void {
  const onVisibility = (): void => {
    if (document.visibilityState === 'hidden') cb()
  }
  window.addEventListener('pagehide', cb)
  window.addEventListener('beforeunload', cb)
  document.addEventListener('visibilitychange', onVisibility)
  return () => {
    window.removeEventListener('pagehide', cb)
    window.removeEventListener('beforeunload', cb)
    document.removeEventListener('visibilitychange', onVisibility)
  }
}
