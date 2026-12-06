import { app, net } from 'electron'
import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { chmod, lstat, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { isNewer, RELEASES_REPO as REPO, RELEASES_URL } from '@core/version'

/**
 * Self-update from GitHub Releases: check on launch, then download the
 * platform's installer, swap it in, and relaunch.
 *
 * Not electron-updater: its macOS path goes through Squirrel.Mac, which only
 * accepts updates for Developer-ID-signed apps, and these builds are unsigned.
 * Every platform here uses the plain release assets CI already publishes,
 * matched by their EXACT published name (never a suffix or extension guess):
 *   macOS   domino-ui-<v>-<arch>-mac.zip   unzip, swap the .app after quitting, reopen
 *   Windows domino-ui-<v>-win-<arch>.exe   silent NSIS install, which relaunches
 *   Linux   domino-ui-<v>.AppImage         replace the running AppImage, relaunch
 *           domino-ui_<v>_amd64.deb        pkexec dpkg -i (system password prompt)
 *
 * The binaries carry no OS signature, so the integrity gate is exactly:
 * pinned repository, a GitHub-recorded sha256 digest, https with every
 * redirect hop re-checked against the host allowlist, and a 0600 temp file
 * that is never reused. Nothing here removes quarantine or bypasses
 * SmartScreen/AV: when the OS blocks the installer, the modal offers the
 * release page and stops.
 */

export { RELEASES_URL }

interface Asset {
  name: string
  browser_download_url: string
  size: number
  /** "sha256:<hex>" — GitHub computes it for release assets. */
  digest?: string | null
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
  /** The user cancelled a download: the partial file is gone, retry starts over. */
  | { phase: 'cancelled' }

/** The slice of electron's `net.fetch` the updater uses. */
type FetchImpl = (url: string, init?: Record<string, unknown>) => Promise<Response>

/** Test seam: install paths spawn real processes and fetch real bytes. */
const deps: { spawn: typeof spawn; fetch: FetchImpl } = {
  spawn,
  fetch: (url, init) => net.fetch(url, init as Parameters<typeof net.fetch>[1])
}

export function setUpdaterDepsForTest(patch: Partial<typeof deps>): void {
  Object.assign(deps, patch)
}

/**
 * The exact asset name CI publishes for one platform (mirrors the
 * build.*.artifactName entries in package.json). `endsWith` matching plus an
 * `.exe` fallback could hand back another architecture's installer, and once
 * the digest matches that file too, nothing else would notice.
 */
export function expectedAssetName(
  version: string,
  platform: string,
  arch: string,
  hasAppImage: boolean
): string | undefined {
  switch (platform) {
    case 'darwin':
      return `domino-ui-${version}-${arch}-mac.zip`
    case 'win32':
      return `domino-ui-${version}-win-${arch}.exe`
    case 'linux':
      return hasAppImage ? `domino-ui-${version}.AppImage` : `domino-ui_${version}_amd64.deb`
    default:
      return undefined
  }
}

/** The release's asset for THIS platform, matched by its exact name, or none. */
export function pickAsset(assets: Asset[], version: string): Asset | undefined {
  const want = expectedAssetName(
    version,
    process.platform,
    process.arch,
    process.env.APPIMAGE !== undefined
  )
  return want ? assets.find((a) => a.name === want) : undefined
}

let pending: { info: UpdateInfo; asset: Asset } | null = null

/**
 * The only hosts a download may come from — re-verified on every redirect
 * hop. GitHub assets really do 302 to `objects.githubusercontent.com`, so
 * the allowlist covers both ends of that hop, and nowhere else.
 */
export function trustedDownloadHost(hostname: string): boolean {
  return hostname === 'github.com' || hostname.endsWith('.githubusercontent.com')
}

/** A redirect chain this long is a loop or a ping-pong, not a CDN hop. */
const MAX_REDIRECT_HOPS = 5

/**
 * Fetch with `redirect: 'manual'` and walk the chain here: letting
 * `net.fetch` follow 302s itself would apply the allowlist to the first URL
 * only, and any host the asset redirects to would inherit the trust. Too
 * many hops or a host off the allowlist is a failure, not a fallback.
 * Error texts carry the host only — never the full URL with its query.
 */
export async function fetchTrusted(url: string, signal?: AbortSignal): Promise<Response> {
  let current = url
  for (let hop = 0; ; hop++) {
    let target: URL
    try {
      target = new URL(current)
    } catch {
      throw new Error('update asset has an invalid download URL')
    }
    if (target.protocol !== 'https:') {
      // Hosts only, never a URL: these strings reach the log and the modal.
      throw new Error(
        target.protocol === 'http:'
          ? `refusing to download an update over an unencrypted link from ${target.hostname}`
          : `refusing to download an update over an unusable ${target.protocol.slice(0, -1)} link`
      )
    }
    if (!trustedDownloadHost(target.hostname)) {
      throw new Error(`refusing to download an update from ${target.hostname}`)
    }
    const res = await deps.fetch(current, { redirect: 'manual', signal })
    if (res.status >= 300 && res.status < 400) {
      if (hop >= MAX_REDIRECT_HOPS) {
        throw new Error('the update download bounced through too many redirects')
      }
      const loc = res.headers.get('location')
      if (!loc) throw new Error(`the update redirected with no destination (status ${res.status})`)
      try {
        current = new URL(loc, current).href
      } catch {
        throw new Error('the update redirected to a malformed URL')
      }
      continue
    }
    return res
  }
}

/** Latest release newer than this build that has an asset for this platform. */
export async function checkForUpdate(): Promise<UpdateInfo | null> {
  // Dev builds report the package version but aren't installed anywhere to replace.
  if (!app.isPackaged && !process.env.DOMINO_UPDATE_CHECK) return null
  const res = await deps.fetch(`https://api.github.com/repos/${REPO}/releases/latest`, {
    headers: { accept: 'application/vnd.github+json', 'user-agent': `domino/${app.getVersion()}` },
    signal: AbortSignal.timeout(15_000)
  })
  if (!res.ok) throw new Error(`GitHub API ${res.status}`)
  const release = (await res.json()) as {
    tag_name: string
    body?: string
    html_url: string
    draft?: boolean
    prerelease?: boolean
    assets: Asset[]
  }
  if (release.draft || release.prerelease) return null
  const version = release.tag_name.replace(/^v/i, '')
  if (!isNewer(version, app.getVersion())) return null
  const asset = pickAsset(release.assets, version)
  if (!asset) return null
  const info: UpdateInfo = {
    current: app.getVersion(),
    version,
    notes: release.body ?? '',
    url: release.html_url,
    assetName: asset.name,
    size: asset.size
  }
  pending = { info, asset }
  return info
}

/** GitHub asset digests are "sha256:<64 hex>"; anything else isn't verifiable. */
const SHA256_DIGEST_RE = /^sha256:([0-9a-f]{64})$/i

/**
 * Make `dest` ready to write: a symlink is refused outright (an update that
 * gets swapped in as the running app must not be talked into overwriting
 * something else through a link), and anything already there — a leftover
 * from a crashed run — is deleted rather than appended to. A partial file
 * is never reused.
 */
async function prepareDest(dest: string): Promise<void> {
  let st: Awaited<ReturnType<typeof lstat>> | undefined
  try {
    st = await lstat(dest)
  } catch {
    return
  }
  if (st.isSymbolicLink()) {
    throw new Error('refusing to write the update onto a symbolic link')
  }
  await rm(dest, { force: true })
}

/**
 * Stream an asset to disk, reporting progress and checking GitHub's digest.
 * `signal` cancels the download; the partial file is removed either way.
 * Exported for the updater's unit tests.
 */
export async function downloadAsset(
  asset: Asset,
  dest: string,
  onProgress: (p: UpdateProgress) => void,
  signal?: AbortSignal
): Promise<void> {
  // The artifact gets executed (Windows exe, pkexec dpkg on Linux) — verify
  // where it comes from and its checksum, or refuse to install at all.
  const digest = asset.digest ? SHA256_DIGEST_RE.exec(asset.digest) : null
  if (!digest) {
    throw new Error(
      'this release provides no sha256 checksum — refusing to install an unverified update'
    )
  }
  const expected = digest[1].toLowerCase()
  await prepareDest(dest)

  // Headers must arrive promptly; the body itself may legitimately take
  // minutes, but a connection that stops producing bytes must not hang the
  // install forever.
  let headTimer: ReturnType<typeof setTimeout> | undefined
  const headDeadline = new Promise<never>((_, reject) => {
    headTimer = setTimeout(() => reject(new Error('timed out waiting for the download to start')), 30_000)
    headTimer.unref?.()
  })
  let res: Response
  try {
    res = await Promise.race([fetchTrusted(asset.browser_download_url, signal), headDeadline])
  } finally {
    if (headTimer) clearTimeout(headTimer)
  }
  if (!res.ok || !res.body) throw new Error(`the download server answered ${res.status}`)
  const total = Number(res.headers.get('content-length')) || asset.size
  // Never write much more than the release says the asset weighs (disk-fill guard).
  const limit = Math.max(asset.size, total) + 1_048_576
  const hash = createHash('sha256')
  // 0600 from the first byte (only the update process may read it), and 'wx'
  // so a file that appeared between the check and the open is a refusal.
  const out = createWriteStream(dest, { flags: 'wx', mode: 0o600 })
  let streamError: Error | null = null
  out.on('error', (err) => {
    streamError = err
  })
  const reader = res.body.getReader()
  let received = 0
  let lastReport = 0
  const readWithIdleTimeout = async (): Promise<ReadableStreamReadResult<Uint8Array>> => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const idle = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('download stalled')), 60_000)
      timer.unref?.()
    })
    try {
      return await Promise.race([reader.read(), idle])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }
  try {
    try {
      for (;;) {
        const { done, value } = await readWithIdleTimeout()
        if (done) break
        hash.update(value)
        received += value.length
        if (received > limit) {
          await reader.cancel().catch(() => {})
          throw new Error('update download exceeded the expected size')
        }
        if (!out.write(value)) await new Promise<void>((r) => out.once('drain', () => r()))
        const now = Date.now()
        if (now - lastReport > 150) {
          lastReport = now
          onProgress({ phase: 'download', received, total })
        }
      }
    } catch (err) {
      await reader.cancel().catch(() => {})
      throw err
    } finally {
      // The file must be fully closed before anything deletes it: a write
      // stream opens lazily, and an rm that races the open leaves the
      // just-created file behind as debris. end() errors lose to the primary
      // error already in flight, and don't matter at all once cancelled.
      await new Promise<void>((r) => out.end(() => r()))
    }
    if (streamError && !signal?.aborted) throw streamError
  } catch (err) {
    // Failed, reset, stalled or cancelled: nothing half-written stays on disk.
    await rm(dest, { force: true })
    throw err
  }
  onProgress({ phase: 'download', received, total })
  if (hash.digest('hex') !== expected) {
    await rm(dest, { force: true })
    throw new Error('downloaded file failed its checksum')
  }
}

