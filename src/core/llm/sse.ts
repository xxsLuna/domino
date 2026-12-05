/**
 * Minimal SSE (text/event-stream) reader over fetch responses, plus the
 * guarded request that opens one. The body is watched by two independent
 * silence guards: a byte window (no bytes at all) and a payload window (no
 * answer delivered even though keep-alives keep the bytes coming). Whichever
 * runs out first aborts the stream.
 */

import { httpFetch, httpStream, readTextCapped } from '../net'
import { LLMRequestError, abortReason, parseRetryAfter } from './retry'
import { LLM_IDLE_TIMEOUT_MS, LLM_PAYLOAD_IDLE_TIMEOUT_MS, LLM_TIMEOUT_MS } from './types'

/** A single SSE line beyond this is pathological — stop buffering it. */
const MAX_LINE_CHARS = 1_000_000

/** Statuses that must not carry a body (Response construction rejects one). */
const NULL_BODY_STATUS = new Set([101, 204, 205, 304])

/** Raised when a request goes silent for longer than the idle window. */
export class LLMStallError extends Error {
  constructor(
    idleMs: number,
    message = `LLM stream stalled: no data for ${Math.round(idleMs / 1000)}s`
  ) {
    super(message)
    this.name = 'LLMStallError'
  }
}

/**
 * Raised when the provider stopped sending an ANSWER: keep-alive comments,
 * blank lines and ping events keep the socket (and the byte idle window)
 * alive, but no data: payload reached the consumer for the whole payload
 * window. A stall the byte timers cannot see. It subclasses LLMStallError so
 * every existing failure surface (banner, connection-test class) treats it
 * as a timeout; its name and message distinguish it as the payload stall.
 */
export class LLMAnswerStallError extends LLMStallError {
  constructor(idleMs: number) {
    super(
      idleMs,
      `LLM answer stalled: provider stopped sending an answer for ${Math.round(idleMs / 1000)}s`
    )
    this.name = 'LLMAnswerStallError'
  }
}

export interface StreamGuard {
  /** Caller cancellation and the timeouts in one signal. */
  signal: AbortSignal
  /** Silence window for the body (see sseData). */
  idleMs: number
  /**
   * Answer-payload window handed to sseData (see LLM_PAYLOAD_IDLE_TIMEOUT_MS);
   * non-finite = the window is off for this stream.
   */
  payloadIdleMs: number
  /** Drop the timers and the caller-signal listener once the stream is done. */
  release(): void
}

export interface OpenStreamOptions {
  signal?: AbortSignal
  idleMs?: number
  timeoutMs?: number
  /** Answer-payload window for the body (default LLM_PAYLOAD_IDLE_TIMEOUT_MS). */
  payloadIdleMs?: number
}

/**
 * Settle with `promise`, or reject as soon as `signal` aborts — transports
 * that ignore the signal (a stubbed fetch, an IPC bridge mid-handshake)
 * still release the caller promptly.
 */
function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(abortReason(signal))
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(abortReason(signal))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (v) => {
        signal.removeEventListener('abort', onAbort)
        resolve(v)
      },
      (e) => {
        signal.removeEventListener('abort', onAbort)
        reject(e)
      }
    )
  })
}

/**
 * POST a streaming request and return its successful response.
 *
 * One controller carries every way the request can end early: the caller's
 * signal (abort reason passed through), the hard cap (LLM_TIMEOUT_MS for the
 * whole stream) and the idle window while waiting for headers. A non-2xx
 * status becomes an LLMRequestError (retryable per RETRYABLE_STATUS, with
 * the provider's retry-after hint); a network failure becomes a retryable
 * one. The caller must `release()` the guard when it stops reading.
 */
