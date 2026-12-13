import { afterEach, describe, expect, it, vi } from 'vitest'
import { MESSAGES } from './i18nMessages'
import { createNativeInstallSource, mapFailure, type DominoInstallPlugin } from './nativeInstall'
import type { UpdateProgress } from './platform'

/**
 * The Android self-update adapter's contract, pinned without a device (the
 * native half runs instrumented; the desktop updater is untouched). Negative
 * tests 7 (asset name), 8 (cancel), 11/12 (marker answers) and 13 (the
 * permission gate BEFORE any download), plus the progress/event mapping.
 */

const CURRENT = '0.7.2'
const DIGEST = `sha256:${'ab'.repeat(32)}`

interface Impl {
  allowed?: boolean
  download?: () => Promise<{ status: 'done' | 'cancelled' }>
  marker?: unknown
}

interface Fake {
  plugin: DominoInstallPlugin
  calls: string[]
  downloadId(): string
  emit(e: { id: string; received: number; total: number }): void
}

function fakePlugin(impl: Impl = {}): Fake {
  const calls: string[] = []
  let downloadId = ''
  let progressCb: ((e: { id: string; received: number; total: number }) => void) | null = null
  const plugin = {
    async canInstall(): Promise<{ allowed: boolean }> {
      calls.push('canInstall')
      return { allowed: impl.allowed ?? true }
    },
    async download(args: { id: string }): Promise<{ status: 'done' | 'cancelled' }> {
      calls.push('download')
      downloadId = args.id
      return impl.download ? impl.download() : Promise.resolve({ status: 'done' })
    },
    async cancel(args: { id: string }): Promise<{ cancelled: boolean }> {
      calls.push(`cancel:${args.id}`)
      return { cancelled: true }
    },
    async handoff(): Promise<{ ok: boolean }> {
      calls.push('handoff')
      return { ok: true }
    },
    async consumeMarker(): Promise<unknown> {
      calls.push('consumeMarker')
      return impl.marker ?? { outcome: 'none' }
    },
    async addListener(
      _event: 'progress',
      cb: (e: { id: string; received: number; total: number }) => void
    ): Promise<{ remove(): Promise<unknown> }> {
      progressCb = cb
      return { remove: async () => {} }
    }
  } as unknown as DominoInstallPlugin
  return {
    plugin,
    calls,
    downloadId: () => downloadId,
    // The listener registers synchronously inside the async adapter setup.
    emit: (e) => progressCb?.(e)
  }
}

function release(assetOverrides: Record<string, unknown> | null = {}): unknown {
  const asset = {
    name: 'domino-ui-0.8.0-android.apk',
    browser_download_url: 'https://github.com/xxsLuna/domino/releases/download/v0.8.0/x.apk',
    size: 1234,
    digest: DIGEST,
    ...(assetOverrides ?? {})
  }
  return {
    tag_name: 'v0.8.0',
    body: 'notes',
    html_url: 'https://github.com/xxsLuna/domino/releases/tag/v0.8.0',
    assets: asset === null ? [] : [asset]
  }
}

function stubFetch(payload: unknown, ok = true): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({
      ok,
      status: ok ? 200 : 403,
      json: async () => payload
    }))
  )
}

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('release lookup (D4)', () => {
  it('offers the exactly-named asset with its digest', async () => {
    stubFetch(release())
    const { plugin } = fakePlugin()
    const info = await createNativeInstallSource(plugin, CURRENT).check()
    expect(info).toMatchObject({
      current: CURRENT,
      version: '0.8.0',
      assetName: 'domino-ui-0.8.0-android.apk',
      size: 1234
    })
  })

  it('a differently named apk is no offer at all (negative test 7)', async () => {
    stubFetch(release({ name: 'domino-ui-0.8.0-arm64-android.apk' }))
    const fake = fakePlugin()
    const source = createNativeInstallSource(fake.plugin, CURRENT)
    expect(await source.check()).toBeNull()
    // Without an offer, install cannot start and says so once.
    const onError = vi.fn()
    source.install(() => {}, onError)
    await flush()
    expect(onError).toHaveBeenCalledWith(MESSAGES.en['up.noApk'])
    expect(fake.calls).toEqual([])
  })

  it('a missing digest stops the offer (D4: sha256 required)', async () => {
    stubFetch(release({ digest: undefined }))
    const { plugin } = fakePlugin()
    await expect(createNativeInstallSource(plugin, CURRENT).check()).rejects.toThrow(
      'DIGEST_MISSING'
    )
  })

  it('a draft or prerelease latest is not news', async () => {
    stubFetch({ ...(release() as object), draft: true })
    const { plugin } = fakePlugin()
    expect(await createNativeInstallSource(plugin, CURRENT).check()).toBeNull()
    stubFetch({ ...(release() as object), prerelease: true })
    expect(await createNativeInstallSource(plugin, CURRENT).check()).toBeNull()
  })

  it('an older or equal release is no offer, and a failed API is an error', async () => {
    stubFetch({ ...(release() as object), tag_name: 'v0.7.2' })
    const { plugin } = fakePlugin()
    expect(await createNativeInstallSource(plugin, CURRENT).check()).toBeNull()
    stubFetch({}, false)
    await expect(createNativeInstallSource(plugin, CURRENT).check()).rejects.toThrow(
      'GitHub API 403'
    )
  })
})

