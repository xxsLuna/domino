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
    return { message: t('rt.errServer', { status: httpStatus }), detail: raw }
  }
  if (/^LLM request failed:/.test(raw)) return { message: t('rt.errLlmGeneric'), detail: raw }
  return { message: raw }
}