/** What one install attempt writes down before the installer takes over. */
export interface UpdateAttempt {
  version: string
  at: string
  /** The asset file name downloaded for this attempt. */
  asset: string
}

const ATTEMPT_FILE = 'update-attempt.json'
const attemptPath = (): string => join(app.getPath('userData'), ATTEMPT_FILE)

/* ---------------------- install-outcome marker (defect a) ---------------------- */

/**
 * A swap can fail quietly: macOS rolls the old bundle back, SmartScreen
 * blocks the silent installer, and the app simply keeps running the old
 * version. So every attempt records itself first, and the next run compares
 * the marker against the version actually in use — a leftover marker means
 * the update did not complete, and the modal says so instead of going quiet.
 */
async function recordAttempt(version: string, asset: string): Promise<void> {
  const marker: UpdateAttempt = { version, at: new Date().toISOString(), asset }
  // Atomic: written beside the target under a private name, then renamed
  // into place, so the next launch sees the whole marker or none of it. A
  // failure here aborts the install — an attempt nothing can later verify
  // must not be allowed to go quietly.
  const file = attemptPath()
  const tmp = `${file}.${randomBytes(6).toString('hex')}.tmp`
  try {
    await writeFile(tmp, JSON.stringify(marker), { mode: 0o600 })
    await rename(tmp, file)
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => undefined)
    throw err
  }
}