describe('the install run', () => {
  it('refuses before downloading when the install right is missing (negative test 13)', async () => {
    stubFetch(release())
    const fake = fakePlugin({ allowed: false })
    const source = createNativeInstallSource(fake.plugin, CURRENT)
    await source.check()
    const onProgress = vi.fn()
    const onError = vi.fn()
    source.install(onProgress, onError)
    await flush()
    expect(fake.calls).toEqual(['canInstall']) // download was never reached
    expect(onError).toHaveBeenCalledWith(MESSAGES.en['up.failPermission'])
    expect(onProgress).not.toHaveBeenCalled()
  })

  it('downloads, forwards progress, hands off, reports the handoff', async () => {
    stubFetch(release())
    const fake = fakePlugin({
      download: () => {
        fake.emit({ id: fake.downloadId(), received: 617, total: 1234 })
        return Promise.resolve({ status: 'done' })
      }
    })
    const source = createNativeInstallSource(fake.plugin, CURRENT)
    await source.check()
    const events: UpdateProgress[] = []
    const onError = vi.fn()
    source.install((p) => events.push(p), onError)
    await flush()
    expect(fake.calls).toEqual(['canInstall', 'download', 'handoff'])
    expect(events).toEqual([
      { phase: 'download', received: 617, total: 1234 },
      { phase: 'handedOff' }
    ])
    expect(onError).not.toHaveBeenCalled()
  })

  it('ignores progress events for other ids', async () => {
    stubFetch(release())
    const fake = fakePlugin({ download: () => Promise.resolve({ status: 'done' }) })
    const source = createNativeInstallSource(fake.plugin, CURRENT)
    await source.check()
    const events: UpdateProgress[] = []
    source.install(
      (p) => events.push(p),
      () => {}
    )
    await flush()
    fake.emit({ id: 'not-mine', received: 1, total: 2 })
    expect(events.filter((e) => e.phase === 'download')).toHaveLength(0)
  })

  it('a cancelled download skips the handoff (negative test 8, JS half)', async () => {
    stubFetch(release())
    const fake = fakePlugin({ download: () => Promise.resolve({ status: 'cancelled' }) })
    const source = createNativeInstallSource(fake.plugin, CURRENT)
    await source.check()
    const events: UpdateProgress[] = []
    source.install(
      (p) => events.push(p),
      () => {}
    )
    await flush()
    expect(fake.calls).toEqual(['canInstall', 'download'])
    expect(events).toEqual([{ phase: 'cancelled' }])
  })

  it('cancel() stops the active download', async () => {
    let settle: (v: { status: 'cancelled' }) => void = () => {}
    stubFetch(release())
    const fake = fakePlugin({
      download: () => new Promise<{ status: 'cancelled' }>((resolve) => (settle = resolve))
    })
    const source = createNativeInstallSource(fake.plugin, CURRENT)
    await source.check()
    source.install(
      () => {},
      () => {}
    )
    await flush()
    source.cancel?.()
    await flush()
    expect(fake.calls).toEqual(['canInstall', 'download', `cancel:${fake.downloadId()}`])
    settle({ status: 'cancelled' })
  })

  it('native reason codes come back as honest local sentences', async () => {
    stubFetch(release())
    const fake = fakePlugin({ download: () => Promise.reject(new Error('SIGNATURE_MISMATCH')) })
    const source = createNativeInstallSource(fake.plugin, CURRENT)
    await source.check()
    const onError = vi.fn()
    source.install(() => {}, onError)
    await flush()
    expect(onError).toHaveBeenCalledWith(MESSAGES.en['up.failSignature'])
    expect(fake.calls).toEqual(['canInstall', 'download']) // no handoff after a failed gate
  })
})

