import { isReasoningLevel } from '../llm/reasoning'
import type { LLMConfig, ProviderId } from '../llm/types'
import { PROVIDER_META } from '../llm/types'
import { inlineRecent, sourceKey } from './registry'
import { hashContext } from './session'

/**
 * Preferences persisted through a platform KeyValueStorage
 * (Electron: safeStorage-secured file — or session-only memory while the OS
 * keyring is unavailable; Android: Keystore; Web: localStorage for
 * non-secrets, while values that can carry a secret — the apiKey field of
 * the LLM configs, tokens, session vars — are kept in the tab's memory only,
 * see renderer/src/webVault.ts).
 */

export interface KeyValueStorage {
  get(key: string): Promise<string | null>
  set(key: string, value: string): Promise<void>
  remove(key: string): Promise<void>
  /**
   * Enumerate every stored [key, value] — the storage-management settings
   * need sizes per domino. Optional: adapters without enumeration simply
   * leave it out and management UI degrades to "unsupported here".
   */
  entries?(): Promise<Array<[string, string]>>
}

export type DominoSource =
  | { type: 'url'; url: string }
  | { type: 'file'; path: string; text?: string }
  /** Raw file content (web uploads / pasted text) so recents can reopen it. */
  | { type: 'text'; text: string }
  /**
   * A text upload too large to keep inline in the recents list, remembered
   * by content hash alone: the text itself lives in the registry's text
   * cache, which the platform storage may or may not be able to hold (web
   * localStorage refuses megabytes; Electron's file store does not).
   * Reopening resolves the hash there; a text that is gone gets a translated
   * sentence instead of the browser's raw quota error.
   */
  | { type: 'remembered'; hash: string; size: number }

export interface RecentEntry {
  source: DominoSource
  name: string
  at: number
  /** A short single-line preview, stored for sources kept by hash only. */
  preview?: string
}

/** Chars of preview a pointer-only entry keeps so the list still says something. */
const RECENT_PREVIEW_CHARS = 200

/**
 * What a source becomes in the recents list: a text upload the list cannot
 * afford to carry whole collapses to a hash pointer (plus the preview the
 * list shows), everything else is kept as it is. The pointer's key is the
 * one the inline form would have had, so re-uploading the same file still
 * lands on a single entry.
 */
export function compactSource(source: DominoSource): { source: DominoSource; preview?: string } {
  if (source.type !== 'text' || inlineRecent(source)) return { source }
  return {
    source: { type: 'remembered', hash: hashContext(source.text), size: source.text.length },
    // The list shows one line: collapse whitespace so the stored preview is
    // what renders, whatever the file's first lines look like.
    preview: source.text.slice(0, RECENT_PREVIEW_CHARS).replace(/\s+/g, ' ').trim()
  }
}

const KEYS = {
  llm: 'domino:llm-config',
  recents: 'domino:recents',
  token: (id: string) => `domino:token:${id}`,
  sessionVars: (id: string) => `domino:sessionvars:${id}`,
  welcomeHint: 'domino:welcome-hint',
  tokenWarn: 'domino:token-warn',
  dominoLlm: (id: string) => `domino:llm-config:${id}`,
  historyPins: (id: string, auth: string) => `domino:history-pins:${id}::auth:${auth}`
} as const

export function defaultLlmConfig(): LLMConfig {
  const meta = PROVIDER_META.chat_completions
  return {
    provider: 'chat_completions',
    baseUrl: meta.defaultBaseUrl,
    model: meta.defaultModel,
    apiKey: ''
  }
}

/**
 * The optional tuning fields of a stored config, each type-checked: a bad
 * value (hand-edited file, older build) is dropped on its own instead of
 * failing the whole load.
 */
function optionalLlmFields(
  p: Record<string, unknown>
): Pick<LLMConfig, 'temperature' | 'reasoning' | 'maxOutputTokens'> {
  return {
    ...(typeof p.temperature === 'number' && Number.isFinite(p.temperature)
      ? { temperature: p.temperature }
      : {}),
    ...(isReasoningLevel(p.reasoning) ? { reasoning: p.reasoning } : {}),
    ...(typeof p.maxOutputTokens === 'number' &&
    Number.isFinite(p.maxOutputTokens) &&
    p.maxOutputTokens >= 1
      ? { maxOutputTokens: Math.floor(p.maxOutputTokens) }
      : {})
  }
}

