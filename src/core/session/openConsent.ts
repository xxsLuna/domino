import { dominoFingerprint } from '../domino/fingerprint'
import { classifyHost } from '../net/external'
import type { DominoFile } from '../domino/types'
import { sourceKey } from './registry'
import { hashContext } from './session'
import type { DominoSource, KeyValueStorage } from './prefs'

/**
 * Open consent for files that did not come from the user's own disk.
 *
 * A `.domino` arriving through a URL — a remote fetch, a `domino://` link,
 * an inline `?c=` payload, an Android deep link — runs with the user's own
 * LLM key, and `[api] external = https` lets it send what it read to any
 * public host. So a foreign open pauses once, per file, on a confirmation
 * that says where the file is read from and where it may send. Local opens
 * (picker, drop, OS open-file, argv) are the user's own files and never ask.
 *
 * The answer is stored per source, keyed by a hash of the definition
 * fingerprint **plus the external flag** — not the fingerprint alone: a
 * file that silently gains `external` must ask again even though everything
 * it was built from is unchanged. The persisted shape mirrors how the file
 * diagnostics banner remembers one dismissal per fingerprint: one bounded
 * map under a single `domino:*` key, newest last.
 *
 * Answers persist both ways: `allow` opens fully; `deny` opens the app with
 * `external` stripped (a refusal costs the file its outbound calls, not its
 * place in the app — "won't open at all" is not an outcome) and never asks
 * again until the definition or the flag changes. The prompt itself is a
 * renderer concern: the UI registers a prompt function here (same module
 * cell pattern the translator uses), and an absent prompt — unit tests, any
 * shell that never wired one — lets the open proceed unasked, exactly as
 * before this gate existed.
 */

/** One bounded map of consent answers, keyed per source (see the module note). */
const CONSENT_KEY = 'domino:open-consent'
const CONSENT_MAX = 30

export interface OpenConsentEntry {
  /** Answer: allowed to open with everything the file declares, or refused. */
  a: 'allow' | 'deny'
  /** The consent-hash this answer was given for (see openConsentHash). */
  h: string
}
type OpenConsentMap = Record<string, OpenConsentEntry>

/** Thrown when the user cancels a fresh confirmation: the open does not happen. */
export class OpenCancelledError extends Error {
  constructor() {
    super('open cancelled at the confirmation')
    this.name = 'OpenCancelledError'
  }
}

/** Where the confirmation says the file comes from. */
export type OpenReadFrom =
  /** `domino://name?c=…` — the payload itself travels in the link. */
  | { kind: 'inline' }
  /** A named host the text was fetched from (or would be). */
  | { kind: 'host'; host: string }
  /** A URL too broken to name — loadDomino will reject it anyway. */
  | { kind: 'remote' }

/** Which "where it may send" sentence the definition earns. */
export type OpenSend =
  /**
   * `external` on AND a loopback/RFC1918/`.local` `base_url`: the file may
   * read the user's private backend and ship what it read outward.
   */
  | { kind: 'private-external'; host: string }
  /** `external` on with a public base (or none): any https host, no whitelist. */
  | { kind: 'external' }
  /** No `external`: the file may talk to its one declared base host. */
  | { kind: 'base'; host: string }
  /** Nothing to send to — the file is read-only or purely local. */
  | { kind: 'none' }

/** The structured question the renderer shows; it supplies the wording. */
export interface OpenConfirmInfo {
  name: string
  read: OpenReadFrom
  send: OpenSend
}

/** The UI-side confirmation: true = Open, false = Cancel. */
export type OpenPrompt = (info: OpenConfirmInfo) => Promise<boolean>

let promptFn: OpenPrompt | null = null

/** Register (or with null, remove) the renderer's confirmation dialog. */
export function setOpenConsentPrompt(fn: OpenPrompt | null): void {
  promptFn = fn
}

/**
 * The consent hash: definition fingerprint + the `external` flag as one
 * value. An unchanged file hashes the same (the answer sticks); a file that
 * gains or loses `external` hashes differently (the answer is asked again).
 */
export function openConsentHash(domino: DominoFile): string {
  return hashContext({ f: dominoFingerprint(domino), e: domino.api.external ? 1 : 0 })
}

/** Per-source map key; inline payloads hash their (huge) URL down to a slug. */
export function openConsentId(source: DominoSource): string {
  return hashContext(sourceKey(source))
}

/** Only sources that arrived from elsewhere ask; the user's own files don't. */
export function needsOpenConsent(source: DominoSource): boolean {
  return source.type === 'url'
}

