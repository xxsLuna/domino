import {
  app,
  BrowserWindow,
  ipcMain,
  Menu,
  nativeTheme,
  protocol,
  net,
  safeStorage,
  session,
  shell
} from 'electron'
import { join } from 'node:path'
import { readFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import type { NetEvent, NetRequest } from '@core/net'
import { assertBackendTarget, remoteTargetError, type TargetChecker } from '@core/net/external'
import { fetchGuarded } from '@core/net/targets'
import { DESKTOP_CSP } from '@core/security/csp'
import { dominoProtocolResponse } from './dominoProtocol'
import {
  cleanStaleDownloads,
  cancelUpdate,
  checkForUpdate,
  incompleteUpdate,
  installUpdate,
  RELEASES_URL,
  setBeforeExit
} from './updater'
import { KvStore, TransientCipherError, type Cipher } from './kvStore'
import { dominoFileFromArgv } from './openFileArg'
import { isExistingFile } from './existingFile'

/** What people see: dock/taskbar, installers, the macOS app menu. */
const DISPLAY_NAME = 'Domino UI'
// The internal name stays "domino" — it names the data folder and the keychain
// entry that encrypts saved API keys, so renaming it would lose them.
app.setName('domino')

/* --------------------------- app-origin boundary --------------------------- */
// The preload bridge (local files, BYOK keys, HTTP, self-update) is granted to
// this window's pages. These helpers define "our own page" for the navigation
// guard and the IPC sender checks — nothing else may reach the bridge.
const DEV_ORIGIN_URL = process.env['ELECTRON_RENDERER_URL'] ?? null
// Trailing slash so `.../renderer-evil/` can't match the prefix. Compared
// case-insensitively: Chromium canonicalizes the drive letter of file URLs
// differently from Node's pathToFileURL.
const RENDERER_DIR_PREFIX = DEV_ORIGIN_URL
  ? null
  : `${pathToFileURL(join(__dirname, '../renderer')).href.replace(/\/$/, '')}/`.toLowerCase()

function isAppUrl(url: string): boolean {
  if (DEV_ORIGIN_URL) {
    try {
      return new URL(url).origin === new URL(DEV_ORIGIN_URL).origin
    } catch {
      return false
    }
  }
  if (!RENDERER_DIR_PREFIX) return false
  try {
    const target = new URL(url)
    return target.protocol === 'file:' && target.href.toLowerCase().startsWith(RENDERER_DIR_PREFIX)
  } catch {
    return false
  }
}

/** Only pages served from the app's own origin may invoke privileged IPC. */
function trustedSender(sender: Electron.WebContents): boolean {
  try {
    return isAppUrl(sender.getURL())
  } catch {
    return false
  }
}

/** Only these schemes may be handed to the OS (blocks file:, smb:, custom handlers). */
const EXTERNAL_PROTOCOLS = new Set(['https:', 'http:', 'mailto:', 'tel:'])

/** Hosts reachable over cleartext http — the local mock/demo server only. */
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])

/**
 * The floor under every renderer-supplied URL on the LLM/API path: https
 * everywhere, plain http on this machine only, and never a cloud-metadata,
 * link-local, `*.internal`, `0.0.0.0/8` or carrier-NAT target
 * (@core/net/external). The renderer applies the stricter public fence to
 * `[api] external` targets; this is the one that cannot be talked around from
 * inside the page, and it is re-applied to every redirect hop.
 */
function backendFloor(url: URL): string | null {
  if (url.protocol === 'http:' && !LOOPBACK_HOSTS.has(url.hostname))
    return 'only https URLs are allowed (http is limited to localhost)'
  return assertBackendTarget(url)
}

/** The floor for a remote `.domino` file: a public host, plain http on this machine only. */
const definitionFloor: TargetChecker = remoteTargetError

/** Parse a renderer-supplied fetch URL and put it through `floor`. */
function parseRemoteUrl(raw: unknown, floor: TargetChecker): URL {
  if (typeof raw !== 'string') throw new Error('invalid URL')
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    throw new Error(`invalid URL: ${raw}`)
  }
  const why = floor(u)
  if (why) throw new Error(why)
  return u
}

