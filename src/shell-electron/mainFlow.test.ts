import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DESKTOP_CSP } from '@core/security/csp'

/**
 * The whole open-file hand-off, driven by hand: main.ts loads against a fake
 * electron (fakeElectron.ts), the test fires the webContents load events the
 * real one would fire, and we assert exactly which paths reach the renderer
 * and when. Covers both review fixes: a `.domino`-named folder is ignored,
 * and a path that arrives while the page is loading or reloading opens when
 * the load finishes, newest wins.
 */
vi.mock('electron', () => import('./fakeElectron'))

type FakeModule = typeof import('./fakeElectron')
type OpenSend = { channel: string; args: unknown[] }

const EXE = '/opt/domino/domino-ui'
const openFileSends = (wc: { sent: OpenSend[] }): OpenSend[] =>
  wc.sent.filter((m) => m.channel === 'domino:open-file')

let root = ''
let deckDir = ''
const paths = new Map<string, string>()
const userDataDirs: string[] = []
const originalArgv = process.argv

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'domino-main-flow-'))
  deckDir = join(root, 'deck.domino') // a folder named like a file
  mkdirSync(deckDir)
  for (const name of ['alpha', 'beta', 'gamma', 'delta']) {
    const p = join(root, `${name}.domino`)
    writeFileSync(p, '<broken domino\n')
    paths.set(name, p)
  }
})

afterAll(() => {
  rmSync(root, { recursive: true, force: true })
})

afterEach(() => {
  process.argv = originalArgv
  delete process.env['ELECTRON_RENDERER_URL']
})

/** Load main.ts fresh with this launch argv; resolves once it is set up. */
async function bootMain(argv: string[], packaged = false): Promise<FakeModule> {
  vi.resetModules()
  const userData = mkdtempSync(join(root, 'ud-'))
  userDataDirs.push(userData)
  process.env['ELECTRON_RENDERER_URL'] = 'http://127.0.0.1:5173/'
  process.argv = [EXE, ...argv]
  // Import the mock through the mocked id so it is THE module instance main
  // gets: the vi.mock factory result is created once and reused across
  // resetModules, while a direct import('./fakeElectron') would fork a copy.
  const fake = (await import('electron')) as unknown as FakeModule
  fake.resetFakeElectron(userData)
  fake.app.isPackaged = packaged
  await import('./main')
  await vi.waitFor(() => {
    expect(fake.ipcMain.handlers.has('domino:read-file')).toBe(true)
  })
  return fake
}

const pathOf = (name: string): string => paths.get(name) ?? ''
const secondInstance = (fake: FakeModule, name: string): void => {
  fake.app.emit('second-instance', {}, [EXE, pathOf(name)])
}

