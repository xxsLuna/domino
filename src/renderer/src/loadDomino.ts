import { parseDomino } from '@core/domino/parse'
import { t } from './i18n'
import { humanFetchError } from './llmError'
import type { DominoFile, ParseError } from '@core/domino/types'
import type { DominoSource } from '@core/session/prefs'
import { gateOpenConsent, withoutExternal, type OpenGateResult } from '@core/session/openConsent'
import {
  clearCachedText,
  getCachedText,
  putCachedText,
  textForHash
} from '@core/session/registry'
import { parseCached } from '@core/session/specCache'
import { httpFetch, readTextCapped } from '@core/net'
import { assertBackendTarget, remoteTargetError } from '@core/net/external'
import { fetchGuarded, TargetBlockedError } from '@core/net/targets'
import { getStorage, isElectron, isNativeMobile } from './platform'
import { isNativeDocumentUrl, readNativeDocument, type NativeDocument } from './nativeDocument'

export { OpenCancelledError } from '@core/session/openConsent'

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
  /**
   * Set for foreign opens (URL, `domino://`, deep link): the consent answer
   * that let this file in. `answer: 'declined'` means the file was opened
   * with `external` stripped — it runs, just without outbound calls. The
   * hash is the DECLARED definition's, so a later "allow" can be recorded
   * even though the flag is no longer on the parsed copy.
   */
  openConsent?: LoadedOpenConsent
}

export interface LoadedOpenConsent extends OpenGateResult {
  /** The file declared `[api] external`; 'declined' took it away. */
  externalDeclared: boolean
}

export class DominoLoadError extends Error {
  /**
   * The technical second line (provider/HTTP wording, transport message):
   * never part of the user-facing phrase, shown only inside the banner's
   * collapsed details.
   */
  readonly detail?: string
  constructor(
    message: string,
    public readonly diagnostics: ParseError[] = [],
    detail?: string
  ) {
    super(message)
    this.detail = detail
  }
}

/**
 * The file itself reached this app, and its screens still cannot be drawn
 * from it: a received name that is not *.domino, a body the parser refuses,
 * a text past the size cap, a stream the native reader could not open. The
 * shell's hand-off paths (Android intent, double-click, a drop) answer this
 * with the guidance dialog — the system hand-off alone left the app silently
 * sitting on Welcome (issue #33) — while plain transport failures (a fetch
 * that never delivered anything) stay a plain banner.
 */
export class UnopenableDominoError extends DominoLoadError {}

