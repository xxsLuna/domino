/**
 * One sentence the user can act on, from a transport failure.
 *
 * English-only provider prose ("…obtain an API key from platform.openai.com…")
 * shown in a Korean app is what QA filed as unfriendly. The provider's own
 * text is kept as `detail` for the small secondary row; unknown strings pass
 * through untouched (app-level messages are already localized).
 */
export interface BannerError {
  message: string
  detail?: string
}

export function humanLlmError(
  raw: string,
  t: (key: string, params?: Record<string, string | number>) => string,
  status?: number
): BannerError {
  const timeout = /LLM request timed out after (\d+)s/.exec(raw)
  if (timeout) return { message: t('rt.errTimeout', { s: timeout[1] }) }
  const stall = /LLM stream stalled: no data for (\d+)s/.exec(raw)
  if (stall) return { message: t('rt.errStall', { s: stall[1] }) }
  const answerStall = /LLM answer stalled: provider stopped sending an answer for (\d+)s/.exec(raw)
  if (answerStall) return { message: t('rt.errAnswerStall', { s: answerStall[1] }) }
  if (/Failed to (execute 'fetch'|parse URL)/i.test(raw)) return { message: t('rt.errBadUrl') }
  if (
    /network error|Failed to fetch|NetworkError|ERR_(CONNECTION|NAME)_NOT_RESOLVED|ECONNREFUSED/i.test(
      raw
    )
  )
    return { message: t('rt.errNetwork') }
  if (/(^|\D)401(\D|$)/.test(raw) || /unauthorized|invalid api key|incorrect api key/i.test(raw))
    return { message: t('rt.errAuthKey') }
  if (/(^|\D)429(\D|$)/.test(raw) || /rate.?limit|too many requests/i.test(raw))
    return { message: t('rt.errRateLimited') }
  // The HTTP wrapper puts the status first ("LLM request failed: 503 …"), so
  // it is visible even when the caller could not carry the error object.
  const httpStatus = status ?? Number(/LLM request failed: (\d{3})\b/.exec(raw)?.[1])
  if (Number.isFinite(httpStatus) && httpStatus >= 500) {
    // The sentence promises no code; the code belongs to the detail line,
    // so it is written there even when the caller's raw text lost it.
    const shown = new RegExp(`\\b${httpStatus}\\b`).test(raw)
      ? raw
      : `HTTP ${httpStatus} — ${raw}`
    return { message: t('rt.errServer'), detail: shown }
  }
  if (/^LLM request failed:/.test(raw)) return { message: t('rt.errLlmGeneric'), detail: raw }
  return { message: raw }
}

/**
 * One localized sentence for a fetch that never got an answer, or null when
 * nothing here matches (the caller keeps its own generic wording).
 *
 * A transport TypeError ("Failed to fetch", Safari's "Load failed") is the
 * browser's whole story — shown verbatim it reads as a crash. What the user
 * needs is what was blocked and what to do: an http target from an https
 * page is the mixed-content block (needs an https address), a dead or
 * unreachable server is a connectivity problem. The raw message still goes
 * to the console as developer detail — never onto the banner.
 *
 * `env` is a test seam; live callers leave it out and get the real location
 * and connectivity.
 */
export function humanFetchError(
  err: unknown,
  target: string,
  t: (key: string, params?: Record<string, string | number>) => string,
  env?: { pageProtocol?: string; online?: boolean }
): string | null {
  const e = err as { name?: string; message?: string } | null
  const name = e?.name ?? ''
  const msg = e?.message ?? String(err)
  const pageProtocol =
    env?.pageProtocol ?? (typeof location === 'object' ? location.protocol : 'http:')
  const online = env?.online ?? (typeof navigator === 'object' ? navigator.onLine !== false : true)
  let targetProtocol = ''
  try {
    targetProtocol = new URL(target).protocol
  } catch {
    /* unparseable target: nothing scheme-specific to say */
  }
  if (name === 'TimeoutError' || /timeout|timed out/i.test(msg)) return t('net.timeout')
  if (!online) return t('net.offline')
  if (pageProtocol === 'https:' && targetProtocol === 'http:') return t('net.httpBlocked')
  // The shapes a blocked or unreachable fetch surfaces as across engines
  // (Chromium/Safari/WebView agree on the TypeError; relay aborts land here too).
  if (/Failed to fetch|Load failed|NetworkError|Network request failed/i.test(`${name} ${msg}`))
    return t('net.cannotConnect')
  if (/ERR_(NETWORK|INTERNET|NAME|ADDRESS|CONNECTION|SOCKET|PROXY)_/i.test(msg))
    return t('net.cannotConnect')
  return null
}