export async function loadLlmConfig(storage: KeyValueStorage): Promise<LLMConfig> {
  const defaults = defaultLlmConfig()
  let raw: string | null
  try {
    raw = await storage.get(KEYS.llm)
  } catch {
    return defaults // storage unavailable: boot with defaults instead of failing
  }
  if (!raw) return defaults
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return defaults
  }
  if (!parsed || typeof parsed !== 'object') return defaults
  const p = parsed as Record<string, unknown>
  // Object.hasOwn: `provider: "constructor"` is truthy on Object.prototype and
  // would otherwise pass a plain membership check, crashing createAdapter later.
  if (typeof p.provider !== 'string' || !Object.hasOwn(PROVIDER_META, p.provider)) {
    return defaults
  }
  return {
    provider: p.provider as ProviderId,
    baseUrl: typeof p.baseUrl === 'string' ? p.baseUrl : defaults.baseUrl,
    model: typeof p.model === 'string' ? p.model : defaults.model,
    apiKey: typeof p.apiKey === 'string' ? p.apiKey : defaults.apiKey,
    ...optionalLlmFields(p)
  }
}

export async function saveLlmConfig(storage: KeyValueStorage, config: LLMConfig): Promise<void> {
  await storage.set(KEYS.llm, JSON.stringify(config))
}

export async function loadRecents(storage: KeyValueStorage): Promise<RecentEntry[]> {
  const raw = await storage.get(KEYS.recents)
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw) as RecentEntry[]
    return Array.isArray(parsed) ? parsed.filter((e) => e && e.source && e.name) : []
  } catch {
    return []
  }
}

/** Insert/reorder a recent entry; keeps the newest 8. */
export async function pushRecent(
  storage: KeyValueStorage,
  entry: Omit<RecentEntry, 'at'>
): Promise<RecentEntry[]> {
  const list = await loadRecents(storage)
  const compacted = compactSource(entry.source)
  const key = sourceKey(compacted.source)
  const filtered = list.filter((e) => sourceKey(e.source) !== key)
  const next = [{ ...entry, ...compacted, at: Date.now() }, ...filtered].slice(0, 8)
  await storage.set(KEYS.recents, JSON.stringify(next))
  return next
}

export async function clearToken(storage: KeyValueStorage, dominoId: string): Promise<void> {
  await storage.remove(KEYS.token(dominoId))
}

/**
 * Pinned history rows, kept per domino AND per auth state — partitioned
 * exactly like the history stack itself (historyKey()), because a pin points
 * at a moment that only exists in that partition's stack.
 */
export function historyPinsKey(dominoId: string, loggedIn: boolean): string {
  return KEYS.historyPins(dominoId, loggedIn ? 'true' : 'false')
}

/** Rows one domino may pin; beyond this the oldest pin falls off on the next save. */
export const MAX_HISTORY_PINS = 20

/** `<at>-<collision-seq>` — the shape a pin id must have (see Snapshot.id). */
const PIN_ID = /^(\d+)-(\d+)$/

/**
 * One stored pin item → canonical id, or null to drop it. Strings are the
 * format since #129; a bare integer is a pre-#129 pin — the moment's `at`,
 * which collided whenever two moments shared a millisecond — and migrates to
 * `<at>-0`, the id a pre-id stack mints for the first moment of that ms.
 */
function pinIdOf(item: unknown): string | null {
  if (typeof item === 'string' && PIN_ID.test(item)) return item
  if (typeof item === 'number' && Number.isInteger(item) && item >= 0) return `${item}-0`
  return null
}

/** Ascending by creation ms, then by the in-millisecond collision counter. */
function comparePinIds(a: string, b: string): number {
  const pa = PIN_ID.exec(a)!
  const pb = PIN_ID.exec(b)!
  return Number(pa[1]) - Number(pb[1]) || Number(pa[2]) - Number(pb[2])
}

/**
 * The pinned moments' entry ids (the identity a persisted moment keeps across
 * restarts — see Snapshot.id; the bare-`at` pins of older builds migrate on
 * read). Anything unreadable reads as "nothing pinned" — a broken pins key
 * must never take the drawer down with it.
 */
export async function loadHistoryPins(
  storage: KeyValueStorage,
  dominoId: string,
  loggedIn: boolean
): Promise<string[]> {
  let raw: string | null
  try {
    raw = await storage.get(historyPinsKey(dominoId, loggedIn))
  } catch {
    return []
  }
  if (!raw) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed
      .map(pinIdOf)
      .filter((x): x is string => x !== null)
      .slice(-MAX_HISTORY_PINS)
  } catch {
    return []
  }
}

/**
 * Store the pinned set (deduped, ascending, capped; ids in the format
 * loadHistoryPins returns — pre-#129 bare-`at` items are migrated on the
 * way). An empty set removes the key instead of writing `[]`, so a domino
 * with no pins leaves no trace.
 */
export async function saveHistoryPins(
  storage: KeyValueStorage,
  dominoId: string,
  loggedIn: boolean,
  pins: Array<string | number>
): Promise<void> {
  const key = historyPinsKey(dominoId, loggedIn)
  const clean = [...new Set(pins.map(pinIdOf).filter((x): x is string => x !== null))].sort(
    comparePinIds
  )
  if (clean.length === 0) {
    await storage.remove(key)
    return
  }
  // Ascending, so the tail is the newest — the overflow drops old pins.
  await storage.set(key, JSON.stringify(clean.slice(-MAX_HISTORY_PINS)))
}

