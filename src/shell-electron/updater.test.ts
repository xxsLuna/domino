import { afterEach, describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import type { spawn } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * The updater's security gates, unit-tested against the fake electron:
 * exact asset-name matching, per-hop redirect validation, digest-or-refuse,
 * symlink refusal, 0600 files, cancel-with-zero-debris, and a flush on the
 * process before every install path leaves (win/mac via app.quit — pinned in
 * mainFlow.test.ts — linux via app.exit, pinned here).
 */
vi.mock('electron', () => import('./fakeElectron'))

type FakeModule = typeof import('./fakeElectron')
type Updater = typeof import('./updater')

const dirs: string[] = []
const platformRestores: Array<() => void> = []
const envRestores: Array<() => void> = []

async function temp(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'domino-updater-test-'))
  dirs.push(dir)
  return dir
}

/** Fresh updater module + fresh fake app; swap in platform/arch/APPIMAGE freely. */
async function fresh(): Promise<Updater> {
  vi.resetModules()
  const fake = (await import('electron')) as unknown as FakeModule
  fake.resetFakeElectron(await temp())
  return await import('./updater')
}

const fake = async (): Promise<FakeModule> =>
  (await import('electron')) as unknown as FakeModule

function setPlatform(platform: string, arch = 'x64'): void {
  const prev = [
    Object.getOwnPropertyDescriptor(process, 'platform'),
    Object.getOwnPropertyDescriptor(process, 'arch')
  ]
  platformRestores.push(() => {
    if (prev[0]) Object.defineProperty(process, 'platform', prev[0])
    if (prev[1]) Object.defineProperty(process, 'arch', prev[1])
  })
  Object.defineProperty(process, 'platform', { value: platform, configurable: true })
  Object.defineProperty(process, 'arch', { value: arch, configurable: true })
}

function setEnv(name: string, value: string | undefined): void {
  const before = process.env[name]
  envRestores.push(() => {
    if (before === undefined) delete process.env[name]
    else process.env[name] = before
  })
  if (value === undefined) delete process.env[name]
  else process.env[name] = value
}

afterEach(() => {
  platformRestores.splice(0).forEach((restore) => restore())
  envRestores.splice(0).forEach((restore) => restore())
  for (const dir of dirs.splice(0)) void rm(dir, { recursive: true, force: true })
})

/** Patch for deps.spawn shaped by the test, cast at the seam. */
const spawnPatch = (
  impl: (cmd: string, args: readonly string[]) => { on: (ev: string, cb: never) => unknown; unref(): void }
): { spawn: typeof spawn } => ({ spawn: impl as unknown as typeof spawn })

/**
 * A fake spawned child: `on` registers the exit handler, and the optional
 * onFire hands back a (deferred) fire function so tests control timing —
 * delivery is deferred so `run()` can register its listener first.
 */
const fakeChild = (onFire?: (fire: (code: number) => void) => void): {
  on: (ev: string, cb: never) => unknown
  unref: () => void
} => {
  const handlers = new Map<string, (arg: unknown) => void>()
  const child = {
    on(ev: string, cb: (arg: unknown) => void): unknown {
      handlers.set(ev, cb)
      return child
    },
    unref(): void {}
  }
  onFire?.((code) => {
    setTimeout(() => handlers.get('exit')?.(code), 0)
  })
  return child
}

const sha256hex = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex')

interface TestAsset {
  name: string
  browser_download_url: string
  size: number
  digest: string | null
}

const asset = (
  name: string,
  bytes: Uint8Array,
  digest: string | null = `sha256:${sha256hex(bytes)}`
): TestAsset => ({
  name,
  browser_download_url: `https://github.com/xxsLuna/domino/releases/download/v9.9.9/${name}`,
  size: bytes.length,
  digest
})

const jsonResponse = (body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' }
  })

const releaseJson = (assets: unknown[]): Record<string, unknown> => ({
  tag_name: 'v9.9.9',
  body: '## 요약\n- test',
  html_url: 'https://github.com/xxsLuna/domino/releases/tag/v9.9.9',
  draft: false,
  prerelease: false,
  assets
})

/* ------------------------------ asset matching ------------------------------ */