describe('main open-file hand-off (driven load events)', () => {
  it('launch: a folder named deck.domino is ignored and only the real file opens', async () => {
    const fake = await bootMain([deckDir, pathOf('alpha')])
    const win = fake.BrowserWindow.all[0]
    expect(openFileSends(win.webContents)).toEqual([]) // queued until the page loads
    win.webContents.emit('did-finish-load')
    expect(openFileSends(win.webContents)).toEqual([{ channel: 'domino:open-file', args: [pathOf('alpha')] }])
  })

  it('launch: a folder-only command line never opens anything', async () => {
    const fake = await bootMain([deckDir])
    const win = fake.BrowserWindow.all[0]
    win.webContents.emit('did-finish-load')
    expect(openFileSends(win.webContents)).toEqual([])
  })

  it('open-file event: a folder named like a file is ignored without opening or creating anything', async () => {
    const fake = await bootMain([])
    fake.app.emit('open-file', { preventDefault: () => {} }, deckDir)
    expect(fake.BrowserWindow.all.length).toBe(1) // no window created for a non-file
    fake.BrowserWindow.all[0].webContents.emit('did-finish-load')
    expect(openFileSends(fake.BrowserWindow.all[0].webContents)).toEqual([])
  })

  it('reload: paths arriving mid-reload wait, and only the newest opens when the load finishes', async () => {
    const fake = await bootMain([pathOf('alpha')])
    const win = fake.BrowserWindow.all[0]
    win.webContents.emit('did-finish-load')
    expect(openFileSends(win.webContents).length).toBe(1) // the launch file

    win.webContents.emit('did-start-loading') // a reload starts: the listener is gone
    secondInstance(fake, 'beta')
    expect(openFileSends(win.webContents).length).toBe(1) // queued, not sent into the void
    secondInstance(fake, 'gamma')
    expect(openFileSends(win.webContents).length).toBe(1) // newest wins, nothing sent yet

    win.webContents.emit('did-finish-load') // the reload finishes
    const sends = openFileSends(win.webContents)
    expect(sends.length).toBe(2)
    expect(sends[1]).toEqual({ channel: 'domino:open-file', args: [pathOf('gamma')] })
  })

  it('crash: after render-process-gone the next open waits for the next load', async () => {
    const fake = await bootMain([pathOf('alpha')])
    const win = fake.BrowserWindow.all[0]
    win.webContents.emit('did-finish-load')
    win.webContents.emit('render-process-gone')
    secondInstance(fake, 'delta')
    expect(openFileSends(win.webContents).length).toBe(1) // still only the launch file
    win.webContents.emit('did-start-loading')
    win.webContents.emit('did-finish-load')
    const sends = openFileSends(win.webContents)
    expect(sends.length).toBe(2)
    expect(sends[1]).toEqual({ channel: 'domino:open-file', args: [pathOf('delta')] })
  })

  it('closed window: the next open re-creates the window and opens on its first load', async () => {
    const fake = await bootMain([])
    fake.BrowserWindow.all[0].close() // macOS keeps the app alive with no window
    secondInstance(fake, 'beta')
    const revived = fake.BrowserWindow.all[1]
    expect(revived).toBeDefined() // a window was created for the request
    expect(openFileSends(revived.webContents)).toEqual([]) // waits for its first load
    revived.webContents.emit('did-finish-load')
    expect(openFileSends(revived.webContents)).toEqual([{ channel: 'domino:open-file', args: [pathOf('beta')] }])
  })
})

describe('packaged CSP header', () => {
  it('a packaged app registers one header hook whose answer carries the desktop policy', async () => {
    const fake = await bootMain([], true)
    expect(fake.webRequestHandlers.length).toBe(1)
    let answer: { responseHeaders?: Record<string, string[]> } | null = null
    fake.webRequestHandlers[0](
      { url: 'file:///app/renderer/index.html', responseHeaders: { 'X-Keep': ['1'] } },
      (result) => {
        answer = result
      }
    )
    expect(answer).not.toBeNull()
    expect(answer!.responseHeaders?.['Content-Security-Policy']).toEqual([DESKTOP_CSP])
    expect(answer!.responseHeaders?.['X-Keep']).toEqual(['1']) // existing headers survive the append
  })

  it('the dev shell registers no hook: vite inline preamble and HMR stay unbroken', async () => {
    const fake = await bootMain([], false)
    expect(fake.webRequestHandlers.length).toBe(0)
  })
})

describe('self-update wiring', () => {
  it('registers the update check, install, cancel and open-releases channels', async () => {
    const fake = await bootMain([])
    expect(fake.ipcMain.handlers.has('update:check')).toBe(true)
    expect(fake.ipcMain.handlers.has('update:version')).toBe(true) // Settings' version row
    expect(fake.ipcMain.handlers.has('update:incomplete')).toBe(true) // the attempt marker's answer
    expect([...fake.ipcMain.ons]).toEqual(
      expect.arrayContaining(['update:install', 'update:cancel', 'update:open-releases'])
    )
  })

  /**
   * The updater's win/mac paths end in app.quit; the flush that protects user
   * data is this before-quit sequence (the linux paths use app.exit and are
   * pinned in updater.test.ts). Quit must be held, the renderer asked to
   * write, and only then may the process go.
   */
  it('before-quit holds the exit, asks the renderer to flush, then quits', async () => {
    const fake = await bootMain([], true)
    const win = fake.BrowserWindow.all[0]
    win.webContents.emit('did-finish-load')
    let prevented = false
    fake.app.emit('before-quit', {
      preventDefault: () => {
        prevented = true
      }
    })
    expect(prevented).toBe(true) // the exit waits for the flush
    expect(
      win.webContents.sent.some((m) => m.channel === 'storage:flush-request')
    ).toBe(true) // the renderer was asked to write its state
    // No ack arrives in the fake, so the timeout path releases the quit —
    // a renderer that hangs can delay the exit, never block it forever.
    await vi.waitFor(
      () => {
        expect(fake.app.quitCalls).toBeGreaterThan(0)
      },
      { timeout: 4_000 }
    )
  })
})