export async function getToken(storage: KeyValueStorage, dominoId: string): Promise<string | null> {
  return storage.get(KEYS.token(dominoId))
}

export async function setToken(
  storage: KeyValueStorage,
  dominoId: string,
  token: string
): Promise<void> {
  await storage.set(KEYS.token(dominoId), token)
}

/**
 * Session variables — the non-secret fields of the sign-in response (plan,
 * role, …) that [script] conditions read (`when plan == "pro" -> …`). They
 * live and die with the token: saved on sign-in, cleared on sign-out or an
 * expired session, and restored with the token on reopen.
 */
export async function loadSessionVars(
  storage: KeyValueStorage,
  dominoId: string
): Promise<Record<string, unknown>> {
  try {
    const raw = await storage.get(KEYS.sessionVars(dominoId))
    if (!raw) return {}
    const parsed: unknown = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {}
  } catch {
    return {} // unreadable: the conditions simply see no variables
  }
}

export async function saveSessionVars(
  storage: KeyValueStorage,
  dominoId: string,
  vars: Record<string, unknown>
): Promise<void> {
  if (Object.keys(vars).length === 0) {
    await storage.remove(KEYS.sessionVars(dominoId))
    return
  }
  await storage.set(KEYS.sessionVars(dominoId), JSON.stringify(vars))
}

export async function clearSessionVars(storage: KeyValueStorage, dominoId: string): Promise<void> {
  await storage.remove(KEYS.sessionVars(dominoId))
}

/**
 * Per-domino LLM override: one domino may run on a different provider or
 * model than the global default (a test app on a local Ollama, a heavy app
 * on a bigger model…). Stored alongside — never inside — the .domino file,
 * so a shared file never carries a key.
 */
export async function loadDominoLlmConfig(
  storage: KeyValueStorage,
  dominoId: string
): Promise<LLMConfig | null> {
  let raw: string | null
  try {
    raw = await storage.get(KEYS.dominoLlm(dominoId))
  } catch {
    return null
  }
  if (!raw) return null
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return null
    const p = parsed as Record<string, unknown>
    if (typeof p.provider !== 'string' || !Object.hasOwn(PROVIDER_META, p.provider)) {
      return null
    }
    return {
      provider: p.provider as ProviderId,
      model: typeof p.model === 'string' ? p.model : defaultLlmConfig().model,
      ...(typeof p.apiKey === 'string' ? { apiKey: p.apiKey } : {}),
      ...(typeof p.baseUrl === 'string' ? { baseUrl: p.baseUrl } : {}),
      ...optionalLlmFields(p)
    }
  } catch {
    return null
  }
}

/** true when the domino runs on its own override. */
export async function hasDominoLlmConfig(
  storage: KeyValueStorage,
  dominoId: string
): Promise<boolean> {
  return (await loadDominoLlmConfig(storage, dominoId)) !== null
}

export async function saveDominoLlmConfig(
  storage: KeyValueStorage,
  dominoId: string,
  config: LLMConfig
): Promise<void> {
  await storage.set(KEYS.dominoLlm(dominoId), JSON.stringify(config))
}

export async function clearDominoLlmConfig(
  storage: KeyValueStorage,
  dominoId: string
): Promise<void> {
  await storage.remove(KEYS.dominoLlm(dominoId))
}

/**
 * Session token-budget warning threshold: once cumulative usage crosses it
 * the runtime shows a dismissible banner (0 disables the guard). BYOK means
 * real money — the default keeps runaway sessions visible.
 */
export const DEFAULT_TOKEN_WARN = 200_000

export async function loadTokenWarn(storage: KeyValueStorage): Promise<number> {
  let raw: string | null
  try {
    raw = await storage.get(KEYS.tokenWarn)
  } catch {
    return DEFAULT_TOKEN_WARN
  }
  if (raw === null) return DEFAULT_TOKEN_WARN
  const n = Number(raw)
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : DEFAULT_TOKEN_WARN
}

export async function saveTokenWarn(storage: KeyValueStorage, value: number): Promise<void> {
  await storage.set(KEYS.tokenWarn, String(Math.max(0, Math.round(value))))
}

/** Extract a token from a login response body using the domino token_key. */
export function extractToken(data: unknown, tokenKey: string): string | null {
  if (!data || typeof data !== 'object') return null
  const obj = data as Record<string, unknown>
  for (const key of [tokenKey, 'access_token', 'token', 'jwt', 'id_token']) {
    const v = obj[key]
    if (typeof v === 'string' && v.length > 1) return v
  }
  const nested = obj.data ?? obj.result
  if (nested && typeof nested === 'object') return extractToken(nested, tokenKey)
  return null
}