// domino:// scheme must be registered before app ready.
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'domino',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true
    }
  }
])

/**
 * `DOMINO_KV_MAX_BULK_BYTES` sets the kv store's bulk-memory budget (bytes);
 * unset or invalid falls back to the store's own default. A QA lever first:
 * the eviction path must be exercisable on a packaged build without a store
 * big enough to trip the default on its own.
 */
function kvBudgetFromEnv(): number | undefined {
  const raw = process.env['DOMINO_KV_MAX_BULK_BYTES']
  if (!raw) return undefined
  const bytes = Number(raw)
  return Number.isFinite(bytes) && bytes > 0 ? bytes : undefined
}

/**
 * Electron tells a locked or still-starting key provider apart from unreadable
 * bytes only through the rejection text ("… is temporarily unavailable. Please
 * try again.", "safeStorage cannot be used before app is ready"), and the
 * difference decides whether the store may forget a value: locked is retried,
 * unreadable is kept and reported. So the text is read exactly once, here, and
 * handed on as a type.
 */
function asCipherFailure(err: unknown): unknown {
  const message = err instanceof Error ? err.message : String(err)
  const notYet =
    message.includes('temporarily unavailable') ||
    message.includes('before app is ready') ||
    message.includes('unavailable on this system') // the probe flipped between asking and using
  return notYet ? new TransientCipherError(message) : err
}