export async function loadDominoText(source: DominoSource): Promise<string> {
  switch (source.type) {
    case 'text':
      return source.text
    case 'remembered': {
      // A too-large upload, reopened by content hash: the text is wherever
      // the open that remembered it left it — this session's memory, or the
      // stored text cache where the platform's storage could hold it. Gone
      // (web reload, quota) gets the plain words, never a raw storage error.
      const full = await textForHash(getStorage(), source.hash)
      if (full === null) throw new DominoLoadError(t('welcome.reopenTooBig'))
      return full
    }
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

  // Android document hand-off ("Open with", mail attachment): a content://…
  // (or file://…) stream read through the native shell. This must come before
  // the bare-host fallback below, which would otherwise rewrite the URI into
  // the nonsense domino://content://… and fetch a host called "content".
  if (isNativeDocumentUrl(url)) {
    if (!isNativeMobile()) throw new DominoLoadError(t('load.desktopOnly'))
    return loadNativeDocument(url)
  }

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
      if (!res.ok)
        throw new DominoLoadError(
          t('load.serverReject'),
          [],
          t('load.protoFail', { status: res.status })
        )
      const text = await readTextCapped(res, MAX_DOMINO_CHARS)
      if (text.length >= MAX_DOMINO_CHARS) {
        throw new UnopenableDominoError(t('load.tooBig', { max: MAX_DOMINO_CHARS }))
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
export const MAX_DOMINO_CHARS = 4_000_000

/** What a handed-over document must be called to get parsed at all. */
const DOMINO_NAME = /\.domino$/i

/**
 * A document handed over by another app on Android: the native shell reads
 * the stream (capped at MAX_DOMINO_CHARS bytes on the way in), and a file
 * whose name is not *.domino gets the polite refusal — `.domino` has no
 * registered MIME type, so the intent filter also catches other text files
 * and this is where they are turned away, before any parsing is attempted.
 */
async function loadNativeDocument(url: string): Promise<string> {
  let doc: NativeDocument
  try {
    doc = await readNativeDocument(url, MAX_DOMINO_CHARS)
  } catch (err) {
    const msg = (err as Error).message ?? String(err)
    if (msg.includes('TOO_BIG')) {
      throw new UnopenableDominoError(t('load.tooBigUrl', { max: MAX_DOMINO_CHARS, url }))
    }
    throw new UnopenableDominoError(t('load.docFail'), [], msg)
  }
  if (!DOMINO_NAME.test(doc.name)) {
    throw new UnopenableDominoError(t('load.notDomino', { name: doc.name }))
  }
  if (doc.text.length >= MAX_DOMINO_CHARS) {
    throw new UnopenableDominoError(t('load.tooBigUrl', { max: MAX_DOMINO_CHARS, url }))
  }
  return doc.text
}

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
    // network failure — it gets its own translated sentence; the plain-http
    // and malformed-url refusals have a user-actionable form of their own.
    if (err instanceof TargetBlockedError) {
      console.error('[domino] blocked target:', url, '—', err.why)
      const shown = /plain http is allowed/i.test(err.why)
        ? t('net.httpBlocked')
        : /is not a valid absolute URL/i.test(err.why)
          ? t('load.badUrl', { url: err.target })
          : t('net.blockedTarget', { url: err.target })
      // The policy's own reason (host class, credential rule…) is developer
      // detail: readable under the banner, never inside the sentence.
      throw new DominoLoadError(shown, [], err.why)
    }
    // A transport failure's own words ("Failed to fetch") are developer
    // detail; the user gets the sentence that names the fix.
    const mapped = humanFetchError(err, url, t)
    if (mapped) {
      console.error('[domino] request failed:', url, err)
      throw new DominoLoadError(mapped, [], String((err as Error).message ?? err))
    }
    throw new DominoLoadError(t('load.reqFail'), [], (err as Error).message)
  }
  if (!res.ok)
    throw new DominoLoadError(
      t('load.serverReject'),
      [],
      t('load.httpFail', { status: res.status, text: res.statusText, url })
    )
  const text = await readTextCapped(res, MAX_DOMINO_CHARS)
  if (text.length >= MAX_DOMINO_CHARS) {
    throw new UnopenableDominoError(t('load.tooBigUrl', { max: MAX_DOMINO_CHARS, url }))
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

/**
 * The open-consent gate, run over every freshly loaded foreign file (the
 * one place all open paths meet — remote URL, `domino://` link, inline `?c=`
 * payload, recent list, Android deep link). Local sources pass through
 * untouched. A declined file still opens: opened `external` is taken away
 * (see @core/session/openConsent), so the refusal costs it the network,
 * never the seat; the runtime banner and Settings carry the way to change
 * that answer.
 */
async function gateLoaded(loaded: LoadedDomino): Promise<LoadedDomino> {
  const gate = await gateOpenConsent(loaded.domino, loaded.source, getStorage())
  if (!gate) return loaded
  const externalDeclared = loaded.domino.api.external === true
  const openConsent: LoadedOpenConsent = { ...gate, externalDeclared }
  if (gate.answer === 'allow') return { ...loaded, openConsent }
  return { ...loaded, domino: withoutExternal(loaded.domino), openConsent }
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
        return gateLoaded(hit)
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
        if (hit) return gateLoaded(hit)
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
    // The phrase says the file is unparseable; the per-line findings — the
    // parser's own wording — open under it as the technical line. The file
    // is here and still has no screens: an unopenable hand-off.
    throw new UnopenableDominoError(
      t('load.parseFailShort'),
      result.errors,
      t('load.parseFail', { name: '.domino', detail })
    )
  }
  await putCachedText(storage, source, text)
  return gateLoaded(parsed)
}

/**
 * Parse loaded text into a LoadedDomino (null when the file can't open).
 * Every path that builds one — first open, cached reopen, offline fallback,
 * a reload inside the runtime — goes through here, so warnings never vanish.
 * The parse itself is cached by content hash (specCache): reopening the same
 * text does not re-scan it.
 */
export function parseLoaded(text: string, source: DominoSource): LoadedDomino | null {
  const result = parseCached(text)
  if (!result.ok || !result.domino) return null
  // The file opens only if its own backend is a place this app may talk to.
  const blocked = blockedBackend(result.domino.api.baseUrl)
  if (blocked)
    throw new DominoLoadError(
      t('net.blockedTarget', { url: blocked.url }),
      [],
      blocked.why
    )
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
