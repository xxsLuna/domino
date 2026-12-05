import { REDACTED, redactSecrets } from '../security/redact'
import { createAdapter } from './index'
import { LLMRequestError } from './retry'
import { LLMStallError } from './sse'
import type { LLMConfig } from './types'

/**
 * "Does the stored key actually work?" — the settings screen's answer kit.
 * One format check over the stored value (no network), and one minimal chat
 * request through the real provider path (the same adapter, headers and
 * transport a live turn uses — never a second HTTP client that could pass
 * while real calls fail). Every key the provider gives back is classified
 * into a named failure kind so the UI can explain it in one human sentence;
 * the key itself never leaves this module.
 */

/** Format verdict for a stored key, read off the value alone. */
export type KeyFormat = 'registered' | 'none' | 'invalid'

/**
 * 'none': nothing stored. 'invalid': the value cannot be a working key as
 * typed — blank-ish, a stray space or newline (a paste artifact that would
 * ride into the auth header), a non-ASCII character, or too short to be any
 * provider's key. Otherwise 'registered': a well-formed value is stored,
 * whether the provider still accepts it is the connection test's question.
 */
export function keyFormat(apiKey: string | undefined | null): KeyFormat {
  const value = apiKey ?? ''
  if (!value.trim()) return 'none'
  // A workable key is printable ASCII with no spaces at all: a newline from
  // a paste, a stray space or a non-ASCII character is a broken value, and
  // anything shorter than 8 chars is no provider's key.
  const printableAscii =
    value.length >= 8 &&
    [...value].every((ch) => {
      const code = ch.codePointAt(0) ?? 0
      return code >= 0x21 && code <= 0x7e
    })
  return printableAscii ? 'registered' : 'invalid'
}

/** The failure kinds a connection test names; each maps to one UI sentence. */
export type KeyTestErrorClass =
  'auth' | 'model' | 'network' | 'rate_limit' | 'server' | 'timeout' | 'unknown'

/**
 * Name one provider failure. Status first (what the provider said), message
 * patterns second (what the body explained) — raw strings stay inside the
 * `detail` line, never as the headline.
 */
export function classifyLlmError(err: unknown): KeyTestErrorClass {
  const status = err instanceof LLMRequestError ? err.status : undefined
  const message = err instanceof Error ? err.message : String(err)
  if (
    status === 401 ||
    status === 403 ||
    /unauthorized|invalid api key|incorrect api key|invalid x-api-key|authentication|expired/i.test(
      message
    )
  )
    return 'auth'
  if (
    status === 404 ||
    /model[^\n]{0,40}(not found|does not exist|is not a valid|unknown)|not found[^\n]{0,40}model|invalid_model|model_not_found/i.test(
      message
    )
  )
    return 'model'
  if (status === 429 || /rate.?limit|too many requests|quota/i.test(message)) return 'rate_limit'
  if (status !== undefined && status >= 500) return 'server'
  if (err instanceof LLMStallError) return 'timeout'
  if (/timed out|timeout/i.test(message)) return 'timeout'
  if (
    /network error|failed to (fetch|execute)|networkerror|err_(connection|name)_not_resolved|econnrefused|econnreset|enotfound|load failed/i.test(
      message
    )
  )
    return 'network'
  return 'unknown'
}

export interface KeyTestSuccess {
  ok: true
  model: string
  /** Start of the test to the provider's first token, ms. */
  latencyMs: number
  /** Epoch ms of the check ("last checked at"). */
  at: number
}

export interface KeyTestFailure {
  ok: false
  errorClass: KeyTestErrorClass
  /** Provider's own line, key-redacted — the small secondary row. */
  detail: string
  at: number
}

export type KeyTestResult = KeyTestSuccess | KeyTestFailure

/** The one-line prompt the test sends: any real response proves the link. */
const TEST_PROMPT = 'Reply with just: ok'

/**
 * Hard deadline for one connection test. A provider that accepts the request
 * and then goes silent must not leave the settings screen spinning: the test
 * aborts at the deadline and reports it as the timeout class. Well below the
 * real-turn timeouts (LLM_TIMEOUT_MS / the idle window), because a check
 * asked from the UI owes the user an answer, not patience.
 */
