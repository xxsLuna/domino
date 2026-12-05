import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  httpFetch,
  setHttpFetch,
  setStreamTransport,
  type StreamRequest,
  type StreamTransport
} from '../net'
import { LLMRequestError } from './retry'
import { LLMStallError, openStream, sseData } from './sse'

/** A body that sends `first` and then goes silent forever. */
function stalled(first: string): Response {
  const enc = new TextEncoder()
  return new Response(
    new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(enc.encode(first))
      }
    }),
    { status: 200 }
  )
}

async function drain(it: AsyncIterable<string>): Promise<string[]> {
  const out: string[] = []
  for await (const s of it) out.push(s)
  return out
}

afterEach(() => {
  setHttpFetch((input, init) => globalThis.fetch(input, init))
  setStreamTransport(null)
})

describe('sseData', () => {
  it('yields data payloads, skipping [DONE] and other fields', async () => {
    const res = new Response('event: a\ndata: {"x":1}\n\ndata: [DONE]\n\n')
    expect(await drain(sseData(res))).toEqual(['{"x":1}'])
  })

  it('keeps a final event that lacks a trailing newline', async () => {
    expect(await drain(sseData(new Response('data: one\ndata: two')))).toEqual(['one', 'two'])
  })

  it('fails a stream that goes silent past the idle window', async () => {
    const out: string[] = []
    await expect(async () => {
      for await (const s of sseData(stalled('data: first\n'), { idleMs: 30 })) out.push(s)
    }).rejects.toBeInstanceOf(LLMStallError)
    expect(out).toEqual(['first'])
  })

  it('stops promptly on abort with the abort reason', async () => {
    const ctl = new AbortController()
    setTimeout(() => ctl.abort(new Error('superseded')), 10)
    await expect(drain(sseData(stalled('data: a\n'), { signal: ctl.signal }))).rejects.toThrow(
      'superseded'
    )
  })

  it('turns a dropped connection into a retryable error', async () => {
    const res = new Response(
      new ReadableStream<Uint8Array>({
        pull(c) {
          c.error(new TypeError('socket hang up'))
        }
      })
    )
    const err = await drain(sseData(res)).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(LLMRequestError)
    expect((err as LLMRequestError).retryable).toBe(true)
  })
})

describe('openStream', () => {
  const INIT = { headers: {}, body: '{}' }

  it('maps a network failure to a retryable error', async () => {
    setHttpFetch(() => Promise.reject(new TypeError('Failed to fetch')))
    const err = await openStream('https://llm.test/x', INIT).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(LLMRequestError)
    expect((err as LLMRequestError).retryable).toBe(true)
  })

  it('maps a status to an error carrying the retry-after hint', async () => {
    setHttpFetch(
      async () => new Response('slow down', { status: 429, headers: { 'retry-after': '2' } })
    )
    const err = (await openStream('https://llm.test/x', INIT).catch(
      (e: unknown) => e
    )) as LLMRequestError
    expect(err.status).toBe(429)
    expect(err.retryable).toBe(true)
    expect(err.retryAfterMs).toBe(2_000)
    expect(err.message).toMatch(/^LLM request failed: 429/)
  })

  it('carries a caller-shortened idle window to the body reader (background builds)', async () => {
    setHttpFetch(async () => stalled('data: a\n'))
    const { res, guard } = await openStream('https://llm.test/x', INIT, { idleMs: 40 })
    expect(guard.idleMs).toBe(40)
    await expect(
      drain(sseData(res, { idleMs: guard.idleMs, signal: guard.signal }))
    ).rejects.toBeInstanceOf(LLMStallError)
    guard.release()
  })

  it('a shortened hard cap aborts a request that never answers', async () => {
    setHttpFetch(() => new Promise<Response>(() => {}))
    const err = (await openStream('https://llm.test/x', INIT, {
      timeoutMs: 50,
      idleMs: 60_000
    }).catch((e: unknown) => e)) as LLMRequestError
    expect(err).toBeInstanceOf(LLMRequestError)
    expect(err.message).toMatch(/timed out after/)
  })

  it('fails when no response headers arrive within the idle window', async () => {
    setHttpFetch(() => new Promise<Response>(() => {}))
    await expect(openStream('https://llm.test/x', INIT, { idleMs: 20 })).rejects.toBeInstanceOf(
      LLMStallError
    )
  })

  it('enforces the hard cap on the whole stream', async () => {
    setHttpFetch(async () => stalled('data: a\n'))
    const { res, guard } = await openStream('https://llm.test/x', INIT, { timeoutMs: 20 })
    try {
      await expect(drain(sseData(res, { signal: guard.signal }))).rejects.toThrow(/timed out/)
    } finally {
      guard.release()
    }
  })
})

