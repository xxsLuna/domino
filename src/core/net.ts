/**
 * The fetch behind every outbound call: LLM providers, the app's [api]
 * backend, the login endpoint and remote .domino files.
 *
 * Browsers enforce CORS, so the web build keeps the platform fetch (plus its
 * dev proxy for providers that ignore preflights). A desktop app shouldn't
 * depend on a provider answering CORS preflights, so the Electron shell swaps
 * in a fetch that runs in its main process (see `bridgedFetch`).
 */

let impl: typeof fetch = (input, init) => globalThis.fetch(input, init)

export const httpFetch: typeof fetch = (input, init) => impl(input, init)

export function setHttpFetch(next: typeof fetch): void {
  impl = next
}

/** A request as it crosses the shell boundary (plain, cloneable data). */
export interface NetRequest {
  method: string
  headers: Array<[string, string]>
  body?: string
  /**
   * Redirect mode, carried so a guarded fetch can validate each hop itself:
   * `'manual'` means the caller follows redirects (and re-checks every target),
   * so the shell must hand it the 3xx instead of chasing it.
   */
  redirect?: RequestRedirect
}

/** Response events streamed back for one request, in order. */
export type NetEvent =
  | { type: 'head'; status: number; statusText: string; headers: Array<[string, string]> }
  | { type: 'chunk'; text: string }
  | { type: 'end' }
  | { type: 'error'; message: string }

/**
 * Fire one request and receive its events. Returns an optional cancel function
 * the caller can invoke (via AbortSignal) to stop the remote fetch early.
 */
export type NetTransport = (
  url: string,
  req: NetRequest,
  onEvent: (e: NetEvent) => void
) => void | (() => void)

const NULL_BODY_STATUS = new Set([101, 204, 205, 304])

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('The operation was aborted.', 'AbortError')
}

/**
 * Read a response body as text, stopping at `maxChars` and cancelling the
 * stream so a huge or endless body can't exhaust memory. Results of length
 * >= maxChars were truncated.
 */
export async function readTextCapped(res: Response, maxChars: number): Promise<string> {
  if (!res.body) return ''
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let out = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      out += decoder.decode(value, { stream: true })
      if (out.length >= maxChars) {
        await reader.cancel().catch(() => {})
        return `${out.slice(0, maxChars)}\n…[response truncated]`
      }
    }
    return out + decoder.decode()
  } finally {
    reader.releaseLock()
  }
}

/* ------------------------- native stream transport ------------------------- */

/** The start of a streamed response: enough to fail fast on a non-2xx. */
export interface StreamHead {
  status: number
  statusText: string
  headers: Record<string, string>
}

/**
 * One streamed response in flight: `head` settles as soon as status and
 * headers are known, `body` fills as bytes arrive. The transport owns
 * cancellation through the signal it was given (same contract as
 * NetTransport's cancel function).
 */
export interface StreamHandle {
  head: Promise<StreamHead>
  body: ReadableStream<Uint8Array>
}

export interface StreamRequest {
  method: string
  headers: Record<string, string>
  body?: string
  /** Silence ceiling the transport should enforce on the socket itself. */
  idleMs?: number
  /** Hard window for the whole stream; the transport keeps its own backstop. */
  timeoutMs?: number
}

/**
 * Opens a streamed response over the shell's own connection (bypassing the
 * patched fetch), or returns null when the shell cannot stream — the caller
 * then falls back to fetch. Transports honour `signal`: an abort rejects a
 * pending head, errors an open body, and stops the connection.
 */
export type StreamTransport = (
  url: string,
  req: StreamRequest,
  signal: AbortSignal | null
) => StreamHandle | null

let streamImpl: StreamTransport | null = null

/** Install the native streaming path (Android does; web/Electron leave it null). */
export function setStreamTransport(next: StreamTransport | null): void {
  streamImpl = next
}

/** Route a streamed request through the installed transport, or fall through. */
export function httpStream(
  url: string,
  req: StreamRequest,
  signal: AbortSignal | null
): StreamHandle | null {
  return streamImpl ? streamImpl(url, req, signal) : null
}

/**
 * Adapt an event-based transport (IPC to a shell process) into `fetch`.
 * Bodies are streamed as they arrive, so SSE keeps working. Text bodies only
 * — everything this goes through is JSON or event streams. Anything the
 * transport can't carry (non-http URLs, binary bodies) uses the platform fetch.
 *
 * Honors `init.signal`: an abort rejects a pending request, errors an open
 * stream, and asks the transport to stop the remote fetch (no connection leak).
 */
export function bridgedFetch(transport: NetTransport): typeof fetch {
  return (input, init) => {
    const request = new Request(input, init)
    const body = init?.body
    if (!/^https?:/i.test(request.url) || (body !== undefined && body !== null && typeof body !== 'string')) {
      return globalThis.fetch(input, init)
    }
    const signal = init?.signal ?? null
    if (signal?.aborted) return Promise.reject(abortReason(signal))
    return new Promise<Response>((resolve, reject) => {
      const encoder = new TextEncoder()
      let controller!: ReadableStreamDefaultController<Uint8Array>
      const stream = new ReadableStream<Uint8Array>({ start: (c) => (controller = c) })
      let headSeen = false
      let finished = false

      const cancel = transport(
        request.url,
        {
          method: request.method,
          headers: [...request.headers],
          body: body ?? undefined,
          redirect: request.redirect
        },
        (e) => {
          switch (e.type) {
            case 'head':
              headSeen = true
              resolve(
                new Response(NULL_BODY_STATUS.has(e.status) ? null : stream, {
                  status: e.status,
                  statusText: e.statusText,
                  headers: e.headers
                })
              )
              break
            case 'chunk':
              // The consumer may have cancelled the stream; a late chunk then
              // throws, and the transport learns about it via net:cancel.
              try {
                controller.enqueue(encoder.encode(e.text))
              } catch {
                cancel?.()
              }
              break
            case 'end':
              finished = true
              signal?.removeEventListener('abort', onAbort)
              try {
                controller.close()
              } catch {
                /* already errored */
              }
              break
            case 'error':
              finished = true
              signal?.removeEventListener('abort', onAbort)
              // Same shape as a browser network failure.
              try {
                if (headSeen) controller.error(new TypeError(e.message))
                else reject(new TypeError(e.message))
              } catch {
                /* already settled */
              }
              break
          }
        }
      )

      function onAbort(): void {
        if (finished) return
        finished = true
        cancel?.()
        const reason = abortReason(signal!)
        if (!headSeen) reject(reason)
        else {
          try {
            controller.error(reason)
          } catch {
            /* already settled */
          }
        }
      }
      signal?.addEventListener('abort', onAbort, { once: true })
    })
  }
}
