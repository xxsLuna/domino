import { isNewer, RELEASES_REPO, RELEASES_URL } from '@core/version'
import type { Plugin, PluginListenerHandle } from '@capacitor/core'
import { t } from './i18n'
import type { UpdateAttempt, UpdateInfo, UpdateProgress, UpdateSource } from './platform'

/**
 * The Android self-update adapter (design 0.8.0 D2–D8): the web layer keeps
 * the release lookup, everything past "Install now" runs natively through
 * the DominoInstall plugin — permission gate BEFORE any download, a
 * redirect-fenced native download with a required sha256 digest, the package
 * and signing-continuity gates, then a one-time READ grant to the system
 * installer. The dialog never learns a file path or a content URI: only
 * progress numbers, and bare reason codes mapped to honest wording here.
 *
 * What the plugin contract guarantees (see DominoInstallPlugin.java):
 * - `download` emits `progress {id, received, total}` and resolves
 *   `{status:'done'}` only for a digest-verified, gated file already sitting
 *   in filesDir/updates/ — every refusal deletes the file and rejects with a
 *   reason code; a cancel resolves `{status:'cancelled'}`.
 * - `handoff` writes the attempt marker first, then starts the installer.
 * - `consumeMarker` answers the LAST attempt once (success / failed / none)
 *   and cleans the handoff leftovers with it.
 */
export interface DominoInstallPlugin extends Plugin {
  canInstall(): Promise<{ allowed: boolean }>
  download(call: {
    id: string
    url: string
    asset: string
    sha256: string
  }): Promise<{ status: 'done' | 'cancelled'; bytes?: number }>
  cancel(call: { id: string }): Promise<{ cancelled: boolean }>
  handoff(call: { version: string; asset: string }): Promise<{ ok: boolean }>
  consumeMarker(): Promise<MarkerResult>
  addListener(
    event: 'progress',
    cb: (data: { id: string; received: number; total: number }) => void
  ): Promise<PluginListenerHandle> & PluginListenerHandle
}

/** The one answer the next launch gives about the last install attempt (D8). */
export interface MarkerResult {
  outcome: 'none' | 'success' | 'failed'
  version?: string
  at?: string
  asset?: string
}

interface ReleaseAsset {
  name: string
  browser_download_url: string
  size: number
  digest?: string
}

interface LatestRelease {
  tag_name: string
  body?: string
  html_url: string
  draft?: boolean
  prerelease?: boolean
  assets: ReleaseAsset[]
}

/** What check() remembered for the install press (asset URL lives only here). */
interface Offered {
  version: string
  url: string
  asset: string
  sha256: string
}

