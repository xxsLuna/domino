import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  httpFetch,
  setHttpFetch,
  setStreamTransport,
  type StreamRequest,
  type StreamTransport
} from '../net'
import { LLMRequestError } from './retry'
import { LLMAnswerStallError, LLMStallError, openStream, sseData } from './sse'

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

/**
 * A body that sends `first`, then one chunk from `keepAlives` every `gapMs`,
 * then stays readable but silent forever — a provider whose answer died while
 * its connection stayed warm.
 */
function keepAliving(first: string, keepAlives: string[], gapMs: number): Response {
  const enc = new TextEncoder()
  let n = 0
  let gone = false
  return new Response(
    new ReadableStream<Uint8Array>({
      pull(c) {
        return new Promise<void>((resolve) => {
          setTimeout(() => {
            if (gone) return resolve()
            if (n < keepAlives.length) c.enqueue(enc.encode(keepAlives[n++]))
            else c.close()
            resolve()
          }, gapMs)
        })
      },
      start(c) {
        c.enqueue(enc.encode(first))
      },
      cancel() {
        gone = true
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

  it('fails at the payload window when only comments follow the last payload', async () => {
    // Keep-alive comments every 10 ms for 400 ms: the byte window (5 s) is
    // never close to firing, so a stream that stops delivering answers must
    // die at the payload window, not when the byte/hard timers expire.
    const comments = Array.from({ length: 40 }, (_, i) => `: ping ${i}\n\n`)
    const res = keepAliving('data: first\n\n', comments, 10)
    const err = await drain(sseData(res, { idleMs: 5_000, payloadIdleMs: 100 })).catch(
      (e: unknown) => e
    )
    expect(err).toBeInstanceOf(LLMAnswerStallError)
    expect(err).toBeInstanceOf(LLMStallError) // same shape: existing surfaces classify it
    expect((err as Error).message).toMatch(/LLM answer stalled: provider stopped sending an answer/)
  })

  it('does not count SSE ping/keepalive events as answer progress', async () => {
    // Anthropic pings and Responses-API keepalives ride in on data: lines —
    // socket traffic, not an answer. A stream of nothing else must still fail.
    const pings = Array.from({ length: 40 }, (_, i) =>
      i % 2 ? 'data: {"type":"ping"}\n\n' : 'data: {"type":"keepalive","sequence_number":1}\n\n'
    )
    const res = keepAliving('data: {"type":"message_start"}\n\n', pings, 10)
    const err = await drain(sseData(res, { idleMs: 5_000, payloadIdleMs: 100 })).catch(
      (e: unknown) => e
    )
    expect(err).toBeInstanceOf(LLMAnswerStallError)
  })

  it('streams normally when answer gaps stay under the payload window', async () => {
    // Payloads every other chunk with comments between, all well inside both
    // windows: the watchdog must stay invisible to a healthy stream.
    const chunks = Array.from({ length: 12 }, (_, i) =>
      i % 2 ? ': ping\n\n' : `data: {"x":${i}}\n\n`
    )
    const res = keepAliving('', chunks, 10)
    expect(await drain(sseData(res, { idleMs: 5_000, payloadIdleMs: 250 }))).toEqual(
      Array.from({ length: 6 }, (_, i) => `{"x":${i * 2}}`)
    )
  })

  it('a stream that stops entirely still fails on the byte window', async () => {
    // The payload watchdog (60 s here) must not preempt the byte idle timer
    // (30 ms): total silence keeps its own error, not the answer-stall one.
    const err = await drain(
      sseData(stalled('data: first\n'), { idleMs: 30, payloadIdleMs: 60_000 })
    ).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(LLMStallError)
    expect(err).not.toBeInstanceOf(LLMAnswerStallError)
    expect((err as Error).message).toMatch(/LLM stream stalled: no data for/)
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