describe('asset selection (exact names only)', () => {
  it('mirrors the artifact names CI publishes, per platform', async () => {
    const u = await fresh()
    expect(u.expectedAssetName('0.7.2', 'darwin', 'arm64', false)).toBe(
      'domino-ui-0.7.2-arm64-mac.zip'
    )
    expect(u.expectedAssetName('0.7.2', 'darwin', 'x64', false)).toBe(
      'domino-ui-0.7.2-x64-mac.zip'
    )
    expect(u.expectedAssetName('0.7.2', 'win32', 'x64', false)).toBe(
      'domino-ui-0.7.2-win-x64.exe'
    )
    expect(u.expectedAssetName('0.7.2', 'linux', 'x64', true)).toBe('domino-ui-0.7.2.AppImage')
    expect(u.expectedAssetName('0.7.2', 'linux', 'x64', false)).toBe('domino-ui_0.7.2_amd64.deb')
    expect(u.expectedAssetName('0.7.2', 'freebsd', 'x64', false)).toBeUndefined()
  })

  it('never falls back to another architecture’s .exe (the old endsWith trap)', async () => {
    const u = await fresh()
    setPlatform('win32', 'x64')
    setEnv('APPIMAGE', undefined)
    const wrongArch = {
      name: 'domino-ui-0.7.2-win-arm64.exe',
      browser_download_url: 'https://github.com/x/y',
      size: 1,
      digest: null
    }
    expect(u.pickAsset([wrongArch], '0.7.2')).toBeUndefined()
    const exact = { ...wrongArch, name: 'domino-ui-0.7.2-win-x64.exe' }
    expect(u.pickAsset([wrongArch, exact], '0.7.2')?.name).toBe('domino-ui-0.7.2-win-x64.exe')
  })

  it('offers only the exact platform asset to the user', async () => {
    setPlatform('darwin', 'arm64')
    setEnv('APPIMAGE', undefined)
    const u = await fresh()
    const f = await fake() // after fresh(): resetFakeElectron wipes scripted state
    f.app.isPackaged = true
    f.net.fetch = async () =>
      jsonResponse(
        releaseJson([
          {
            name: 'domino-ui-9.9.9-win-x64.exe',
            browser_download_url: 'https://github.com/x/e',
            size: 2,
            digest: `sha256:${'0'.repeat(64)}`
          },
          {
            name: 'domino-ui-9.9.9-arm64-mac.zip',
            browser_download_url: 'https://github.com/x/z',
            size: 1,
            digest: `sha256:${'0'.repeat(64)}`
          }
        ])
      )
    const info = await u.checkForUpdate()
    expect(info?.assetName).toBe('domino-ui-9.9.9-arm64-mac.zip')
    expect(info?.version).toBe('9.9.9')
  })
})

/* ------------------------------ redirect hops ------------------------------- */