function newInstallId(): string {
  return typeof crypto !== 'undefined' && crypto.randomUUID
    ? crypto.randomUUID()
    : `i-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

/**
 * Native reason code → the user's own language. Codes arrive through the
 * plugin rejection's message; nothing here quotes a URL, a path or a digest
 * (D9) — and an unknown code still gets an honest, if generic, sentence.
 */
export function mapFailure(err: unknown): string {
  const code = err instanceof Error ? err.message : String(err)
  if (code === 'SIGNATURE_MISMATCH' || code === 'MISMATCH' || code === 'UNSIGNED') {
    return t('up.failSignature')
  }
  if (
    code === 'DIGEST_MISMATCH' ||
    code === 'PARSE_FAILED' ||
    code === 'PACKAGE_MISMATCH' ||
    code === 'VERSION_NOT_NEWER'
  ) {
    return t('up.failIntegrity')
  }
  if (code === 'NO_INSTALLER' || code === 'NO_FILE' || code === 'PATH_ESCAPE') {
    return t('up.failInstaller')
  }
  if (/^(REDIRECT_|HTTP_|NETWORK|TOO_BIG|IO|BAD_)/.test(code)) return t('up.failNetwork')
  return t('up.failGeneric')
}

/**
 * Build the mobile update source backed by the native install plugin.
 * `currentVersion` is injected so the lookup rules (exact asset name, D4;
 * required digest; newer-only) are unit-testable without a device.
 */
export function createNativeInstallSource(
  plugin: DominoInstallPlugin,
  currentVersion: string
): UpdateSource {
  let offered: Offered | null = null
  let activeId: string | null = null
  let report: ((p: UpdateProgress) => void) | null = null

  // One listener for the source's whole life: events carry the active id.
  void plugin
    .addListener('progress', (e) => {
      if (e.id === activeId && report) {
        report({ phase: 'download', received: e.received, total: e.total })
      }
    })
    .catch(() => {
      /* an old shell without the event: the progress bar just stays quiet */
    })

  return {
    mode: 'mobile',

    async check(): Promise<UpdateInfo | null> {
      const res = await fetch(`https://api.github.com/repos/${RELEASES_REPO}/releases/latest`, {
        headers: { accept: 'application/vnd.github+json' }
      })
      // A failed lookup is an error, not "no update" (B1).
      if (!res.ok) throw new Error(`GitHub API ${res.status}`)
      const rel = (await res.json()) as LatestRelease
      // /latest excludes drafts, but re-check rather than trust it (D4).
      if (rel.draft || rel.prerelease) return null
      const version = rel.tag_name.replace(/^v/i, '')
      // D4: the exact asset for THIS version — never whichever name ends in
      // "-android.apk" (an -arm64 or an older-asset leftover is a mismatch:
      // no offer at all).
      const want = `domino-ui-${version}-android.apk`
      const asset = rel.assets.find((a) => a.name === want)
      if (!asset || !isNewer(version, currentVersion)) {
        offered = null
        return null
      }
      // D4: sha256 required — an asset without a digest cannot be verified,
      // and silently pretending "up to date" would hide a real release.
      const digest = /^sha256:([0-9a-f]{64})$/.exec(asset.digest ?? '')
      if (!digest) throw new Error('DIGEST_MISSING')
      offered = { version, url: asset.browser_download_url, asset: asset.name, sha256: digest[1] }
      return {
        current: currentVersion,
        version,
        notes: rel.body ?? '',
        url: rel.html_url,
        assetName: asset.name,
        size: asset.size
      }
    },

    install(onProgress, onError): void {
      report = onProgress
      if (!offered) {
        onError(t('up.noApk'))
        return
      }
      const info = offered
      const id = newInstallId()
      void (async () => {
        // D4: the install right is settled BEFORE a byte is downloaded.
        let allowed: boolean
        try {
          allowed = (await plugin.canInstall()).allowed
        } catch {
          allowed = false
        }
        if (!allowed) {
          onError(t('up.failPermission'))
          return
        }
        activeId = id
        try {
          const done = await plugin.download({
            id,
            url: info.url,
            asset: info.asset,
            sha256: info.sha256
          })
          if (done.status === 'cancelled') {
            // The partial file is already gone; a retry starts from zero.
            onProgress({ phase: 'cancelled' })
            return
          }
          await plugin.handoff({ version: info.version, asset: info.asset })
          onProgress({ phase: 'handedOff' })
        } catch (err) {
          onError(mapFailure(err))
        } finally {
          activeId = null
        }
      })()
    },

    cancel(): void {
      if (activeId) void plugin.cancel({ id: activeId }).catch(() => {})
    },

    async incomplete(): Promise<UpdateAttempt | null> {
      // D8: success and a broken marker are not news; only the failed answer
      // surfaces (once — the marker is consumed by the call itself).
      const result = await plugin.consumeMarker().catch(() => null)
      if (result?.outcome === 'failed' && result.version && result.at && result.asset) {
        return { version: result.version, at: result.at, asset: result.asset }
      }
      return null
    },

    openReleases(): void {
      // D7: the constant release page, never the asset's redirect (feed) URL.
      window.open(RELEASES_URL, '_blank', 'noopener')
    },

    handoffNote(version): string {
      return t('up.handedOff', { v: version })
    }
  }
}