function createWindow(): void {
  // One window is the app. A second instance or an open-file event can arrive
  // while the launch path is still setting up; the first caller wins and the
  // rest just hand their file to the window that exists (or is being created).
  if (mainWindow && !mainWindow.isDestroyed()) return

  const win = new BrowserWindow({
    width: 1280,
    height: 840,
    // Narrow enough to exercise the phone layout, never so small it breaks.
    minWidth: 360,
    minHeight: 480,
    // Matches HeroUI's --background so resizing never flashes the wrong color.
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#0b0b0d' : '#f4f4f4',
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  })

  mainWindow = win
  win.on('closed', () => {
    if (mainWindow === win) mainWindow = null
    rendererReady = false
  })

  win.on('ready-to-show', () => win.show())

  // A file named by the launch arguments, a second instance or a macOS
  // open-file event may already be waiting; hand it over once the renderer's
  // listener exists (sending before this point would be lost). The flag
  // tracks the CURRENT page: a reload or a crashed renderer has no listener,
  // so it goes false whenever a load starts or the process goes away, and
  // every finished load flushes whatever arrived in the meantime (a path
  // that lands mid-reload opens when the reload finishes, newest wins).
  rendererReady = false
  win.webContents.on('did-start-loading', () => {
    rendererReady = false
  })
  win.webContents.on('render-process-gone', () => {
    rendererReady = false
  })
  win.webContents.on('did-finish-load', () => flushPendingOpenFile(win))

  // Closing the window tears the renderer down after its first IPC: its
  // pagehide flush (one awaited write after another) would be cut off. Hold
  // the close once, let the renderer write and acknowledge, flush the store,
  // then close for real.
  let closeFlushed = false
  win.on('close', (event) => {
    // A quit already flushed every renderer (before-quit runs first); holding
    // the close then would cancel the quit.
    if (closeFlushed || quitStarted) return
    event.preventDefault()
    closeFlushed = true
    void flushEverything([win]).finally(() => {
      if (!win.isDestroyed()) win.close()
    })
  })

  // A top-frame navigation away from the app origin would hand the privileged
  // bridge to whatever loads next (window.open is covered below, but plain
  // links, window.location and server redirects are not).
  const guardNavigation = (event: { preventDefault(): void }, url: string): void => {
    if (!isAppUrl(url)) event.preventDefault()
  }
  win.webContents.on('will-navigate', guardNavigation)
  win.webContents.on('will-redirect', guardNavigation)

  win.webContents.setWindowOpenHandler(({ url }) => {
    try {
      if (EXTERNAL_PROTOCOLS.has(new URL(url).protocol)) void shell.openExternal(url)
    } catch {
      /* malformed url — drop it */
    }
    return { action: 'deny' }
  })

  if (process.env['ELECTRON_RENDERER_URL']) {
    win.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    win.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

// domino:// scheme handler: inline content (domino://<name>?c=<urlencoded>)
// or remote fetch (domino://host/path.domino). The mapping itself — including
// the public-host fence and the per-hop redirect check — lives in
// ./dominoProtocol so it is testable without Electron; it applies the same
// public-host fence that `domino:read-file-url` below registers as
// `definitionFloor`.
function registerDominoProtocol(): void {
  protocol.handle('domino', (request) => dominoProtocolResponse(request.url, net.fetch))
}

let pendingOpenFile: string | null = null
/** The current window's renderer has loaded, so its open-file listener is live. */
let rendererReady = false
/** The one window the app owns; null after it closes (macOS keeps the app). */
let mainWindow: BrowserWindow | null = null
/** The app's key/value store (created once the app is ready). */
let kvStore: KvStore | null = null
/** Quit has begun: a late renderer write goes straight to disk, not on a timer. */
let quitStarted = false

/**
 * The single way an OS-supplied `.domino` path reaches the renderer — a first
 * launch argument, a second instance, or a macOS open-file event. A path that
 * is not an existing regular file (a folder named `deck.domino`, a path that
 * vanished) is dropped here, ignored exactly like a foreign argument, so the
 * loader never sees something it cannot read. Until the renderer's page is
 * loaded, the newest request waits in `pendingOpenFile`; sending it earlier
 * would be lost — and that includes a renderer mid-reload, whose listener is
 * gone until the new page finishes loading. A later request wins: the user
 * asked for that file last, and opening both would race.
 *
 * macOS keeps the app alive with no window after the last one closes, so an
 * open-file or second-instance request can arrive with nothing to send to.
 * Open a window then (the same createWindow as launch); its did-finish-load
 * flushes the pending path. Window creation itself needs Electron, so this
 * stays covered by the runtime check below rather than a unit test.
 */
function openDominoFile(filePath: string): void {
  if (!isExistingFile(filePath)) return
  pendingOpenFile = filePath
  const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null
  if (!win || win.webContents.isDestroyed()) {
    // Before ready the launch path creates the window right after this;
    // creating one here would be too early.
    if (app.isReady()) createWindow()
    return
  }
  if (!rendererReady) return
  pendingOpenFile = null
  win.webContents.send('domino:open-file', filePath)
}

/** Hand the waiting file (if any) to a renderer that just finished loading. */
function flushPendingOpenFile(win: BrowserWindow): void {
  rendererReady = true
  if (!pendingOpenFile) return
  const filePath = pendingOpenFile
  pendingOpenFile = null
  if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
    win.webContents.send('domino:open-file', filePath)
  }
}

/** How long a renderer gets to write its debounced state before quit goes on. */
const RENDERER_FLUSH_TIMEOUT_MS = 1_500

/**
 * Ask one window's renderer to write everything it still holds (views,
 * history, page blobs, snapshots) and wait for its acknowledgement — at most
 * RENDERER_FLUSH_TIMEOUT_MS, so a hung renderer can never block quitting.
 */
function flushRenderer(win: BrowserWindow): Promise<void> {
  if (win.isDestroyed() || win.webContents.isDestroyed()) return Promise.resolve()
  const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
  return new Promise<void>((resolve) => {
    let done = false
    const finish = (): void => {
      if (done) return
      done = true
      clearTimeout(timer)
      ipcMain.removeListener('storage:flush-done', onDone)
      resolve()
    }
    const onDone = (e: Electron.IpcMainEvent, ackId: unknown): void => {
      if (ackId === id && e.sender === win.webContents) finish()
    }
    const timer = setTimeout(finish, RENDERER_FLUSH_TIMEOUT_MS)
    ipcMain.on('storage:flush-done', onDone)
    try {
      win.webContents.send('storage:flush-request', id)
    } catch {
      finish()
    }
  })
}

/** Every open renderer writes its state, then the store writes to disk. */
async function flushEverything(windows: BrowserWindow[]): Promise<void> {
  await Promise.all(windows.map((w) => flushRenderer(w)))
  await kvStore?.flush().catch(() => undefined)
}

const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
} else {
  app.on('second-instance', (_event, argv) => {
    // Windows/Linux: the second launch carries the file it was asked to open
    // — a real file only; a folder named like one is ignored and the relaunch
    // just focuses the window. Focus first (the user is switching to us).
    const filePath = dominoFileFromArgv(argv, isExistingFile)
    const [win] = BrowserWindow.getAllWindows()
    if (win) {
      if (win.isMinimized()) win.restore()
      win.focus()
    }
    if (filePath) openDominoFile(filePath)
  })

  // Open *.domino via double click / "open with" (macOS). Registered before
  // ready because the event can arrive during launch, before the window exists.
  app.on('open-file', (event, filePath) => {
    event.preventDefault()
    openDominoFile(filePath)
  })

  app.whenReady().then(async () => {
    registerDominoProtocol()

    // The renderer policy, served as a header on every response the window's
    // session sees (only documents consume it; on subresources it is inert).
    // Packaged only: the dev server page runs vite's inline react preamble
    // and the HMR client, and a script-src 'self' header would kill both —
    // web ships its own copy of the policy as a meta tag (vite.web.config.ts,
    // same @core/security/csp source).
    if (app.isPackaged) {
      session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
        callback({
          responseHeaders: {
            ...details.responseHeaders,
            'Content-Security-Policy': [DESKTOP_CSP]
          }
        })
      })
    }

    app.setAboutPanelOptions({
      applicationName: DISPLAY_NAME,
      applicationVersion: app.getVersion()
    })
    if (process.platform === 'darwin') {
      // The default menu labels items with the internal name; spell out the display name.
      Menu.setApplicationMenu(
        Menu.buildFromTemplate([
          {
            label: DISPLAY_NAME,
            submenu: [
              { role: 'about', label: `About ${DISPLAY_NAME}` },
              { type: 'separator' },
              { role: 'hide', label: `Hide ${DISPLAY_NAME}` },
              { role: 'hideOthers' },
              { role: 'unhide' },
              { type: 'separator' },
              { role: 'quit', label: `Quit ${DISPLAY_NAME}` }
            ]
          },
          { role: 'editMenu' },
          { role: 'viewMenu' },
          { role: 'windowMenu' }
        ])
      )
    }

    // Windows/Linux: the file path arrives as a launch argument — a real file
    // only, so a folder named `deck.domino` is ignored like any foreign
    // argument. The same hand-off as open-file and second-instance; the
    // window picks it up as soon as its renderer can listen. A newer request
    // (an early second instance) already waiting is not overwritten.
    const launchFile = dominoFileFromArgv(process.argv, isExistingFile)
    createWindow()
    if (launchFile && pendingOpenFile === null) openDominoFile(launchFile)

    /** Invoke-style handlers: reject anything that isn't our own page. */
    const requireTrusted = (sender: Electron.WebContents): void => {
      if (!trustedSender(sender)) throw new Error('untrusted IPC sender')
    }

    ipcMain.handle('domino:read-file', async (e, filePath: unknown) => {
      requireTrusted(e.sender)
      if (typeof filePath !== 'string' || !/\.domino$/i.test(filePath)) {
        throw new Error('Not a .domino file')
      }
      return readFile(filePath, 'utf-8')
    })

    ipcMain.handle('domino:read-file-url', async (e, fileUrl: unknown) => {
      requireTrusted(e.sender)
      const url = parseRemoteUrl(fileUrl, definitionFloor)
      // Every hop re-validated: a public definition file that answers
      // `302 Location: https://169.254.169.254/` must not be read.
      const res = await fetchGuarded(
        net.fetch,
        url.href,
        { signal: AbortSignal.timeout(30_000) },
        definitionFloor
      )
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const text = await res.text()
      return text.length > 8_000_000 ? `${text.slice(0, 8_000_000)}\n…[truncated]` : text
    })

    /* ---------------- outbound HTTP (LLM providers, app APIs) ---------------- */
    // The renderer's fetch is bound by browser CORS, and some providers never
    // answer preflights (opencode zen) — so the renderer sends its requests
    // here (see @core/net) and the main process streams the response back.
    const HEAD_TIMEOUT_MS = 30_000
    const MAX_RESPONSE_BYTES = 64 * 1024 * 1024
    const ALLOWED_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'])
    /** In-flight fetches by request id, so the renderer can cancel them. */
    const pendingFetches = new Map<string, AbortController>()

    ipcMain.on('net:cancel', (_event, id: unknown) => {
      if (typeof id === 'string') pendingFetches.get(id)?.abort()
    })

    ipcMain.on('net:fetch', async (event, id: string, url: string, req: NetRequest) => {
      const send = (msg: NetEvent): void => {
        if (!event.sender.isDestroyed()) event.sender.send('net:event', id, msg)
      }
      if (!trustedSender(event.sender)) {
        send({ type: 'error', message: 'untrusted IPC sender' })
        return
      }
      const controller = new AbortController()
      if (typeof id === 'string') pendingFetches.set(id, controller)
      try {
        const target = parseRemoteUrl(url, backendFloor)
        const method = String(req?.method ?? 'GET').toUpperCase()
        if (!ALLOWED_METHODS.has(method)) throw new Error(`unsupported method: ${method}`)
        // Headers must be plain [name, value] pairs of strings.
        const headers: Array<[string, string]> = Array.isArray(req?.headers)
          ? req.headers.filter(
              (h): h is [string, string] =>
                Array.isArray(h) && h.length === 2 && h.every((v) => typeof v === 'string')
            )
          : []
        // Wait for response headers only — a streaming body may legitimately
        // run for minutes, but a server that never answers must not hang.
        let timer: ReturnType<typeof setTimeout> | undefined
        const headDeadline = new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error('timed out waiting for response')),
            HEAD_TIMEOUT_MS
          )
          timer.unref?.()
        })
        let res: Response
        try {
          res = await Promise.race([
            // `redirect: 'manual'` means the renderer's guarded fetch follows
            // hops itself, re-checking each one; otherwise this process walks
            // the chain, re-checking it here against the same floor.
            fetchGuarded(
              net.fetch,
              target.href,
              {
                method,
                headers,
                body: req?.body,
                signal: controller.signal,
                redirect: req?.redirect === 'manual' ? 'manual' : 'follow'
              },
              backendFloor
            ),
            headDeadline
          ])
        } finally {
          if (timer) clearTimeout(timer)
        }
        send({
          type: 'head',
          status: res.status,
          statusText: res.statusText,
          headers: [...res.headers]
        })
        if (res.body) {
          const reader = res.body.getReader()
          const decoder = new TextDecoder()
          let received = 0
          for (;;) {
            const { done, value } = await reader.read()
            if (done) break
            received += value.byteLength
            if (received > MAX_RESPONSE_BYTES) {
              await reader.cancel().catch(() => {})
              throw new Error('response exceeded the size limit')
            }
            const text = decoder.decode(value, { stream: true })
            if (text) send({ type: 'chunk', text })
          }
          const tail = decoder.decode()
          if (tail) send({ type: 'chunk', text: tail })
        }
        send({ type: 'end' })
      } catch (err) {
        send({ type: 'error', message: (err as Error).message })
      } finally {
        if (typeof id === 'string') pendingFetches.delete(id)
      }
    })

    /* ---------------------------- self-update ---------------------------- */
    // The renderer only triggers; the release URL and asset stay in this process.
    ipcMain.handle('update:check', (e) => {
      requireTrusted(e.sender)
      return checkForUpdate()
    })
    // The Settings info section shows the app's own version — the value the
    // app process runs (`app.getVersion()`), not a build-time guess.
    ipcMain.handle('update:version', (e) => {
      requireTrusted(e.sender)
      return app.getVersion()
    })
    // A leftover install-attempt marker (macOS rollback, SmartScreen): the
    // modal asks once per attempt what happened to the last update.
    ipcMain.handle('update:incomplete', (e) => {
      requireTrusted(e.sender)
      return incompleteUpdate()
    })
    // Whatever a crashed run left mid-download is dead weight now: sweep the
    // updater's own stale temp names before any new attempt starts.
    void cleanStaleDownloads()
    ipcMain.on('update:install', (event) => {
      if (!trustedSender(event.sender)) return
      const send = (channel: string, payload: unknown): void => {
        if (!event.sender.isDestroyed()) event.sender.send(channel, payload)
      }
      installUpdate((p) => send('update:progress', p)).catch((err: Error) =>
        send('update:error', err.message)
      )
    })
    // Aborting the download is the modal's cancel button; once the installer
    // owns the process it answers false and nothing is cancelled.
    ipcMain.on('update:cancel', (event) => {
      if (trustedSender(event.sender)) cancelUpdate()
    })
    ipcMain.on('update:open-releases', (event) => {
      if (trustedSender(event.sender)) void shell.openExternal(RELEASES_URL)
    })

    /* ------------- key/value store (BYOK keys, tokens, app data) ------------- */
    // Secrets stay encrypted in secure-store.json; bulk per-domino data lives
    // in one small file per key (see kvStore.ts). Bulk values are served from
    // memory up to a byte budget (LRU-evicted back to their files, re-read on
    // demand), writes are debounced and flushed before quit.
    // Test-only: DOMINO_NO_KEYRING=1 simulates a machine whose OS keyring is
    // unusable (the store then keeps secrets session-only; see kvStore.set),
    // so the refusal path can be exercised without touching the real keychain.
    const keyringForcedOff = process.env['DOMINO_NO_KEYRING'] === '1'
    // Electron 45 deprecated the synchronous safeStorage methods and 46 removes
    // them; the async ones use the same per-platform keys, so ciphertext an
    // older build wrote still opens here unchanged.
    //
    // `getSelectedStorageBackend()` answers only once the app is ready, and it
    // names the secret store this process will use: `kwallet*` is the one where
    // the async provider and the deprecated sync one read DIFFERENT entries, so
    // only there is a legacy read worth offering.
    const kwalletNeedsMigration =
      process.platform === 'linux' &&
      safeStorage.getSelectedStorageBackend().startsWith('kwallet') &&
      typeof safeStorage.decryptString === 'function'
    const cipher: Cipher = {
      available: async () => !keyringForcedOff && (await safeStorage.isAsyncEncryptionAvailable()),
      encrypt: async (value) => (await safeStorage.encryptStringAsync(value)).toString('base64'),
      decrypt: async (stored) => {
        try {
          const got = await safeStorage.decryptStringAsync(Buffer.from(stored, 'base64'))
          return { plain: got.result, reEncrypt: got.shouldReEncrypt }
        } catch (err) {
          throw asCipherFailure(err)
        }
      },
      // KDE only: the async key provider reads `<app> Keys` while a
      // sync-based build wrote `Chromium Keys`, so on that backend an older
      // build's bytes need one sync read to move onto the async key. The
      // store verifies the re-encrypted copy and keeps the original bytes in
      // `secure-store.pre-async.json` until a later run reads the replacement.
      // REVIEWED GATE: this line is what keeps KDE installs from silently
      // losing their secrets, so the Electron 46 bump is gated on
      // electron/electron#55760 being fixed (46 removes the sync API).
      ...(kwalletNeedsMigration
        ? {
            legacyDecrypt: async (stored: string): Promise<string | null> => {
              try {
                return safeStorage.decryptString(Buffer.from(stored, 'base64')) // 46: remove after electron#55760 fixed
              } catch {
                return null // neither provider opens these bytes; the store keeps them anyway
              }
            }
          }
        : {})
    }
    const kv = new KvStore({
      dir: app.getPath('userData'),
      // QA and power users can set another bulk-memory cap (bytes); unset →
      // the store's default (see DEFAULT_BULK_BUDGET_BYTES).
      maxBulkBytes: kvBudgetFromEnv(),
      cipher,
      // A failed write reaches every window: the renderer surfaces it.
      onError: (key, err) => {
        for (const win of BrowserWindow.getAllWindows()) {
          if (!win.webContents.isDestroyed()) win.webContents.send('secure:error', key, err.message)
        }
      },
      log: (message) => console.warn(`[kv] ${message}`)
    })
    kvStore = kv
    // Start the load now rather than at the first read: it settles removals a
    // locked keyring deferred in an earlier run (kv/pending-removals.json),
    // so a key the user deleted stays deleted before the renderer ever asks.
    void kv.getMany([]).catch(() => undefined)
    // An update that exits the process directly (app.exit) skips before-quit,
    // so the same full flush every quit path gets — renderers first, then the
    // store — has to run on that path too. The updater awaits this before
    // app.exit on macOS/Linux; Windows and the macOS swap go through app.quit,
    // whose before-quit handler below flushes the same way.
    setBeforeExit(() => flushEverything(BrowserWindow.getAllWindows()))

    ipcMain.handle('secure:get', (e, key: unknown) => {
      requireTrusted(e.sender)
      return typeof key === 'string' ? kv.get(key) : null
    })

    ipcMain.handle('secure:getMany', (e, keys: unknown) => {
      requireTrusted(e.sender)
      if (!Array.isArray(keys) || !keys.every((k) => typeof k === 'string')) {
        throw new Error('invalid secure store keys')
      }
      return kv.getMany(keys as string[])
    })

    ipcMain.handle('secure:set', (e, key: unknown, value: unknown) => {
      requireTrusted(e.sender)
      if (typeof key !== 'string' || typeof value !== 'string') {
        throw new Error('invalid secure store arguments')
      }
      // Once quitting, the debounce timer (unref'd) would not outlive the
      // process: write through.
      if (quitStarted) return kv.set(key, value).then(() => kv.flush())
      return kv.set(key, value)
    })

    ipcMain.handle('secure:remove', (e, key: unknown) => {
      requireTrusted(e.sender)
      if (typeof key !== 'string') throw new Error('invalid secure store key')
      if (quitStarted) return kv.remove(key).then(() => kv.flush())
      return kv.remove(key)
    })

    // Can a saved secret be encrypted at all right now, and does the disk
    // still hold an unencrypted one? Settings shows a warning line from this.
    ipcMain.handle('secure:key-status', (e) => {
      requireTrusted(e.sender)
      return kv.keyStatus()
    })

    // Every [key, value] — the storage-management settings use it to compute
    // per-domino sizes.
    ipcMain.handle('secure:entries', (e) => {
      requireTrusted(e.sender)
      return kv.entries()
    })

    // The renderer flushes its own debounced writes on pagehide; this makes
    // sure they reach disk before the process goes.
    ipcMain.handle('secure:flush', (e) => {
      requireTrusted(e.sender)
      return kv.flush()
    })

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow()
    })
  })

  // Debounced storage writes must land before the process exits. before-quit
  // fires BEFORE the windows close (Cmd+Q, menu Quit, an updater's
  // app.quit): every renderer first writes its own debounced state and
  // acknowledges, then the store goes to disk, then quit resumes.
  let quitFlushed = false
  app.on('before-quit', (event) => {
    quitStarted = true
    if (quitFlushed) return
    event.preventDefault()
    quitFlushed = true
    void flushEverything(BrowserWindow.getAllWindows()).finally(() => app.quit())
  })

  // Anything written after that flush (a late renderer set) still lands.
  let willQuitFlushing = false
  app.on('will-quit', (event) => {
    const kv = kvStore
    if (willQuitFlushing || !kv?.dirty) return
    event.preventDefault()
    willQuitFlushing = true
    void kv
      .flush()
      .catch(() => undefined)
      .finally(() => app.quit())
  })

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })
}

export { pathToFileURL }
