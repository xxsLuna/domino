import { EventEmitter } from 'node:events'

/**
 * A fake `electron` module for main-flow tests: enough app, BrowserWindow,
 * ipcMain, Menu, protocol, net, safeStorage and shell for main.ts to load and
 * run, with no real window. Tests drive the webContents load events by hand
 * (`emit('did-start-loading')` and friends) and assert on what got `send`.
 */

export interface SentMessage {
  channel: string
  args: unknown[]
}

class FakeWebContents extends EventEmitter {
  destroyed = false
  readonly sent: SentMessage[] = []
  getURL(): string {
    return 'file:///app/renderer/index.html'
  }
  isDestroyed(): boolean {
    return this.destroyed
  }
  send(channel: string, ...args: unknown[]): void {
    this.sent.push({ channel, args })
  }
  setWindowOpenHandler(): void {}
}

class FakeBrowserWindow extends EventEmitter {
  static all: FakeBrowserWindow[] = []
  readonly webContents = new FakeWebContents()
  destroyed = false

  constructor(_opts?: unknown) {
    super()
    void _opts
    FakeBrowserWindow.all.push(this)
  }

  static getAllWindows(): FakeBrowserWindow[] {
    return FakeBrowserWindow.all.filter((w) => !w.destroyed)
  }

  loadFile(): void {}
  loadURL(): void {}
  show(): void {}
  isDestroyed(): boolean {
    return this.destroyed
  }
  isMinimized(): boolean {
    return false
  }
  restore(): void {}
  focus(): void {}

  /** The close the tests simulate: gone now, no flush-hold dance. */
  close(): void {
    this.destroyed = true
    this.webContents.destroyed = true
    this.emit('closed')
  }
}

class FakeIpcMain {
  readonly handlers = new Map<string, unknown>()
  /** Fire-and-forget channels main listens on (update:install and friends). */
  readonly ons = new Set<string>()
  handle(channel: string, fn: unknown): void {
    this.handlers.set(channel, fn)
  }
  on(channel: string): void {
    this.ons.add(channel)
  }
  removeListener(): void {}
}

class FakeApp extends EventEmitter {
  quitCalls = 0
  /** `app.exit(code)` calls in order — the updater's forced-exit path. */
  readonly exitCalls: number[] = []
  /** `app.relaunch(opts)` calls — the updater's restart path. */
  readonly relaunchCalls: unknown[] = []
  userDataDir = process.cwd()
  /** What `getPath('exe')` answers; the macOS updater derives the bundle from it. */
  exePath = '/opt/domino/domino-ui'
  isPackaged = false
  setName(): void {}
  getName(): string {
    return 'domino'
  }
  getVersion(): string {
    return '0.0.0-test'
  }
  requestSingleInstanceLock(): boolean {
    return true
  }
  isReady(): boolean {
    return true
  }
  whenReady(): Promise<void> {
    return Promise.resolve()
  }
  quit(): void {
    this.quitCalls++
  }
  exit(code = 0): void {
    this.exitCalls.push(code)
  }
  relaunch(opts?: unknown): void {
    this.relaunchCalls.push(opts)
  }
  setAboutPanelOptions(): void {}
  getPath(name: string): string {
    return name === 'exe' ? this.exePath : this.userDataDir
  }
}

export const app = new FakeApp()
export const BrowserWindow = FakeBrowserWindow
export const ipcMain = new FakeIpcMain()
export const Menu = {
  setApplicationMenu(): void {},
  buildFromTemplate: (template: unknown): unknown => template
}
export const nativeTheme = { shouldUseDarkColors: false }
export const protocol = {
  registerSchemesAsPrivileged(): void {},
  handle(_scheme: string, _handler: unknown): boolean {
    void _scheme
    void _handler
    return true
  }
}
const defaultNetFetch = async (): Promise<Response> => new Response('')
/** Tests swap `net.fetch` to script API and asset responses; reset restores it. */
export const net = {
  fetch: defaultNetFetch as (
    url: string,
    init?: Record<string, unknown>
  ) => Promise<Response>
}
/** Headers-received handlers an installed CSP hook would register; see main.ts. */
export type HeadersReceivedHandler = (
  details: { url: string; responseHeaders?: Record<string, string[]> },
  callback: (result: { responseHeaders?: Record<string, string[]> }) => void
) => void
export const webRequestHandlers: HeadersReceivedHandler[] = []
export const session = {
  defaultSession: {
    webRequest: {
      onHeadersReceived(handler: HeadersReceivedHandler): void {
        webRequestHandlers.push(handler)
      }
    }
  }
}
/**
 * Async safeStorage (Electron 45 deprecated the sync methods, 46 removes them):
 * the tests run with no keychain at all, i.e. exactly like a machine whose OS
 * keyring is unusable, so nothing here can be encrypted. `getSelectedStorageBackend`
 * is Linux-only in the real module but main asks it on any platform's CI, and
 * `decryptString` is deliberately absent — the KDE migration path must tolerate
 * it being gone.
 */
export const safeStorage = {
  isAsyncEncryptionAvailable: async (): Promise<boolean> => false,
  encryptStringAsync: async (plainText: string): Promise<Buffer> => {
    // like the real module on a machine without any keyring: with no async
    // availability, encryption itself cannot run
    throw new Error(`safeStorage is unavailable on this system (wrote ${plainText.length}b)`)
  },
  decryptStringAsync: async (): Promise<{ shouldReEncrypt: boolean; result: string }> => {
    throw new Error('no OS keychain in this test environment')
  },
  getSelectedStorageBackend: (): 'basic_text' => 'basic_text'
}
export const shell = {
  openExternal: async (_url: string): Promise<void> => {
    void _url
  }
}

/** Wipe one test's app so the next `import('./main')` starts from zero. */
export function resetFakeElectron(userDataDir: string): void {
  FakeBrowserWindow.all = []
  app.removeAllListeners()
  app.quitCalls = 0
  app.exitCalls.length = 0
  app.relaunchCalls.length = 0
  app.userDataDir = userDataDir
  app.exePath = '/opt/domino/domino-ui'
  app.isPackaged = false
  webRequestHandlers.length = 0
  ipcMain.handlers.clear()
  ipcMain.ons.clear()
  net.fetch = defaultNetFetch
}