export const KEY_TEST_TIMEOUT_MS = 10_000

/**
 * A press this soon after a finished run is the same press again (double-tap
 * on glass): ignored, so one intent never spends two billed requests.
 */
export const KEY_TEST_TAP_COOLDOWN_MS = 1_000

/** Whether a press at `now` lands inside the cooldown after `lastEndAt`. */
export function testCooldownBlocked(lastEndAt: number, now: number): boolean {
  return lastEndAt > 0 && now - lastEndAt < KEY_TEST_TAP_COOLDOWN_MS
}

/**
 * What a verdict was earned against: provider, endpoint, model and key.
 * Any change here makes a previous verdict stale — the UI shows the result
 * only while the draft still matches the identity it was produced for, so a
 * re-typed key or a switched model reads as not-yet-checked instead of
 * falsely green. In-memory comparison only; the key rides along but is never
 * rendered or logged.
 */
export function keyTestIdentity(
  config: Pick<LLMConfig, 'provider' | 'baseUrl' | 'model' | 'apiKey'>
): string {
  return JSON.stringify([config.provider, config.baseUrl ?? '', config.model, config.apiKey ?? ''])
}

/**
 * Send ONE minimal chat request through the provider's real adapter and
 * report what came back. Success is the first streamed token (or a clean
 * end of stream); the response is cut short there so a test costs a few
 * tokens. Non-2xx statuses and network faults reach us as LLMRequestError
 * from the shared stream plumbing and are classified, never dumped. A
 * provider that accepts the request and stays silent is aborted at
 * `timeoutMs` and reported as the timeout class. A same-origin base URL
 * (no key needed — the dev proxy injects one) tests the same way.
 */
export async function testLlmConnection(
  config: LLMConfig,
  now: () => number = Date.now,
  timeoutMs: number = KEY_TEST_TIMEOUT_MS
): Promise<KeyTestResult> {
  const started = now()
  // Exact match first (the cheap pass for the key we hold), then the
  // shape-based redactor: a provider that echoes a different key — an
  // older saved one, a gateway's own — must not reach the detail row raw.
  const redact = (text: string): string =>
    redactSecrets(config.apiKey ? text.split(config.apiKey).join(REDACTED) : text)
  const fail = (err: unknown): KeyTestFailure => ({
    ok: false,
    errorClass: classifyLlmError(err),
    detail: redact(err instanceof Error ? err.message : String(err)).slice(0, 300),
    at: now()
  })
  const ctl = new AbortController()
  const timer = setTimeout(
    () =>
      ctl.abort(
        new LLMRequestError(`LLM connection test timed out after ${Math.round(timeoutMs / 1000)}s`)
      ),
    timeoutMs
  )
  // The test must not re-ask an overloaded provider (retry lives inside the
  // adapter's withRetry only before the first item, so one attempt on every
  // permanent failure; a blip just fails the test, which is the honest answer).
  const testConfig: LLMConfig = { ...config, temperature: 0, maxOutputTokens: 16 }
  try {
    const adapter = createAdapter(testConfig)
    for await (const delta of adapter.chat({
      messages: [{ role: 'user', content: TEST_PROMPT }],
      temperature: 0,
      signal: ctl.signal
    })) {
      if (delta.type === 'text' || delta.type === 'done') {
        return { ok: true, model: config.model, latencyMs: Math.max(0, now() - started), at: now() }
      }
      if (delta.type === 'error') {
        // 2xx with an in-stream provider error (some gateways do this).
        return fail(new LLMRequestError(delta.message))
      }
    }
    // A stream that closed without saying anything still proves the endpoint
    // accepted the authenticated request.
    return { ok: true, model: config.model, latencyMs: Math.max(0, now() - started), at: now() }
  } catch (err) {
    // The deadline's abort reason is an LLMRequestError and must report as
    // the timeout verdict even when the transport hands back a plain
    // AbortError instead of the reason; anything else classifies as usual.
    if (ctl.signal.aborted && ctl.signal.reason instanceof LLMRequestError)
      return fail(ctl.signal.reason)
    return fail(err)
  } finally {
    clearTimeout(timer)
  }
}