describe('redirect validation (per hop)', () => {
  const chainFetch =
    (steps: Array<{ status: number; location?: string }>, seen: string[]) =>
    async (url: string): Promise<Response> => {
      seen.push(url)
      const step = steps[seen.length - 1]
      if (!step) return new Response('ok', { status: 200 })
      return new Response(null, {
        status: step.status,
        headers: step.location ? { location: step.location } : {}
      })
    }

  const messageOf = (promise: Promise<unknown>): Promise<string> =>
    promise.then(
      () => '(resolved)',
      (e: Error) => e.message
    )

  it('follows the real GitHub hop to objects.githubusercontent.com', async () => {
    const u = await fresh()
    const seen: string[] = []
    u.setUpdaterDepsForTest({
      fetch: chainFetch([{ status: 302, location: 'https://objects.githubusercontent.com/a?x=1' }], seen)
    })
    const res = await u.fetchTrusted('https://github.com/x/y/releases/download/v1/a.zip')
    expect(res.status).toBe(200)
    expect(seen.length).toBe(2)
    expect(seen[1]).toContain('objects.githubusercontent.com')
  })

  it('refuses a hop to a host off the allowlist — and names only the host', async () => {
    const u = await fresh()
    const seen: string[] = []
    u.setUpdaterDepsForTest({
      fetch: chainFetch([{ status: 302, location: 'https://evil.example/x/y?token=s3cret' }], seen)
    })
    const message = await messageOf(
      u.fetchTrusted('https://github.com/x/y/releases/download/v1/a.zip')
    )
    expect(message).toMatch(/evil\.example/)
    expect(message).not.toContain('s3cret') // no query strings leak into the message
    expect(message).not.toContain('/x/y') // nor the path
  })

  it('refuses a chain longer than a CDN hop', async () => {
    const u = await fresh()
    const seen: string[] = []
    const hops = Array.from({ length: 8 }, () => ({
      status: 302,
      location: 'https://objects.githubusercontent.com/hop'
    }))
    u.setUpdaterDepsForTest({ fetch: chainFetch(hops, seen) })
    await expect(u.fetchTrusted('https://github.com/x/y')).rejects.toThrow(/too many redirects/)
    expect(seen.length).toBeLessThanOrEqual(6)
  })

  it('refuses an http or javascript hop mid-chain', async () => {
    const u = await fresh()
    const seen: string[] = []
    u.setUpdaterDepsForTest({
      fetch: chainFetch([{ status: 302, location: 'http://github.com/plain' }], seen)
    })
    await expect(u.fetchTrusted('https://github.com/x/y')).rejects.toThrow(/unencrypted link from github\.com/)
    const seen2: string[] = []
    u.setUpdaterDepsForTest({
      fetch: chainFetch([{ status: 302, location: 'javascript:alert(1)' }], seen2)
    })
    await expect(u.fetchTrusted('https://github.com/x/y')).rejects.toThrow(/unusable javascript link/)
  })

  it('resolves a relative location against the current hop, and keeps trust', async () => {
    const u = await fresh()
    const seen: string[] = []
    u.setUpdaterDepsForTest({
      fetch: chainFetch([{ status: 302, location: '/moved.zip' }], seen)
    })
    const res = await u.fetchTrusted('https://github.com/x/y/releases/download/v1/a.zip')
    expect(res.status).toBe(200)
    expect(seen[1]).toBe('https://github.com/moved.zip')
  })

  it('refuses a non-https start', async () => {
    const u = await fresh()
    await expect(u.fetchTrusted('http://github.com/x/y')).rejects.toThrow(/unencrypted link from github\.com/)
  })
})

/* --------------------------------- digest ----------------------------------- */

describe('digest-or-refuse', () => {
  for (const digest of [null, '', 'sha512:' + '0'.repeat(128), 'sha256:zz'] as const) {
    it(`refuses an asset with digest ${JSON.stringify(digest)}`, async () => {
      const u = await fresh()
      const dir = await temp()
      const bytes = new TextEncoder().encode('installer')
      let fetched = false
      u.setUpdaterDepsForTest({
        fetch: async () => {
          fetched = true
          return new Response('')
        }
      })
      await expect(
        u.downloadAsset(asset('a.zip', bytes, digest), join(dir, 'a.zip'), () => {})
      ).rejects.toThrow(/no sha256 checksum/)
      expect(fetched).toBe(false) // not even a request leaves
      expect(await readdir(dir)).toEqual([])
    })
  }

  it('rejects a mismatched digest and deletes the file', async () => {
    const u = await fresh()
    const dir = await temp()
    const bytes = new TextEncoder().encode('installer')
    u.setUpdaterDepsForTest({
      fetch: async () => new Response('tampered!')
    })
    await expect(
      u.downloadAsset(asset('a.zip', bytes), join(dir, 'a.zip'), () => {})
    ).rejects.toThrow(/checksum/)
    expect(await readdir(dir)).toEqual([])
  })
})

/* ---------------------------- temp file hygiene ----------------------------- */