/**
 * The answer for the next run: the failed attempt, once. The marker is
 * cleared on reading — a success (the running version matches what was
 * attempted) goes silent, and a failure gets exactly one modal about it.
 */
export async function incompleteUpdate(): Promise<UpdateAttempt | null> {
  const file = attemptPath()
  let raw: string
  try {
    raw = await readFile(file, 'utf-8')
  } catch {
    // No marker: no attempt, or one already reported. An unreadable marker
    // goes the same way — delete what may be there and ignore it.
    await rm(file, { force: true }).catch(() => undefined)
    return null
  }
  await rm(file, { force: true })
  let marker: Partial<UpdateAttempt> | null
  try {
    marker = JSON.parse(raw) as Partial<UpdateAttempt>
  } catch {
    marker = null // a torn marker is a spent marker
  }
  if (!marker || typeof marker.version !== 'string') return null
  if (marker.version === app.getVersion()) return null // the update took
  return {
    version: marker.version,
    at: typeof marker.at === 'string' ? marker.at : '',
    asset: typeof marker.asset === 'string' ? marker.asset : ''
  }
}

/* --------------------- stale-download sweep at startup (defect b) -------------------- */

/**
 * Partial downloads live under our own name prefixes (a random-suffixed
 * `.domino-ui-*.download` next to an AppImage, `domino-update-*` temp
 * dirs elsewhere), so a startup sweep can clear what a crashed run left
 * without touching anything else in those directories.
 */
