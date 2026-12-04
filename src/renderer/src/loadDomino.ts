import { parseDomino } from '@core/domino/parse'
import { t } from './i18n'
import type { DominoFile, ParseError } from '@core/domino/types'
import type { DominoSource } from '@core/session/prefs'
import { clearCachedText, getCachedText, putCachedText } from '@core/session/registry'
import { httpFetch, readTextCapped } from '@core/net'
import { assertBackendTarget, remoteTargetError } from '@core/net/external'
import { fetchGuarded, TargetBlockedError } from '@core/net/targets'
import { getStorage, isElectron } from './platform'

/**
 * Resolves a DominoSource into raw text, then parses it.
 * Handles domino:// (inline `c=` payload or remote host), plain http(s)
 * .domino URLs, local files (Electron) and raw text (web uploads).
 *
 * A file fetched from the network is fetched behind the public fence
 * (@core/net/external): a `.domino` link may name a public host, never a LAN
 * or metadata one — and never a redirect into one. Its `[api] base_url` is
 * fenced too, as the first thing checked after parsing: it may name a local or
 * LAN backend, but a file that points the whole app at cloud metadata does not
 * open at all. It says why, in the user's language.
 */

export interface LoadedDomino {
  domino: DominoFile
  source: DominoSource
  name: string
  /**
   * Everything the parser dropped or flagged while the file still opened
   * (bad rules, refused [data] methods, unknown keys, gotos to undeclared
   * pages…), sorted by line — shown to the author instead of failing silently.
   */
  warnings: ParseError[]
  /**
   * The exact text this definition was parsed from. Export and share use it,
   * so an embed's fingerprint always describes the file it ships in (the
   * cached copy may already be a newer, revalidated text).
   */
  text?: string
}

export class DominoLoadError extends Error {
  constructor(
    message: string,
    public readonly diagnostics: ParseError[] = []
  ) {
    super(message)
  }
}

export async function loadDominoText(source: DominoSource): Promise<string> {
  switch (source.type) {
    case 'text':
      return source.text
    case 'file': {
      if (source.text !== undefined) return source.text
      if (window.dominoBridge) return window.dominoBridge.readFile(source.path)
      throw new DominoLoadError(t('load.desktopOnly'))
    }
    case 'url':
      return loadUrl(source.url)
  }
}

