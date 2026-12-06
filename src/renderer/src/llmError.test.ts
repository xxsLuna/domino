import { describe, expect, it } from 'vitest'
import { LLMAnswerStallError } from '@core/llm/sse'
import { humanFetchError, humanLlmError } from './llmError'
import { MESSAGES } from './i18nMessages'

const t = (key: string, params?: Record<string, string | number>): string =>
  `${key}${params ? ` ${JSON.stringify(params)}` : ''}`

describe('humanLlmError', () => {
  it('turns a timeout into a translated sentence with the seconds', () => {
    expect(humanLlmError('LLM request timed out after 300s', t)).toEqual({
      message: 'rt.errTimeout {"s":"300"}'
    })
  })

  it('turns a stalled stream into a translated sentence with the seconds', () => {
    expect(humanLlmError('LLM stream stalled: no data for 90s', t)).toEqual({
      message: 'rt.errStall {"s":"90"}'
    })
  })

  it('names a provider that stopped sending an answer as its own failure', () => {
    const err = new LLMAnswerStallError(60_000)
    // The line a stall prints: the class, and the window length, and nothing
    // else — no payload text, no key, nothing that would need redacting.
    expect(err.message).toBe('LLM answer stalled: provider stopped sending an answer for 60s')
    expect(humanLlmError(err.message, t)).toEqual({ message: 'rt.errAnswerStall {"s":"60"}' })
  })

  it('carries the answer-stall sentence in every language, seconds and all', () => {
    for (const [lang, dict] of Object.entries(MESSAGES)) {
      expect(dict['rt.errAnswerStall'], lang).toContain('{s}')
      expect(dict['rt.errAnswerStall'].trim(), lang).not.toBe('')
    }
  })

  it('keeps a 5xx provider paragraph as the secondary detail', () => {
    // The status lives in the detail line, never in the user's sentence.
    expect(humanLlmError('LLM request failed: 503 Service Unavailable — upstream busy', t)).toEqual(
      {
        message: 'rt.errServer',
        detail: 'LLM request failed: 503 Service Unavailable — upstream busy'
      }
    )
  })

  it('uses the status carried by the error when the message lacks it', () => {
    const out = humanLlmError('LLM request failed: overloaded_error — Overloaded', t, 529)
    expect(out.message).toBe('rt.errServer')
    // The raw text lost its code, so the code is written into the detail line.
    expect(out.detail).toBe('HTTP 529 — LLM request failed: overloaded_error — Overloaded')
  })

  it('maps auth and rate limits without a detail row', () => {
    expect(humanLlmError('LLM request failed: 401 Unauthorized', t)).toEqual({
      message: 'rt.errAuthKey'
    })
    expect(humanLlmError('LLM request failed: 429 Too Many Requests', t)).toEqual({
      message: 'rt.errRateLimited'
    })
  })

  it('passes an already-localized app message through untouched', () => {
    expect(humanLlmError('이동할 화면을 찾지 못했습니다: x', t)).toEqual({
      message: '이동할 화면을 찾지 못했습니다: x'
    })
  })
})

describe('humanFetchError', () => {
  const koT = (key: string): string => MESSAGES.ko[key] ?? key
  it('maps a transport TypeError to the unreachable sentence, not its English words', () => {
    const err = new TypeError('Failed to fetch')
    expect(humanFetchError(err, 'http://dev.box:5173/app.domino', t, { online: true })).toBe(
      'net.cannotConnect'
    )
    // and it is a real translated sentence in the catalog (the whole point)
    expect(koT('net.cannotConnect')).toMatch(/연결/)
  })
  it('maps Safari/WebView shapes to the same sentence', () => {
    expect(humanFetchError(new Error('Load failed'), 'https://a.test', t, { online: true })).toBe(
      'net.cannotConnect'
    )
    expect(
      humanFetchError(new Error('net::ERR_INTERNET_DISCONNECTED'), 'https://a.test', t, {
        online: true
      })
    ).toBe('net.cannotConnect')
  })
  it('names the mixed-content block when the page is https and the target http', () => {
    expect(
      humanFetchError(new TypeError('Failed to fetch'), 'http://192.168.1.9/app.domino', t, {
        pageProtocol: 'https:',
        online: true
      })
    ).toBe('net.httpBlocked')
  })
  it('says offline first when the browser reports no connection', () => {
    expect(humanFetchError(new TypeError('Failed to fetch'), 'https://a.test', t, { online: false })).toBe(
      'net.offline'
    )
  })
  it('maps a timeout (AbortSignal.timeout) to the slow-server sentence', () => {
    const err = Object.assign(new Error('signal timed out'), { name: 'TimeoutError' })
    expect(humanFetchError(err, 'https://a.test', t, { online: true })).toBe('net.timeout')
  })
  it('returns null for anything it should not claim (caller keeps its own wording)', () => {
    expect(humanFetchError(new Error('HTTP 418'), 'https://a.test', t, { online: true })).toBeNull()
  })
})