/** The host part of an arriving URL — or `inline` for a `?c=` payload. */
export function openReadFrom(rawUrl: string): OpenReadFrom {
  const raw = rawUrl.trim()
  const parse = (u: string): URL | null => {
    try {
      return new URL(u)
    } catch {
      return null
    }
  }
  if (raw.startsWith('domino://')) {
    const url = parse(raw)
    if (!url) return { kind: 'remote' }
    if (url.searchParams.get('c')) return { kind: 'inline' }
    return { kind: 'host', host: url.host }
  }
  if (raw.startsWith('http://') || raw.startsWith('https://')) {
    const url = parse(raw)
    return url ? { kind: 'host', host: url.host } : { kind: 'remote' }
  }
  // Bare host/path — loadUrl re-reads it as domino://…; name that host.
  const url = parse(`domino://${raw}`)
  return url ? { kind: 'host', host: url.host } : { kind: 'remote' }
}

/** A `[api] base_url`'s host class, or null when it is not an absolute URL. */
function baseHost(domino: DominoFile): { host: string; privateHost: boolean } | null {
  if (!domino.api.baseUrl) return null
  try {
    const url = new URL(domino.api.baseUrl)
    return { host: url.host, privateHost: classifyHost(url.hostname) !== 'public' }
  } catch {
    return null
  }
}

/** The send-side sentence this definition earns (see OpenSend). */
export function openSend(domino: DominoFile): OpenSend {
  const base = baseHost(domino)
  if (domino.api.external) {
    if (base?.privateHost) return { kind: 'private-external', host: base.host }
    return { kind: 'external' }
  }
  if (base) return { kind: 'base', host: base.host }
  return { kind: 'none' }
}

/** A copy of the definition with `external` taken away (a refusal's effect). */
export function withoutExternal(domino: DominoFile): DominoFile {
  const { external: _dropped, ...rest } = domino.api
  return { ...domino, api: rest }
}

async function readConsents(storage: KeyValueStorage): Promise<OpenConsentMap> {
  try {
    const raw = await storage.get(CONSENT_KEY)
    if (!raw) return {}
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const out: OpenConsentMap = {}
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!value || typeof value !== 'object') continue
      const entry = value as Partial<OpenConsentEntry>
      if ((entry.a === 'allow' || entry.a === 'deny') && typeof entry.h === 'string') {
        out[key] = { a: entry.a, h: entry.h }
      }
    }
    return out
  } catch {
    return {} // unreadable: the confirmation simply asks again
  }
}

/** Remember one file's answer; newest last, bounded (mirrors diag-seen). */
export async function recordConsent(
  storage: KeyValueStorage,
  source: DominoSource,
  hash: string,
  answer: OpenConsentEntry['a']
): Promise<void> {
  try {
    const seen = await readConsents(storage)
    delete seen[openConsentId(source)]
    const next = Object.entries({ ...seen, [openConsentId(source)]: { a: answer, h: hash } }).slice(
      -CONSENT_MAX
    )
    await storage.set(CONSENT_KEY, JSON.stringify(Object.fromEntries(next)))
  } catch {
    /* not remembered: the confirmation asks again next open */
  }
}

/** Forget one file's answer (Settings: the next open asks again). */
export async function clearConsent(storage: KeyValueStorage, source: DominoSource): Promise<void> {
  try {
    const seen = await readConsents(storage)
    delete seen[openConsentId(source)]
    await storage.set(CONSENT_KEY, JSON.stringify(seen))
  } catch {
    /* nothing to clear */
  }
}

/** What Settings shows for the open file: the recorded answer, if any. */
export async function lookupConsent(
  storage: KeyValueStorage,
  source: DominoSource,
  hash: string
): Promise<OpenConsentEntry | null> {
  const entry = (await readConsents(storage))[openConsentId(source)]
  return entry?.h === hash ? entry : null
}

/** The outcome of the gate for one loaded file (null: nothing was required). */
export interface OpenGateResult {
  hash: string
  answer: 'allow' | 'declined'
}

/**
 * The gate every loadAndParse runs a loaded foreign file through:
 * a stored answer decides silently; an unknown one asks the UI. A Cancel
 * persists `deny` and throws OpenCancelledError (this open does not
 * happen); later opens of the same definition land in `declined` and the
 * caller opens the file with external stripped. With no prompt registered
 * the open proceeds — nothing here may block a shell that has no dialog.
 */
export async function gateOpenConsent(
  domino: DominoFile,
  source: DominoSource,
  storage: KeyValueStorage
): Promise<OpenGateResult | null> {
  if (!needsOpenConsent(source)) return null
  const hash = openConsentHash(domino)
  const entry = (await readConsents(storage))[openConsentId(source)]
  if (entry?.h === hash) {
    return { hash, answer: entry.a === 'allow' ? 'allow' : 'declined' }
  }
  if (!promptFn) return { hash, answer: 'allow' }
  const ok = await promptFn({
    name: domino.meta.name,
    read: openReadFrom(source.type === 'url' ? source.url : ''),
    send: openSend(domino)
  })
  await recordConsent(storage, source, hash, ok ? 'allow' : 'deny')
  if (!ok) throw new OpenCancelledError()
  return { hash, answer: 'allow' }
}