describe('the marker answer (D8)', () => {
  it('a failed attempt is answered with the attempt it names (negative test 12)', async () => {
    const fake = fakePlugin({
      marker: {
        outcome: 'failed',
        version: '0.8.0',
        at: '2026-12-07T09:00:00Z',
        asset: 'domino-ui-0.8.0-android.apk'
      }
    })
    const source = createNativeInstallSource(fake.plugin, CURRENT)
    expect(await source.incomplete!()).toEqual({
      version: '0.8.0',
      at: '2026-12-07T09:00:00Z',
      asset: 'domino-ui-0.8.0-android.apk'
    })
    expect(fake.calls).toEqual(['consumeMarker'])
  })

  it('success and a missing/broken marker are not news (negative test 11, JS half)', async () => {
    const success = fakePlugin({ marker: { outcome: 'success' } })
    expect(await createNativeInstallSource(success.plugin, CURRENT).incomplete!()).toBeNull()
    const none = fakePlugin({ marker: { outcome: 'none' } })
    expect(await createNativeInstallSource(none.plugin, CURRENT).incomplete!()).toBeNull()
    const partial = fakePlugin({ marker: { outcome: 'failed' } }) // fields missing → unusable
    expect(await createNativeInstallSource(partial.plugin, CURRENT).incomplete!()).toBeNull()
    const thrown = fakePlugin({})
    vi.spyOn(thrown.plugin, 'consumeMarker').mockRejectedValueOnce(new Error('boom'))
    expect(await createNativeInstallSource(thrown.plugin, CURRENT).incomplete!()).toBeNull()
  })
})

describe('failure wording maps (D9: codes in, sentences out)', () => {
  it('covers every documented reason code', () => {
    expect(mapFailure(new Error('UNSIGNED'))).toBe(MESSAGES.en['up.failSignature'])
    expect(mapFailure(new Error('SIGNATURE_MISMATCH'))).toBe(MESSAGES.en['up.failSignature'])
    // Measured on device (SignatureMismatchTest): the native signer gate
    // rejects with the raw enum name 'MISMATCH' (SignerCompare.Verdict.name()),
    // so that code is a signer refusal and gets the signature sentence —
    // pinned here so a rename on either side shows up as a failing test.
    expect(mapFailure(new Error('MISMATCH'))).toBe(MESSAGES.en['up.failSignature'])
    expect(mapFailure(new Error('DIGEST_MISMATCH'))).toBe(MESSAGES.en['up.failIntegrity'])
    expect(mapFailure(new Error('PARSE_FAILED'))).toBe(MESSAGES.en['up.failIntegrity'])
    expect(mapFailure(new Error('PACKAGE_MISMATCH'))).toBe(MESSAGES.en['up.failIntegrity'])
    expect(mapFailure(new Error('VERSION_NOT_NEWER'))).toBe(MESSAGES.en['up.failIntegrity'])
    expect(mapFailure(new Error('NO_INSTALLER'))).toBe(MESSAGES.en['up.failInstaller'])
    expect(mapFailure(new Error('REDIRECT_HOST'))).toBe(MESSAGES.en['up.failNetwork'])
    expect(mapFailure(new Error('REDIRECT_HOPS'))).toBe(MESSAGES.en['up.failNetwork'])
    expect(mapFailure(new Error('REDIRECT_SCHEME'))).toBe(MESSAGES.en['up.failNetwork'])
    expect(mapFailure(new Error('HTTP_404'))).toBe(MESSAGES.en['up.failNetwork'])
    expect(mapFailure(new Error('NETWORK'))).toBe(MESSAGES.en['up.failNetwork'])
    expect(mapFailure(new Error('TOO_BIG'))).toBe(MESSAGES.en['up.failNetwork'])
    expect(mapFailure(new Error('???unknown'))).toBe(MESSAGES.en['up.failGeneric'])
  })

  it('a bare MISMATCH from the signer gate reads as the signature refusal (0.8.2)', () => {
    // The wire code is the enum name 'MISMATCH', not 'SIGNATURE_MISMATCH';
    // the user must see the signer sentence, never the generic one. The
    // mapped key's Korean text is the 서명 sentence, English the signed-
    // differently one; both spellings of the code reach it.
    expect(mapFailure(new Error('MISMATCH'))).toBe(MESSAGES.en['up.failSignature'])
    expect(mapFailure(new Error('MISMATCH'))).not.toBe(MESSAGES.en['up.failGeneric'])
    expect(MESSAGES.ko['up.failSignature']).toContain('서명')
  })

  it.each(['UNSIGNED', 'SIGNATURE_MISMATCH'] as const)(
    'the %s signer mapping is unchanged',
    (code) => {
      expect(mapFailure(new Error(code))).toBe(MESSAGES.en['up.failSignature'])
    }
  )
})