export async function openStream(
  url: string,
  init: { headers: Record<string, string>; body: string },
  opts: OpenStreamOptions = {}
): Promise<{ res: Response; guard: StreamGuard }> {
  const idleMs = opts.idleMs ?? LLM_IDLE_TIMEOUT_MS
  const timeoutMs = opts.timeoutMs ?? LLM_TIMEOUT_MS
  const ctl = new AbortController()
  const caller = opts.signal
  const onCallerAbort = (): void => ctl.abort(abortReason(caller!))
  if (caller?.aborted) throw abortReason(caller)
  caller?.addEventListener('abort', onCallerAbort, { once: true })
  const hardTimer = setTimeout(
    () =>
      ctl.abort(
        new LLMRequestError(`LLM request timed out after ${Math.round(timeoutMs / 1000)}s`)
      ),
    timeoutMs
  )
  const guard: StreamGuard = {
    signal: ctl.signal,
    idleMs,
    payloadIdleMs: opts.payloadIdleMs ?? LLM_PAYLOAD_IDLE_TIMEOUT_MS,
    release: () => {
      clearTimeout(hardTimer)
      caller?.removeEventListener('abort', onCallerAbort)
    }
  }

  const headerTimer = setTimeout(() => ctl.abort(new LLMStallError(idleMs)), idleMs)
  let res: Response
  try {
    // Where a native streaming transport is installed (Android: CapacitorHttp's
    // patched fetch buffers the whole body, so SSE would never stream), the
    // stream opens over the shell's own connection instead of fetch. The head
    // carries the status; a failed status arrives as a non-2xx head plus a
    // body that errors with the provider's own detail. The transport watches
    // ctl.signal, so caller cancellation and both timeouts reach the socket
    // exactly as they would through fetch's signal.
    const stream = httpStream(
      url,
      { method: 'POST', headers: init.headers, body: init.body, idleMs, timeoutMs },
      ctl.signal
    )
    if (stream) {
      const head = await raceAbort(stream.head, ctl.signal)
      if (head.status < 200 || head.status >= 300) {
        let detail: string
        try {
          detail = await readTextCapped(new Response(stream.body), 8_192)
        } catch (err) {
          detail = err instanceof Error ? err.message : String(err)
        }
        guard.release()
        throw new LLMRequestError(
          `LLM request failed: ${errorText(head.status, head.statusText, detail)}`,
          { status: head.status, retryAfterMs: parseRetryAfter(new Headers(head.headers)) }
        )
      }
      res = new Response(NULL_BODY_STATUS.has(head.status) ? null : stream.body, {
        status: head.status,
        statusText: head.statusText,
        headers: head.headers
      })
    } else {
      res = await raceAbort(
        httpFetch(url, {
          method: 'POST',
          headers: init.headers,
          body: init.body,
          signal: ctl.signal
        }),
        ctl.signal
      )
    }
  } catch (err) {
    guard.release()
    if (err instanceof LLMRequestError) throw err // a failed status, already shaped
    if (ctl.signal.aborted) throw abortReason(ctl.signal)
    const msg = err instanceof Error ? err.message : String(err)
    throw new LLMRequestError(`LLM request failed: network error — ${msg}`, { retryable: true })
  } finally {
    clearTimeout(headerTimer)
  }
  if (!res.ok) {
    const retryAfterMs = parseRetryAfter(res.headers)
    let detail: string
    try {
      detail = await readError(res)
    } finally {
      guard.release()
    }
    throw new LLMRequestError(`LLM request failed: ${detail}`, { status: res.status, retryAfterMs })
  }
  return { res, guard }
}

/**
 * One body read that gives up after `idleMs` of silence or when `signal`
 * aborts. The pending read is left to the reader's cancel in sseData's
 * cleanup; its eventual settlement is swallowed here.
 */
function readWithin(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  idleMs: number,
  signal: AbortSignal | undefined
): Promise<ReadableStreamReadResult<Uint8Array>> {
  if (signal?.aborted) return Promise.reject(abortReason(signal))
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(abortReason(signal!))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      reject(new LLMStallError(idleMs))
    }, idleMs)
    signal?.addEventListener('abort', onAbort, { once: true })
    reader.read().then(
      (r) => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        resolve(r)
      },
      (e) => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        reject(e)
      }
    )
  })
}

export interface SseOptions {
  /** Fail when no bytes arrive for this long (default LLM_IDLE_TIMEOUT_MS). */
  idleMs?: number
  /**
   * Fail when no answer PAYLOAD is delivered to the consumer for this long
   * (default LLM_PAYLOAD_IDLE_TIMEOUT_MS), even if keep-alives keep the byte
   * window satisfied. The two are independent guards; whichever window runs
   * out first aborts the stream. Non-finite or non-positive turns the
   * watchdog off for this stream entirely.
   */
  payloadIdleMs?: number
  /** Stop reading as soon as this aborts (its reason is thrown). */
  signal?: AbortSignal
}

function* dataLines(lines: string[]): Generator<string> {
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('data:')) continue
    const payload = trimmed.slice(5).trim()
    if (!payload || payload === '[DONE]') continue
    yield payload
  }
}

/**
 * Whether one delivered payload proves the provider is ANSWERING. SSE
 * keep-alive events ride in on data: lines like real events (Anthropic's
 * `{"type":"ping"}`, the Responses API's `{"type":"keepalive"}`), but they
 * only prove the socket is open — like comment and blank lines they must not
 * reset the payload window. Unparseable payloads count: the adapters skip
 * them anyway, and the stream should not die over one malformed line.
 */