describe('temp file hygiene', () => {
  it('refuses to write through a symbolic link', async () => {
    const u = await fresh()
    const dir = await temp()
    const bytes = new TextEncoder().encode('installer')
    u.setUpdaterDepsForTest({ fetch: async () => new Response(bytes) })
    const victim = join(dir, 'victim')
    const dest = join(dir, 'a.zip')
    await writeFile(victim, 'keep')
    await symlink(victim, dest)
    await expect(u.downloadAsset(asset('a.zip', bytes), dest, () => {})).rejects.toThrow(
      /symbolic link/
    )
    expect(await readFile(victim, 'utf-8')).toBe('keep') // the link target survived
  })

  it('writes 0600 and starts over on a stale partial instead of appending', async () => {
    const u = await fresh()
    const dir = await temp()
    const bytes = new TextEncoder().encode('installer')
    u.setUpdaterDepsForTest({ fetch: async () => new Response(bytes) })
    const dest = join(dir, 'a.zip')
    await writeFile(dest, 'half a file from a crashed run')
    await u.downloadAsset(asset('a.zip', bytes), dest, () => {})
    expect(await readFile(dest, 'utf-8')).toBe('installer') // replaced whole, not appended
    expect((await stat(dest)).mode & 0o777).toBe(0o600)
  })

  it('a failed download leaves no file behind', async () => {
    const u = await fresh()
    const dir = await temp()
    const bytes = new TextEncoder().encode('installer')
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(bytes)
        c.error(new Error('connection reset'))
      }
    })
    u.setUpdaterDepsForTest({ fetch: async () => new Response(stream) })
    await expect(
      u.downloadAsset(asset('a.zip', bytes), join(dir, 'a.zip'), () => {})
    ).rejects.toThrow(/connection reset/)
    expect(await readdir(dir)).toEqual([])
  })
})

/* -------------------------- cancel: zero debris ----------------------------- */

describe('download cancel', () => {
  it('deletes the partial file, reports cancelled, and never installs', async () => {
    setPlatform('linux')
    const u = await fresh()
    const f = await fake()
    const dir = await temp()
    const appImage = join(dir, 'domino.AppImage')
    await writeFile(appImage, 'old-build')
    setEnv('APPIMAGE', appImage)
    f.app.isPackaged = true

    const chunk = new TextEncoder().encode('first-piece-of-a-big-file')
    let fetched = 0
    u.setUpdaterDepsForTest({
      fetch: async (url, init) => {
        fetched++
        if (fetched === 1) {
          void url
          return jsonResponse(
            releaseJson([
              {
                name: 'domino-ui-9.9.9.AppImage',
                browser_download_url:
                  'https://github.com/x/y/releases/download/v9.9.9/a.AppImage',
                size: 10_000,
                digest: `sha256:${'0'.repeat(64)}`
              }
            ])
          )
        }
        // One chunk arrives; the body hangs until the abort kills the read.
        const signal = init?.['signal'] as AbortSignal | undefined
        const stream = new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(chunk)
            signal?.addEventListener('abort', () => c.error(new Error('aborted')))
          }
        })
        return new Response(stream, {
          status: 200,
          headers: { 'content-length': '10000' }
        })
      }
    })

    expect(await u.checkForUpdate()).not.toBeNull()
    const phases: string[] = []
    await u.installUpdate((p) => {
      phases.push(p.phase)
      if (p.phase === 'download') u.cancelUpdate()
    })
    expect(phases).toContain('cancelled')
    expect(phases).not.toContain('install')
    // Zero debris: the .download partial is gone; only the old AppImage remains.
    expect((await readdir(dir)).sort()).toEqual(['domino.AppImage'])
    expect(await readFile(appImage, 'utf-8')).toBe('old-build')
    expect(f.app.exitCalls).toEqual([])
    expect(f.app.quitCalls).toBe(0)
  })

  it('cannot be cancelled while idle', async () => {
    const u = await fresh()
    expect(u.cancelUpdate()).toBe(false) // nothing in flight at all
  })
})

/* --------------------- install paths flush before exit ---------------------- */

