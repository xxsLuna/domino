import type { StreamHandle, StreamHead, StreamTransport } from '@core/net'

/**
 * The slice of the DominoStream native plugin this adapter drives (Capacitor's
 * registered proxy satisfies it). One plugin multiplexes concurrent streams:
 * every event carries the id `start` returned.
 *
 * Event contract (payloads are plain JSON):
 * - `head`   `{ id, status, statusText, headers }` — first event, before any
 *            chunk; headers are single-valued and lowercase.
 * - `chunk`  `{ id, text }` — decoded response text so far read; `b64` (raw
 *            bytes, base64) is accepted too, so a byte-mode native side (and
 *            the unit tests) round-trip exactly, even split mid-character.
 * - `end`    `{ id }` — body complete.
 * - `error`  `{ id, message }` — the connection failed (never carries
 *            headers or bodies).
 *
 * The plugin must resolve `start` with its id before emitting that stream's
 * events; the bridge delivers both over one ordered channel, so holding the
 * id back until the socket connects would only delay the head event anyway.
 */
export interface NativeStreamPlugin {
  start(call: {
    url: string
    method: string
    headers: Record<string, string>
    body?: string
    idleMs?: number
  }): Promise<{ id: string }>
  close(call: { id: string }): Promise<unknown>
  addListener(
    event: 'head' | 'chunk' | 'end' | 'error',
    cb: (data: StreamEvent) => void
  ): Promise<{ remove(): Promise<unknown> }>
}

export type StreamEvent =
  | { id: string; status: number; statusText: string; headers: Record<string, string> }
  | { id: string; text?: string; b64?: string }
  | { id: string }
  | { id: string; message: string }

function decodeB64(b64: string): Uint8Array {
  const bin = atob(b64)
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  return bytes
}

/**
 * Adapt the Android streaming plugin into the core's StreamTransport seam.
 *
 * The bridge hands over events; this turns them into a `Response`-shaped
 * head + a `ReadableStream<Uint8Array>` body, the same shape the Electron
 * bridge (net.ts bridgedFetch) presents, so the SSE reader cannot tell the
 * two apart. Cancellation works both ways: aborting the signal the transport
 * was given rejects the head or errors the body and closes the native stream,
 * and a consumer that stops reading early (cancelled reader) closes it too —
 * which is what actually disconnects the HTTP request.
 */
export function createNativeStreamTransport(plugin: NativeStreamPlugin): StreamTransport {
  return (url, req, signal) => {
    if (signal?.aborted) return null // the caller is already gone; fetch path rejects too
    const encoder = new TextEncoder()
    let id: string | null = null
    let headSeen = false
    let settled = false
    let resolveHead!: (head: StreamHead) => void
    let rejectHead!: (err: unknown) => void
    const head = new Promise<StreamHead>((resolve, reject) => {
      resolveHead = resolve
      rejectHead = reject
    })
    let controller!: ReadableStreamDefaultController<Uint8Array>
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c
      },
      cancel() {
        // The consumer stopped reading: stop the native read with it.
        finish()
      }
    })
    const listeners: Array<Promise<{ remove(): Promise<unknown> }>> = []

    const finish = (): void => {
      if (settled) return
      settled = true
      signal?.removeEventListener('abort', onAbort)
      for (const handle of listeners) void handle.then((h) => h.remove()).catch(() => {})
      listeners.length = 0
      // Idempotent on the native side (unknown ids are accepted), and covers
      // the end/error paths too — a finished stream just confirms it.
      if (id !== null) void plugin.close({ id }).catch(() => {})
    }

    const onEvent = (e: StreamEvent): void => {
      if (settled || e.id !== id) return
      if ('status' in e) {
        headSeen = true
        resolveHead({
          status: e.status,
          statusText: typeof e.statusText === 'string' ? e.statusText : '',
          headers: e.headers ?? {}
        })
      } else if ('message' in e) {
        finish()
        // Same shape as a browser network failure.
        const err = new TypeError(String(e.message))
        if (headSeen) controller.error(err)
        else rejectHead(err)
      } else if ('text' in e || 'b64' in e) {
        try {
          controller.enqueue(e.b64 ? decodeB64(e.b64) : encoder.encode(e.text ?? ''))
        } catch {
          // Body already cancelled or errored; finish() above asked native to stop.
          finish()
        }
      } else {
        finish()
        try {
          controller.close()
        } catch {
          /* already errored */
        }
      }
    }

    function onAbort(): void {
      if (settled) return
      finish()
      const reason =
        signal?.reason ?? new DOMException('The operation was aborted.', 'AbortError')
      if (!headSeen) rejectHead(reason)
      else {
        try {
          controller.error(reason)
        } catch {
          /* already settled */
        }
      }
    }

    for (const event of ['head', 'chunk', 'end', 'error'] as const) {
      listeners.push(plugin.addListener(event, onEvent))
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    void plugin
      .start({
        url,
        method: req.method,
        headers: req.headers,
        ...(req.body !== undefined ? { body: req.body } : {}),
        ...(req.idleMs !== undefined ? { idleMs: req.idleMs } : {})
      })
      .then((res) => {
        id = res.id
        // Aborted or cancelled before the id was known: the pending finish()
        // had nothing to close — close now.
        if (settled) void plugin.close({ id: res.id }).catch(() => {})
      })
      .catch((err: unknown) => {
        finish()
        rejectHead(new TypeError(err instanceof Error ? err.message : String(err)))
      })

    return { head, body } satisfies StreamHandle
  }
}