export async function cleanStaleDownloads(): Promise<void> {
  const spots: Array<[string, RegExp]> = [[tmpdir(), /^domino-update-/]]
  const appImage = process.env.APPIMAGE
  if (appImage) spots.push([dirname(appImage), /^\.domino-ui-.*\.download$/])
  await Promise.all(
    spots.map(async ([dir, pattern]) => {
      let names: string[]
      try {
        names = await readdir(dir)
      } catch {
        return
      }
      await Promise.all(
        names
          .filter((n) => pattern.test(n))
          .map((n) => rm(join(dir, n), { recursive: true, force: true }))
      )
    })
  )
}

function run(cmd: string, args: string[]): Promise<void> {
  return new Promise((ok, fail) => {
    const p = deps.spawn(cmd, args, { stdio: 'ignore' })
    p.on('error', fail)
    p.on('exit', (code) => (code === 0 ? ok() : fail(new Error(`${cmd} exited with ${code}`))))
  })
}

/** Waits for this process to exit, swaps the bundle (rolling back on failure), reopens it. */
const MAC_SWAP_SCRIPT = `
while kill -0 "$DOMINO_PID" 2>/dev/null; do sleep 0.2; done
OLD="$DOMINO_APP.update-old"
rm -rf "$OLD"
if mv "$DOMINO_APP" "$OLD"; then
  if mv "$DOMINO_NEW" "$DOMINO_APP"; then rm -rf "$OLD"; else mv "$OLD" "$DOMINO_APP"; fi
fi
rm -rf "$DOMINO_TMP"
open "$DOMINO_APP"
`

async function installMac(zip: string, dir: string): Promise<void> {
  const bundle = resolve(app.getPath('exe'), '../../..')
  if (!bundle.endsWith('.app')) throw new Error('domino is not running from an .app bundle')
  if (bundle.includes('/AppTranslocation/')) {
    throw new Error('Move domino to the Applications folder first, then update again.')
  }
  const unpacked = join(dir, 'unpacked')
  await run('/usr/bin/ditto', ['-x', '-k', zip, unpacked])
  const newApp = (await readdir(unpacked)).find((n) => n.endsWith('.app'))
  if (!newApp) throw new Error('the update archive has no .app')
  deps.spawn('/bin/sh', ['-c', MAC_SWAP_SCRIPT], {
    detached: true,
    stdio: 'ignore',
    env: {
      ...process.env,
      DOMINO_PID: String(process.pid),
      DOMINO_APP: bundle,
      DOMINO_NEW: join(unpacked, newApp),
      DOMINO_TMP: dir
    }
  }).unref()
  // quit (not exit): before-quit flushes every renderer and the store first.
  app.quit()
}