describe('install paths flush before the process goes', () => {
  const installFixture = async (): Promise<{ u: Updater; dir: string }> => {
    const u = await fresh()
    const f = await fake()
    const dir = await temp()
    const bytes = new TextEncoder().encode('new-installer-bytes')
    f.app.isPackaged = true
    f.net.fetch = async (url: string) =>
      url.startsWith('https://api.github.com/')
        ? jsonResponse(
            releaseJson([
              {
                name:
                  process.platform === 'win32'
                    ? 'domino-ui-9.9.9-win-x64.exe'
                    : process.platform === 'darwin'
                      ? 'domino-ui-9.9.9-x64-mac.zip'
                      : process.env.APPIMAGE !== undefined
                        ? 'domino-ui-9.9.9.AppImage'
                        : 'domino-ui_9.9.9_amd64.deb',
                browser_download_url: 'https://github.com/x/y/releases/download/v9.9.9/a',
                size: bytes.length,
                digest: `sha256:${sha256hex(bytes)}`
              }
            ])
          )
        : new Response(bytes, { status: 200 })
    return { u, dir }
  }

  it('linux/AppImage: atomic replace, relaunch, and the flush runs before app.exit', async () => {
    setPlatform('linux')
    const { u, dir } = await installFixture()
    const appImage = join(dir, 'domino.AppImage')
    await writeFile(appImage, 'old')
    setEnv('APPIMAGE', appImage)
    const f = await fake()
    const order: string[] = []
    u.setBeforeExit(async () => {
      order.push('flush')
    })
    expect(await u.checkForUpdate()).not.toBeNull()
    await u.installUpdate(() => {})
    order.push('after')
    expect(order).toEqual(['flush', 'after']) // the store went first…
    expect(f.app.exitCalls).toEqual([0]) // …before the forced exit
    expect(f.app.relaunchCalls.length).toBe(1)
    expect(await readFile(appImage, 'utf-8')).toBe('new-installer-bytes')
    // 0755: still executable (the update must survive as an AppImage).
    expect(((await stat(appImage)).mode >> 6) & 0o7).toBe(0o7)
  })

  it('linux/deb: pkexec dpkg, relaunch, and the flush runs before app.exit', async () => {
    setPlatform('linux')
    setEnv('APPIMAGE', undefined)
    const { u, dir } = await installFixture()
    const f = await fake()
    const order: string[] = []
    u.setBeforeExit(async () => {
      order.push('flush')
    })
    u.setUpdaterDepsForTest(
      spawnPatch((cmd) => {
        order.push(`spawn:${cmd}`)
        return fakeChild((fire) => fire(0))
      })
    )
    void dir
    expect(await u.checkForUpdate()).not.toBeNull()
    await u.installUpdate(() => {})
    expect(order).toEqual(['spawn:pkexec', 'flush']) // dpkg answered first…
    expect(f.app.exitCalls).toEqual([0]) // …and the flush still ran before exit
    expect(f.app.relaunchCalls.length).toBe(1)
  })

  it('windows: silent NSIS spawn, then app.quit (before-quit flushes — see mainFlow)', async () => {
    setPlatform('win32')
    setEnv('APPIMAGE', undefined)
    const { u } = await installFixture()
    const spawned: Array<[string, readonly string[]]> = []
    u.setUpdaterDepsForTest(
      spawnPatch((cmd, args) => {
        spawned.push([cmd, args])
        return fakeChild()
      })
    )
    const f = await fake()
    expect(await u.checkForUpdate()).not.toBeNull()
    await u.installUpdate(() => {})
    expect(spawned.length).toBe(1)
    expect(spawned[0][1]).toEqual(['--updated', '/S', '--force-run'])
    expect(spawned[0][0]).toContain('domino-update-') // ran from the fresh temp copy
    expect(spawned[0][0]).toContain('domino-ui-9.9.9-win-x64.exe')
    expect(f.app.quitCalls).toBe(1) // quit → before-quit handler flushes renderers + store
    expect(f.app.exitCalls).toEqual([])
  })

  it('macOS: unpack, detached swap script, then app.quit (before-quit flushes)', async () => {
    setPlatform('darwin', 'x64')
    setEnv('APPIMAGE', undefined)
    const { u, dir } = await installFixture()
    const f = await fake()
    f.app.exePath = join(dir, 'Domino UI.app', 'Contents', 'MacOS', 'domino')
    const spawned: string[] = []
    u.setUpdaterDepsForTest(
      spawnPatch((cmd, args) => {
        spawned.push(cmd)
        if (cmd.endsWith('ditto')) {
          const out = String(args[3])
          return fakeChild((fire) => {
            void mkdir(out, { recursive: true })
              .then(() => mkdir(join(out, 'Domino UI.app')))
              .then(() => fire(0))
          })
        }
        return fakeChild()
      })
    )
    expect(await u.checkForUpdate()).not.toBeNull()
    await u.installUpdate(() => {})
    expect(f.app.quitCalls).toBe(1) // quit, not exit: the flush runs first
    expect(f.app.exitCalls).toEqual([])
    expect(spawned).toContain('/usr/bin/ditto')
  })
})