describe('openStream over a native stream transport', () => {
  const INIT = { headers: { authorization: 'Bearer k' }, body: '{}' }

  /** A transport standing in for the Android plugin adapter. */
  function installed(
    head: Promise<{ status: number; statusText: string; headers: Record<string, string> }>,
    body: ReadableStream<Uint8Array>,
    seen: StreamRequest[] = []
  ): StreamTransport {
    return (_url, req) => {
      seen.push(req)
      return { head, body }
    }
  }

  const encoder = new TextEncoder()
  function streamOf(chunks: string[]): ReadableStream<Uint8Array> {
    return new ReadableStream<Uint8Array>({
      start(c) {
        for (const chunk of chunks) c.enqueue(encoder.encode(chunk))
        c.close()
      }
    })
  }

  it('routes the streamed request through the transport, never fetch', async () => {
    const seen: StreamRequest[] = []
    setStreamTransport(
      installed(
        Promise.resolve({ status: 200, statusText: 'OK', headers: {} }),
        streamOf(['data: {"a":1}\n\n', 'data: [DONE]\n\n']),
        seen
      )
    )
    const fetchImpl = vi.fn(() => Promise.reject(new Error('fetch must not be used')))
    setHttpFetch(fetchImpl)
    const { res, guard } = await openStream('https://llm.test/x', INIT, { idleMs: 5_000 })
    try {
      expect(res.ok).toBe(true)
      expect(await drain(sseData(res, { idleMs: guard.idleMs, signal: guard.signal }))).toEqual([
        '{"a":1}'
      ])
    } finally {
      guard.release()
    }
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(seen[0]).toEqual({
      method: 'POST',
      headers: { authorization: 'Bearer k' },
      body: '{}',
      idleMs: 5_000,
      timeoutMs: 300_000
    })
  })

  it('fails fast on a non-2xx head, carrying the provider detail and retry hint', async () => {
    // The native contract: the head settles with the failed status and the
    // body errors with the provider's own (capped) detail — no chunks.
    const errored = new ReadableStream<Uint8Array>({
      start(c) {
        c.error(new TypeError('{"error":{"message":"no quota"}}'))
      }
    })
    setStreamTransport(
      installed(
        Promise.resolve({
          status: 429,
          statusText: 'Too Many Requests',
          headers: { 'retry-after': '2' }
        }),
        errored
      )
    )
    setHttpFetch(() => Promise.reject(new Error('fetch must not be used')))
    const err = (await openStream('https://llm.test/x', INIT).catch(
      (e: unknown) => e
    )) as LLMRequestError
    expect(err).toBeInstanceOf(LLMRequestError)
    expect(err.status).toBe(429)
    expect(err.retryAfterMs).toBe(2_000)
    expect(err.message).toMatch(/^LLM request failed: 429 Too Many Requests — no quota$/)
  })

  it('maps a transport failure to a retryable network error', async () => {
    setStreamTransport(installed(Promise.reject(new TypeError('connection failed')), streamOf([])))
    const err = await openStream('https://llm.test/x', INIT).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(LLMRequestError)
    expect((err as LLMRequestError).retryable).toBe(true)
  })

  it('leaves non-streaming fetch traffic untouched', async () => {
    setStreamTransport(
      installed(Promise.resolve({ status: 200, statusText: 'OK', headers: {} }), streamOf([]))
    )
    const impl = vi.fn().mockResolvedValue(new Response('plain'))
    setHttpFetch(impl)
    expect(await (await httpFetch('https://api.test/feed')).text()).toBe('plain')
    expect(impl).toHaveBeenCalledOnce()
  })
})
