import { afterEach, describe, expect, it } from 'vitest'
import { setHttpFetch } from '../net'
import { classifyLlmError, keyFormat, keyTestIdentity, testCooldownBlocked, testLlmConnection } from './connectionTest'
import { LLMRequestError } from './retry'
import { LLMAnswerStallError, LLMStallError } from './sse'
import type { LLMConfig } from './types'

const CFG: LLMConfig = {
  provider: 'chat_completions',
  model: 'gpt-4o-mini',
  apiKey: 'sk-secret-value',
  baseUrl: 'https://llm.test/v1'
}

afterEach(() => {
  setHttpFetch((input, init) => globalThis.fetch(input, init))
})

describe('keyFormat', () => {
  it('reads an absent or blank value as none', () => {
    expect(keyFormat(undefined)).toBe('none')
    expect(keyFormat('')).toBe('none')
    expect(keyFormat('   \n')).toBe('none')
  })

  it('flags values that cannot work as typed', () => {
    expect(keyFormat('sk- secret')).toBe('invalid') // paste picked up a space
    expect(keyFormat('sk-secret\n')).toBe('invalid') // …or a newline
    expect(keyFormat('short')).toBe('invalid') // too short for any provider
    expect(keyFormat('sk-한글키-value')).toBe('invalid') // not a key charset
  })

  it('accepts a well-formed stored value', () => {
    expect(keyFormat('sk-abcdefghijklmnop')).toBe('registered')
    expect(keyFormat('gsk_key_with_underscore99')).toBe('registered')
  })
})

describe('classifyLlmError', () => {
  const err = (message: string, status?: number) => new LLMRequestError(message, { status })

  it('names auth failures first', () => {
    expect(classifyLlmError(err('LLM request failed: 401 Unauthorized', 401))).toBe('auth')
    expect(classifyLlmError(err('403 — access denied', 403))).toBe('auth')
    expect(classifyLlmError(err('Incorrect API key provided'))).toBe('auth')
  })

  it('names model failures by status or by the message', () => {
    expect(classifyLlmError(err('404 Not Found', 404))).toBe('model')
    expect(
      classifyLlmError(err('400 — The model `gpt-4o-mini-x` does not exist', 400))
    ).toBe('model')
    expect(classifyLlmError(err('400 — model: claude-x not found', 400))).toBe('model')
  })

  it('names rate limits, servers, timeouts and networks', () => {
    expect(classifyLlmError(err('429 Too Many Requests', 429))).toBe('rate_limit')
    expect(classifyLlmError(err('quota exceeded for this project'))).toBe('rate_limit')
    expect(classifyLlmError(err('503 Service Unavailable', 503))).toBe('server')
    expect(classifyLlmError(err('LLM request timed out after 300s'))).toBe('timeout')
    expect(classifyLlmError(new LLMStallError(90_000))).toBe('timeout')
    // The answer (payload) stall subclasses LLMStallError, so every surface
    // that already handles a stall handles the keep-alive-only variant.
    expect(classifyLlmError(new LLMAnswerStallError(60_000))).toBe('timeout')
    expect(classifyLlmError(err('LLM request failed: network error — Failed to fetch'))).toBe(
      'network'
    )
  })

  it('keeps anything else in the unknown class', () => {
    expect(classifyLlmError(new Error('something odd'))).toBe('unknown')
  })
})