/* ------------------- install-outcome marker (defect a) ---------------------- */

describe('install-attempt marker', () => {
  const attemptFile = async (): Promise<string | null> => {
    const f = await fake()
    try {
      return await readFile(join(f.app.userDataDir, 'update-attempt.json'), 'utf-8')
    } catch {
      return null
    }
  }

  it('records version, time and asset before the installer takes over', async () => {
    setPlatform('linux')
    setEnv('APPIMAGE', undefined)
    const u = await fresh()
    const f = await fake()
    const bytes = new TextEncoder().encode('deb-bytes')
    f.app.isPackaged = true
    f.net.fetch = async (url: string) =>
      url.startsWith('https://api.github.com/')
        ? jsonResponse(
            releaseJson([
              {
                name: 'domino-ui_9.9.9_amd64.deb',
                browser_download_url: 'https://github.com/x/y/releases/download/v9.9.9/a.deb',
                size: bytes.length,
                digest: `sha256:${sha256hex(bytes)}`
              }
            ])
          )
        : new Response(bytes, { status: 200 })
    u.setUpdaterDepsForTest(spawnPatch(() => fakeChild((fire) => fire(0))))
    expect(await u.checkForUpdate()).not.toBeNull()
    await u.installUpdate(() => {})
    const marker = JSON.parse((await attemptFile()) ?? 'null') as Record<string, string>
    // Exactly the spec'd shape, and an atomic write leaves no debris: the
    // marker is the only file in the app-data directory.
    expect(Object.keys(marker).sort()).toEqual(['asset', 'at', 'version'])
    expect(marker.version).toBe('9.9.9')
    expect(marker.asset).toBe('domino-ui_9.9.9_amd64.deb')
    expect(Date.parse(marker.at)).not.toBeNaN()
    expect(await readdir(f.app.userDataDir)).toEqual(['update-attempt.json'])
  })

  it('an attempt that cannot be recorded aborts the install', async () => {
    setPlatform('linux')
    setEnv('APPIMAGE', undefined)
    const u = await fresh()
    const f = await fake()
    f.app.isPackaged = true
    const bytes = new TextEncoder().encode('deb-bytes')
    f.net.fetch = async (url: string) =>
      url.startsWith('https://api.github.com/')
        ? jsonResponse(
            releaseJson([asset('domino-ui_9.9.9_amd64.deb', bytes)])
          )
        : new Response(bytes, { status: 200 })
    u.setUpdaterDepsForTest(spawnPatch(() => fakeChild((fire) => fire(0))))
    expect(await u.checkForUpdate()).not.toBeNull()
    // A userData directory that is not a directory: the marker cannot land,
    // so nothing may spawn an installer and the modal must get the error.
    await rm(f.app.userDataDir, { recursive: true, force: true })
    await writeFile(f.app.userDataDir, 'not a directory')
    const phases: unknown[] = []
    await expect(u.installUpdate((p) => phases.push(p))).rejects.toThrow()
    expect(phases).not.toContainEqual({ phase: 'install' })
  })

  it('a cancelled or failed download records nothing (no attempt was made)', async () => {
    const u = await fresh()
    const f = await fake()
    f.app.isPackaged = true
    f.net.fetch = async () => {
      throw new Error('GitHub API 403')
    }
    await expect(u.checkForUpdate()).rejects.toThrow(/403/)
    await expect(u.installUpdate(() => {})).rejects.toThrow(/no update to install/)
    expect(await attemptFile()).toBeNull()
  })

  it('a completed update answers nothing and spends the marker', async () => {
    const u = await fresh()
    const f = await fake()
    // The fake runs as 0.0.0-test; a marker for THAT version means success.
    await writeFile(join(f.app.userDataDir, 'update-attempt.json'), JSON.stringify({
      version: '0.0.0-test',
      at: new Date().toISOString(),
      asset: 'domino-ui-0.0.0-test-x64-mac.zip'
    }))
    expect(await u.incompleteUpdate()).toBeNull()
    expect(await attemptFile()).toBeNull() // read once, spent
  })

  it('a rolled-back update reports itself exactly once (macOS rollback, SmartScreen)', async () => {
    const u = await fresh()
    const f = await fake()
    await writeFile(join(f.app.userDataDir, 'update-attempt.json'), JSON.stringify({
      version: '9.9.9',
      at: '2026-12-06T10:00:00.000Z',
      asset: 'domino-ui-9.9.9-x64-mac.zip'
    }))
    const first = await u.incompleteUpdate()
    expect(first).toMatchObject({ version: '9.9.9', asset: 'domino-ui-9.9.9-x64-mac.zip' })
    expect(Date.parse(first!.at)).not.toBeNaN()
    expect(await u.incompleteUpdate()).toBeNull() // and never nags twice
  })

  it('a torn marker is spent, not thrown', async () => {
    const u = await fresh()
    const f = await fake()
    await writeFile(join(f.app.userDataDir, 'update-attempt.json'), '{"version"')
    expect(await u.incompleteUpdate()).toBeNull()
    expect(await attemptFile()).toBeNull()
  })
})