function installWindows(installer: string): void {
  // electron-builder's NSIS installer: silent, closes the running app, relaunches it.
  deps.spawn(installer, ['--updated', '/S', '--force-run'], {
    detached: true,
    stdio: 'ignore'
  }).unref()
  // quit (not exit): before-quit flushes every renderer and the store first.
  app.quit()
}

/**
 * Work that must finish before the process exits without the normal quit
 * sequence (`app.exit` skips before-quit, where the store is flushed). Main
 * registers the key/value store's flush here.
 */
let beforeExit: () => Promise<void> = async () => undefined

export function setBeforeExit(fn: () => Promise<void>): void {
  beforeExit = fn
}

async function exitNow(): Promise<void> {
  try {
    await beforeExit()
  } catch {
    /* the update goes ahead; a failed flush was already reported */
  }
  app.exit(0)
}

async function installLinux(file: string, assetName: string): Promise<void> {
  const appImage = process.env.APPIMAGE
  if (appImage && assetName.endsWith('.AppImage')) {
    await chmod(file, 0o755)
    await rename(file, appImage) // same directory, so an atomic replace
    app.relaunch({ execPath: appImage, args: process.argv.slice(1) })
    await exitNow()
    return
  }
  await run('pkexec', ['dpkg', '-i', file])
  app.relaunch()
  await exitNow()
}

/** The download in flight, so the modal can cancel it while it is a download. */
let active: { controller: AbortController; downloading: boolean } | null = null

/**
 * Abort the download in flight and delete its partial file; a retry starts
 * from zero bytes. Returns false when nothing can be cancelled: idle, or
 * already handing off to the installer — an install in progress is not
 * cancellable, and the modal says so.
 */
export function cancelUpdate(): boolean {
  if (!active?.downloading) return false
  active.controller.abort()
  return true
}

/**
 * Download the update found by the last check, install it, and relaunch.
 * A cancel resolves (never rejects) with a `{ phase: 'cancelled' }`
 * progress event; anything else the download hits rejects.
 */
export async function installUpdate(onProgress: (p: UpdateProgress) => void): Promise<void> {
  if (!pending) throw new Error('no update to install — check again')
  const { asset } = pending
  // An AppImage is downloaded next to itself so the final rename stays on one filesystem.
  const appImage =
    process.platform === 'linux' && asset.name.endsWith('.AppImage')
      ? process.env.APPIMAGE
      : undefined
  // A fresh temp dir per attempt: a previous attempt's partial file is never
  // reused, and every name here is new. The AppImage's own directory is
  // permanent, so the partial lives there under an always-random suffix —
  // a predictable `.domino-ui-….download` could be pre-created (or symlinked)
  // by anything that can write that folder, and stale ones are swept at startup.
  const dir = appImage ? dirname(appImage) : await mkdtemp(join(tmpdir(), 'domino-update-'))
  const file = join(
    dir,
    appImage ? `.${asset.name}.${randomBytes(6).toString('hex')}.download` : asset.name
  )
  const controller = new AbortController()
  active = { controller, downloading: true }
  try {
    await downloadAsset(asset, file, onProgress, controller.signal)
  } catch (err) {
    if (controller.signal.aborted) {
      onProgress({ phase: 'cancelled' })
      return
    }
    throw err
  } finally {
    if (active) active.downloading = false
  }
  // From here the installer owns the process: cancel is no longer an option,
  // and the modal must say "already started" rather than pretend. The attempt
  // is written down atomically first — if that write fails, the install stops
  // here with the error shown, and a swap that later fails quietly (macOS
  // rollback, SmartScreen) surfaces on the next run instead of vanishing.
  await recordAttempt(pending.info.version, asset.name)
  onProgress({ phase: 'install' })
  if (process.platform === 'darwin') await installMac(file, dir)
  else if (process.platform === 'win32') installWindows(file)
  else await installLinux(file, asset.name)
}