function isAnswerPayload(payload: string): boolean {
  try {
    const type = (JSON.parse(payload) as { type?: unknown }).type
    return type !== 'ping' && type !== 'keepalive'
  } catch {
    return true
  }
}

/**
 * A payload-window deadline: rejects as an LLMAnswerStallError after `ms` of
 * no answer payload, `cancel()` stops it. Raced against the body read — a
 * lost read settles into the race's handlers, and the cleanup in sseData
 * cancels the still-pending read exactly as the byte-stall path does.
 */
function answerDeadline(ms: number): { promise: Promise<never>; cancel(): void } {
  let cancel = (): void => {}
  const promise = new Promise<never>((_, reject) => {
    const timer = setTimeout(() => reject(new LLMAnswerStallError(ms)), ms)
    cancel = (): void => clearTimeout(timer)
  })
  return { promise, cancel: () => cancel() }
}

export async function* sseData(res: Response, opts: SseOptions = {}): AsyncGenerator<string> {
  const reader = res.body?.getReader()
  if (!reader) throw new Error('response has no body')
  const idleMs = opts.idleMs ?? LLM_IDLE_TIMEOUT_MS
  const payloadIdle = opts.payloadIdleMs ?? LLM_PAYLOAD_IDLE_TIMEOUT_MS
  // A non-finite or non-positive window turns the watchdog off for this
  // stream: the shape is one where a payload-silent provider is honest (see
  // canStreamPayloadSilent), and the byte window + hard cap stay the guard.
  const payloadWindow = Number.isFinite(payloadIdle) && payloadIdle > 0 ? payloadIdle : 0
  const signal = opts.signal
  const decoder = new TextDecoder()
  let buffer = ''
  // The answer-progress clock, started when body reading starts: a provider
  // that sends headers and then only pings never began an answer, and that is
  // the same stall as one that answered 146 chunks and then went quiet.
  let lastPayloadAt = Date.now()
  try {
    for (;;) {
      const quietFor = Date.now() - lastPayloadAt
      if (payloadWindow > 0 && quietFor >= payloadWindow)
        throw new LLMAnswerStallError(payloadWindow)
      const deadline =
        payloadWindow > 0 ? answerDeadline(payloadWindow - quietFor) : undefined
      let chunk: ReadableStreamReadResult<Uint8Array>
      try {
        const read = readWithin(reader, idleMs, signal)
        chunk = deadline ? await Promise.race([read, deadline.promise]) : await read
      } catch (err) {
        if (signal?.aborted) throw abortReason(signal)
        if (err instanceof LLMStallError) throw err
        // The connection dropped mid-body. Retryable only while no delta has
        // reached the consumer — withRetry decides.
        const msg = err instanceof Error ? err.message : String(err)
        throw new LLMRequestError(`LLM stream interrupted: ${msg}`, { retryable: true })
      } finally {
        deadline?.cancel()
      }
      if (chunk.done) break
      buffer += decoder.decode(chunk.value, { stream: true })
      if (buffer.length > MAX_LINE_CHARS && !buffer.includes('\n')) {
        throw new Error('SSE stream sent an oversized line')
      }
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      for (const payload of dataLines(lines)) {
        if (isAnswerPayload(payload)) lastPayloadAt = Date.now()
        yield payload
      }
    }
    // A final event without a trailing newline is still an event.
    buffer += decoder.decode()
    if (buffer) {
      for (const payload of dataLines([buffer])) {
        if (isAnswerPayload(payload)) lastPayloadAt = Date.now()
        yield payload
      }
    }
  } finally {
    // If the consumer stops early (superseded turn), cancel so the HTTP
    // connection closes instead of downloading into the void; a no-op when
    // the stream already ended.
    await reader.cancel().catch(() => {})
    try {
      reader.releaseLock()
    } catch {
      /* a read is still pending on an older runtime — the cancel above ends it */
    }
  }
}

/** Read an error body with a size cap — it ends up in a user-facing message. */
export async function readError(res: Response): Promise<string> {
  let raw = ''
  try {
    raw = await readTextCapped(res, 8_192)
  } catch {
    /* ignore */
  }
  return errorText(res.status, res.statusText, raw)
}

/**
 * A provider failure as the user reads it: the status line plus the error
 * message the body carries (JSON `error.message` or the raw text), capped.
 * Shared by the fetch path (body read here) and the native stream path (the
 * body arrives pre-rejected, carrying this same detail).
 */
export function errorText(status: number, statusText: string, raw: string): string {
  let detail = raw
  try {
    const parsed = JSON.parse(detail) as { error?: { message?: string } }
    detail = parsed.error?.message ?? raw
  } catch {
    /* keep raw */
  }
  return `${status} ${statusText}${detail ? ` — ${detail.slice(0, 500)}` : ''}`
}