/* ------------------- stale downloads at startup (defect b) ------------------- */

describe('stale-download sweep', () => {
  it('clears crashed-run partials next to the AppImage and in the temp dir', async () => {
    const u = await fresh()
    const dir = await temp()
    const appImage = join(dir, 'domino.AppImage')
    await writeFile(appImage, 'app')
    setEnv('APPIMAGE', appImage)
    // Partials a crashed run left (random AND the old predictable name),
    // plus files that are none of the updater's business.
    const stale = [
      '.domino-ui-9.9.9.AppImage.deadbeef.download',
      '.domino-ui-9.9.8.AppImage.download',
      'innocent.txt'
    ]
    for (const name of stale) await writeFile(join(dir, name), 'x')
    const staleTmp = await mkdtemp(join(tmpdir(), 'domino-update-stale-'))
    await u.cleanStaleDownloads()
    expect(await readdir(dir)).toEqual(['domino.AppImage', 'innocent.txt'].sort())
    let stillThere = true
    try {
      await stat(staleTmp)
    } catch {
      stillThere = false
    }
    expect(stillThere).toBe(false)
  })

  it('every attempt gets a fresh unpredictable partial name (AppImage)', async () => {
    setPlatform('linux')
    const u = await fresh()
    const f = await fake()
    const dir = await temp()
    const appImage = join(dir, 'domino.AppImage')
    await writeFile(appImage, 'old')
    setEnv('APPIMAGE', appImage)
    f.app.isPackaged = true
    const bytes = new TextEncoder().encode('payload')
    f.net.fetch = async (url: string) =>
      url.startsWith('https://api.github.com/')
        ? jsonResponse(
            releaseJson([
              {
                name: 'domino-ui-9.9.9.AppImage',
                browser_download_url: 'https://github.com/x/y/releases/download/v9.9.9/a',
                size: bytes.length,
                digest: `sha256:${sha256hex(bytes)}`
              }
            ])
          )
        : new Response(bytes, { status: 200 })
    expect(await u.checkForUpdate()).not.toBeNull()
    // Snapshot the directory synchronously mid-download: the partial is
    // there, under a random name — never the predictable `.domino-ui-….download`.
    const partials: string[] = []
    await u.installUpdate(() => {
      for (const name of readdirSync(dir)) if (name.endsWith('.download')) partials.push(name)
    })
    expect(partials.length).toBeGreaterThan(0)
    expect(partials.some((n) => n === '.domino-ui-9.9.9.AppImage.download')).toBe(false)
    expect(partials.every((n) => /^\.domino-ui-9\.9\.9\.AppImage\.[0-9a-f]{12}\.download$/.test(n))).toBe(
      true
    )
    // Install renamed the partial onto the AppImage itself (one filesystem).
    expect(await readFile(appImage, 'utf-8')).toBe('payload')
    expect((await readdir(dir)).filter((n) => n.endsWith('.download'))).toEqual([])
  })
})

/* --------------------------- voice tests (072) ------------------------------ */