describe('testLlmConnection', () => {
  function stubFetch(handle: (body: unknown) => Response) {
    const seen: Array<{ body: unknown; headers: Record<string, string> }> = []
    let calls = 0
    setHttpFetch(async (_input, init) => {
      calls++
      seen.push({
        body: JSON.parse(String(init?.body)),
        headers: Object.fromEntries(new Headers(init?.headers).entries())
      })
      return handle(seen[seen.length - 1].body)
    })
    return { seen, calls: () => calls }
  }

  it('sends one minimal authenticated request and succeeds on the first token', async () => {
    const stub = stubFetch(() => {
      const sse =
        'data: {"choices":[{"delta":{"content":"ok"}}]}\n\n' +
        'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n'
      return new Response(sse, { status: 200 })
    })
    let clock = 1_000
    const res = await testLlmConnection(CFG, () => clock++)
    expect(stub.calls()).toBe(1)
    const sent = stub.seen[0]
    expect(sent.headers.authorization).toBe('Bearer sk-secret-value')
    const body = sent.body as { model: string; messages: unknown[]; temperature: number }
    expect(body.model).toBe('gpt-4o-mini')
    expect(body.messages).toHaveLength(1)
    expect(body.temperature).toBe(0)
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.model).toBe('gpt-4o-mini')
      expect(res.latencyMs).toBe(1)
      expect(res.at).toBe(1_002)
    }
  })

  it('classifies a 401 as auth and keeps the key out of the detail', async () => {
    const stub = stubFetch(
      () =>
        new Response('{"error":{"message":"Incorrect API key provided: sk-secret-value"}}', {
          status: 401
        })
    )
    const res = await testLlmConnection(CFG)
    expect(stub.calls()).toBe(1)
    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.errorClass).toBe('auth')
      expect(res.detail).toContain('401')
      expect(res.detail).not.toContain('sk-secret-value')
      expect(res.detail).toContain('[key]')
    }
  })

  it('classifies an unknown model as model', async () => {
    stubFetch(
      () =>
        new Response('{"error":{"message":"The model `gpt-9000` does not exist"}}', {
          status: 404
        })
    )
    const res = await testLlmConnection({ ...CFG, model: 'gpt-9000' })
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.errorClass).toBe('model')
  })

  it('classifies a transport failure as network', async () => {
    setHttpFetch(() => Promise.reject(new TypeError('Failed to fetch')))
    const res = await testLlmConnection(CFG)
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.errorClass).toBe('network')
  })

  it('reports an in-stream provider error as a failure, not a success', async () => {
    stubFetch(
      () =>
        new Response('data: {"error":{"message":"quota exhausted"}}\n\n', {
          status: 200
        })
    )
    const res = await testLlmConnection(CFG)
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.errorClass).toBe('rate_limit')
  })

  it('aborts a silent provider at the deadline and reports timeout', async () => {
    // A server that accepts the request and never answers: fetch settles only
    // when the test's own deadline aborts it.
    setHttpFetch(
      () =>
        new Promise<Response>(() => {
          /* never resolves; the abort race in openStream releases the caller */
        })
    )
    const res = await testLlmConnection(CFG, Date.now, 150)
    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.errorClass).toBe('timeout')
      expect(res.detail).toContain('timed out')
      expect(res.detail).not.toContain('sk-secret-value')
    }
  })

  it('redacts the key even when the provider echoes it back in full', async () => {
    stubFetch(
      () =>
        new Response(
          '{"error":{"message":"API key sk-secret-value from header Authorization: Bearer sk-secret-value has no access to model gpt-4o-mini"}}',
          { status: 403 }
        )
    )
    const res = await testLlmConnection(CFG)
    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.errorClass).toBe('auth')
      expect(res.detail).not.toContain('sk-secret-value')
      expect(res.detail.match(/\[key\]/g)).toHaveLength(2)
    }
  })
})

describe('connection test anti-hammers', () => {
  it('ignores a press inside the cooldown after a finished run', () => {
    expect(testCooldownBlocked(0, 5_000)).toBe(false) // nothing has run yet
    expect(testCooldownBlocked(5_000, 5_400)).toBe(true) // second tap of a double-tap
    expect(testCooldownBlocked(5_000, 5_999)).toBe(true) // still inside the window
    expect(testCooldownBlocked(5_000, 6_000)).toBe(false) // a fresh intent
  })

  it('ties a verdict to the exact config it was earned against', () => {
    expect(keyTestIdentity(CFG)).toBe(keyTestIdentity({ ...CFG }))
    expect(keyTestIdentity({ ...CFG, apiKey: 'sk-other-value' })).not.toBe(keyTestIdentity(CFG))
    expect(keyTestIdentity({ ...CFG, model: 'gpt-4o' })).not.toBe(keyTestIdentity(CFG))
    expect(keyTestIdentity({ ...CFG, baseUrl: 'https://other.test/v1' })).not.toBe(
      keyTestIdentity(CFG)
    )
    expect(keyTestIdentity({ ...CFG, provider: 'anthropic' })).not.toBe(keyTestIdentity(CFG))
  })
})