async function loadUrl(raw: string): Promise<string> {
  const url = raw.trim()

  if (url.startsWith('domino://')) {
    // Inline payload: domino://<name>?c=<urlencoded content>
    try {
      const parsed = new URL(url)
      const inline = parsed.searchParams.get('c')
      if (inline) return inline
    } catch {
      throw new DominoLoadError(t('load.badUrl', { url }))
    }
    // Remote: rewrite the custom scheme to https for fetch (web), or let
    // Electron's privileged scheme handle it natively.
    if (isElectron()) {
      const res = await fetch(url, { signal: AbortSignal.timeout(30_000) })
      if (!res.ok) throw new DominoLoadError(t('load.protoFail', { status: res.status }))
      const text = await readTextCapped(res, MAX_DOMINO_CHARS)
      if (text.length >= MAX_DOMINO_CHARS) {
        throw new DominoLoadError(t('load.tooBig', { max: MAX_DOMINO_CHARS }))
      }
      return text
    }
    const httpsUrl = url.replace(/^domino:\/\//, 'https://')
    return fetchRemote(httpsUrl)
  }

  if (url.startsWith('http://') || url.startsWith('https://')) {
    return fetchRemote(url)
  }

  // Bare host/path → assume domino scheme intent.
  return loadUrl(`domino://${url}`)
}

/** Remote .domino files are small text; cap and time-box the fetch. */
const MAX_DOMINO_CHARS = 4_000_000

async function fetchRemote(url: string): Promise<string> {
  let res: Response
  try {
    res = await fetchGuarded(
      httpFetch,
      url,
      { signal: AbortSignal.timeout(30_000) },
      remoteTargetError
    )
  } catch (err) {
    // A refused target (or a refused redirect hop) is a decision, not a
    // network failure — it gets its own translated sentence.
    if (err instanceof TargetBlockedError) {
      throw new DominoLoadError(t('net.blockedTarget', { url: err.target, why: err.why }))
    }
    throw new DominoLoadError(t('load.reqFail', { msg: (err as Error).message }))
  }
  if (!res.ok)
    throw new DominoLoadError(t('load.httpFail', { status: res.status, text: res.statusText, url }))
  const text = await readTextCapped(res, MAX_DOMINO_CHARS)
  if (text.length >= MAX_DOMINO_CHARS) {
    throw new DominoLoadError(t('load.tooBigUrl', { max: MAX_DOMINO_CHARS, url }))
  }
  return text
}

/** A `[api] base_url` the backend fence refuses, with the words to say so. */
function blockedBackend(baseUrl: string | undefined): { url: string; why: string } | null {
  if (!baseUrl) return null
  let u: URL
  try {
    u = new URL(baseUrl)
  } catch {
    return null // not an absolute URL: resolveEndpoint already refuses it, per call
  }
  const why = assertBackendTarget(u)
  return why ? { url: baseUrl, why } : null
}

export async function loadAndParse(source: DominoSource): Promise<LoadedDomino> {
  const storage = getStorage()

  // Remote opens parse from the local copy first: reopening is instant and
  // works offline. The fresh copy is fetched in the background and wins on
  // the NEXT open, so a mid-session redefinition can't pull the rug out.
  if (source.type === 'url') {
    const cached = await getCachedText(storage, source)
    if (cached !== null) {
      const hit = parseLoaded(cached, source)
      if (hit) {
        revalidate(source, cached, storage)
        return hit
      }
      await clearCachedText(storage, source) // corrupt cache: fall through to fetch
    }
  }

  let text: string
  try {
    text = await loadDominoText(source)
  } catch (err) {
    // Offline / file moved: the cached copy still opens the app.
    if (source.type !== 'text') {
      const cached = await getCachedText(storage, source)
      if (cached !== null) {
        const hit = parseLoaded(cached, source)
        if (hit) return hit
      }
    }
    throw err
  }

  const parsed = parseLoaded(text, source)
  if (!parsed) {
    const result = parseDomino(text)
    // A junk file can carry hundreds of findings; the alert is a banner, not
    // a log. The first lines decide "what kind of wrong this is" — the file
    // diagnostics dialog is where the full list lives.
    const HEADLINES = 5
    const shown = result.errors.slice(0, HEADLINES)
    const detail = [
      ...shown.map((e) => t('load.parseLine', { line: e.line, msg: e.message })),
      ...(result.errors.length > shown.length ? [t('load.parseMore', { n: result.errors.length - shown.length })] : [])
    ].join('\n')
    throw new DominoLoadError(
      `${t('load.parseFail', { name: '.domino', detail: detail || '' })}`,
      result.errors
    )
  }
  await putCachedText(storage, source, text)
  return parsed
}

/**
 * Parse loaded text into a LoadedDomino (null when the file can't open).
 * Every path that builds one — first open, cached reopen, offline fallback,
 * a reload inside the runtime — goes through here, so warnings never vanish.
 */
export function parseLoaded(text: string, source: DominoSource): LoadedDomino | null {
  const result = parseDomino(text)
  if (!result.ok || !result.domino) return null
  // The file opens only if its own backend is a place this app may talk to.
  const blocked = blockedBackend(result.domino.api.baseUrl)
  if (blocked) throw new DominoLoadError(t('net.blockedTarget', blocked))
  return {
    domino: result.domino,
    source,
    name: result.domino.meta.name,
    warnings: result.warnings,
    text
  }
}

/** Refresh the cached copy in the background; the open one stays as served. */
function revalidate(
  source: DominoSource,
  served: string,
  storage: ReturnType<typeof getStorage>
): void {
  void loadDominoText(source)
    .then(async (fresh) => {
      if (fresh !== served) await putCachedText(storage, source, fresh)
    })
    .catch(() => {}) // staying offline on the cached copy is a valid outcome
}