describe('spec voice tests', () => {
  it('voice 3: the feed is pinned — only the asset browser_download_url is fetched', async () => {
    setPlatform('linux')
    setEnv('APPIMAGE', undefined)
    const u = await fresh()
    const f = await fake()
    f.app.isPackaged = true
    const bytes = new TextEncoder().encode('deb-bytes')
    const seen: string[] = []
    f.net.fetch = async (url: string) => {
      seen.push(url)
      if (url.startsWith('https://api.github.com/')) {
        return jsonResponse({
          ...releaseJson([
            {
              name: 'domino-ui_9.9.9_amd64.deb',
              browser_download_url: 'https://github.com/xxsLuna/domino/releases/download/v9.9.9/a.deb',
              size: bytes.length,
              digest: `sha256:${sha256hex(bytes)}`
            }
          ]),
          // A poisoned feed: the body and even html_url talk about evil hosts.
          body: '![x](https://evil.example/beacon.png) [click](https://evil.example/)',
          html_url: 'https://evil.example/xxsLuna/domino/releases/tag/v9.9.9'
        })
      }
      return new Response(bytes, { status: 200 })
    }
    u.setUpdaterDepsForTest(spawnPatch(() => fakeChild((fire) => fire(0))))
    expect(await u.checkForUpdate()).not.toBeNull()
    await u.installUpdate(() => {})
    expect(seen[0]).toContain('api.github.com') // check
    expect(seen[1]).toBe(
      'https://github.com/xxsLuna/domino/releases/download/v9.9.9/a.deb' // asset verbatim
    )
    expect(seen.some((u2) => u2.includes('evil.example'))).toBe(false) // never followed
  })

  it('voice 7: failure logs carry hosts only — never a scheme, path or query', async () => {
    const u = await fresh()
    const messages: string[] = []
    const grab = async (p: Promise<unknown>): Promise<void> => {
      try {
        await p
      } catch (err) {
        messages.push((err as Error).message)
      }
    }
    u.setUpdaterDepsForTest({ fetch: async () => new Response('', { status: 500 }) })
    await grab(u.fetchTrusted('http://github.com/x/y'))
    u.setUpdaterDepsForTest({
      fetch: async () => new Response(null, { status: 302, headers: { location: 'javascript:alert(1)?token=xyz' } })
    })
    await grab(u.fetchTrusted('https://github.com/x/y'))
    u.setUpdaterDepsForTest({
      fetch: async () =>
        new Response(null, { status: 302, headers: { location: 'https://evil.example/p?token=xyz' } })
    })
    await grab(u.fetchTrusted('https://github.com/x/y'))
    const dir = await temp()
    const bytes = new TextEncoder().encode('installer')
    await grab(u.downloadAsset(asset('a.zip', bytes), join(dir, 'z.zip'), () => {})) // server 500
    expect(messages.length).toBe(4)
    for (const message of messages) {
      expect(message.toLowerCase()).not.toContain('http') // hosts only, no schemes
      expect(message).not.toContain('token') // no queries
      expect(message).not.toContain('/p') // no paths
    }
    expect(messages[2]).toContain('evil.example') // the host IS named
  })

  it('voice 8: no OS-bypass flags anywhere (no xattr/quarantine/spctl)', async () => {
    const source = await readFile(new URL('./updater.ts', import.meta.url), 'utf-8')
    expect(source).not.toMatch(/xattr\s*\(|['"]com\.apple\.quarantine['"]|spctl|zone\.Identifier|MARK_OF_THE_WEB/)
  })

  it('voice 8: nothing installs without a check — there is no bypass entry point', async () => {
    const u = await fresh()
    const dir = await temp()
    // Nothing was written anywhere: the refusal lands before the temp dir
    // could even gain a file.
    await expect(u.installUpdate(() => {})).rejects.toThrow(/no update to install/)
    expect(await readdir(dir)).toEqual([])
  })
})

/* ------------------------------ trust list ---------------------------------- */

describe('trustedDownloadHost', () => {
  it('allows github.com and githubusercontent subdomains only', async () => {
    const u = await fresh()
    expect(u.trustedDownloadHost('github.com')).toBe(true)
    expect(u.trustedDownloadHost('objects.githubusercontent.com')).toBe(true)
    expect(u.trustedDownloadHost('c1.githubusercontent.com')).toBe(true)
    expect(u.trustedDownloadHost('evil.example')).toBe(false)
    expect(u.trustedDownloadHost('github.com.evil.example')).toBe(false)
    expect(u.trustedDownloadHost('notgithub.com')).toBe(false)
  })
})
