import { logSafeHost, remoteTargetError } from '@core/net/external'
import type { StreamHandle, StreamHead, StreamTransport } from '@core/net'

/**
 * The slice of the DominoStream native plugin this adapter drives (Capacitor's
 * registered proxy satisfies it). One plugin multiplexes concurrent streams;
 * the id is minted here and echoed by the plugin, so `close(id)` can cancel a
 * connect still in flight.
 *
 * Event contract (payloads are plain JSON, all carrying the stream id):
 * - `start` resolves once the response head is known: `{id, status,
 *   statusText, headers}` — content-type and retry-after included, single-
 *   valued, lowercase. It rejects only when no connection was made.
 * - `chunk` `{id, text}` — decoded response text as it arrives. `b64` (raw
 *   bytes, base64) is accepted too, so a byte-mode bridge (and the unit
 *   tests) round-trips exactly, even split mid-character.
 * - `end` / `error {id, message}` — terminal, in that order after any
 *   number of chunks; nothing follows one, and nothing follows `close(id)`.
 * - A non-2xx status arrives in the start result, immediately followed by
 *   one `error` carrying the provider's (capped) body slice; nothing streams.
 *
 * The address fence runs here, before `start`: every URL passes the app's one
 * policy module (remoteTargetError — the same rules the guarded fetch path
 * applies to external targets: https, or plain http on loopback, and never a
 * private, link-local/metadata, internal or credentialed target) and a
 * refused target never opens a connection; the rejection carries the policy's
 * own reason string, the same text the fetch fence hands the user. Natively
 * the plugin re-checks the scheme and refuses cross-host redirects, so a 3xx
 * cannot smuggle the stream past the fence either.
 */
export interface NativeStreamPlugin {
  start(call: {
    id: string
    url: string
    method: string
    headers: Record<string, string>
    body?: string
    idleMs?: number
    timeoutMs?: number
  }): Promise<{ id: string; status: number; statusText: string; headers: Record<string, string> }>
  close(call: { id: string }): Promise<{ closed?: boolean; survived?: boolean } | void>
  addListener(
    event: 'chunk' | 'end' | 'error',
    cb: (data: StreamEvent) => void
  ): Promise<{ remove(): Promise<unknown> }>
}

export type StreamEvent =
  | { id: string; text?: string; b64?: string }
  | { id: string }
  | { id: string; message: string }

/** What one stream reports when it settles — diagnostics, never secrets. */
export interface StreamMetrics {
  host: string
  status: number
  chunks: number
  /** Ms until the first body chunk; null when the stream produced none. */
  firstChunkMs: number | null
  cancelled: boolean
  /** True when a cancel did not cut the request off (a native-side failure). */
  survivedClose: boolean
  /** True when the address fence refused the target before any connect. */
  blocked: boolean
}

function decodeB64(b64: string): Uint8Array {
  const bin = atob(b64)
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  return bytes
}

function newStreamId(): string {
  return typeof crypto !== 'undefined' && crypto.randomUUID
    ? crypto.randomUUID()
    : `s-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

/** The device-readable trace line: Capacitor forwards console to logcat. */
function reportMetrics(m: StreamMetrics): void {
  console.info(
    `[domino-stream] host=${logSafeHost(m.host)} status=${m.status} chunks=${m.chunks} firstChunkMs=${
      m.firstChunkMs ?? '-'
    } cancelled=${m.cancelled ? 1 : 0} survivedClose=${m.survivedClose ? 1 : 0} blocked=${
      m.blocked ? 1 : 0
    }`
  )
}

/**
 * Adapt the Android streaming plugin into the core's StreamTransport seam.
 *
 * The bridge hands over a start result and events; this turns them into a
 * `Response`-shaped head plus a `ReadableStream<Uint8Array>` body, the same
 * shape the Electron bridge (net.ts bridgedFetch) presents, so the SSE
 * reader cannot tell the two apart. Cancellation works both ways: aborting
 * the signal the transport was given rejects the head or errors the body and
 * calls `close(id)`, and a consumer that stops reading early (cancelled
 * reader) closes it too — which is what actually disconnects the HTTP
 * request. Every settled stream reports one StreamMetrics line (host, status,
 * chunk count, first-chunk ms, cancel facts) through `onDiagnostics`.
 */
export function createNativeStreamTransport(
  plugin: NativeStreamPlugin,
  onDiagnostics: (m: StreamMetrics) => void = reportMetrics
): StreamTransport {
  // A plugin whose calls fail on shape (not connectivity) will fail every
  // call: after the first such rejection the transport steps aside for good
  // and the app keeps working on the buffered fetch path, streaming aside.
  let degraded = false
  return (url, req, signal) => {
    if (degraded || signal?.aborted) return null // fallback (or the caller is already gone)
    const encoder = new TextEncoder()
    const startedAt = Date.now()
    let host: string
    try {
      host = new URL(url).host
    } catch {
      host = '?'
    }
    let status = 0
    let chunks = 0
    let firstChunkMs: number | null = null
    let cancelled = false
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
        finish(true)
      }
    })
    const listeners: Array<Promise<{ remove(): Promise<unknown> }>> = []

    const emitMetrics = (survivedClose: boolean, blocked = false): void => {
      onDiagnostics({ host, status, chunks, firstChunkMs, cancelled, survivedClose, blocked })
    }

    const detach = (): void => {
      settled = true
      signal?.removeEventListener('abort', onAbort)
      for (const handle of listeners) void handle.then((h) => h.remove()).catch(() => {})
      listeners.length = 0
    }

    /** Terminal for the JS side; closeNative asks the plugin to pull the plug. */
    const finish = (closeNative: boolean): void => {
      if (settled) return
      detach()
      if (!closeNative) {
        emitMetrics(false)
        return
      }
      cancelled = true
      void plugin
        .close({ id })
        .then((res) => emitMetrics(Boolean(res && res.survived)))
        .catch(() => emitMetrics(false))
    }

    const id = newStreamId()

    const onEvent = (e: StreamEvent): void => {
      if (settled || e.id !== id) return
      if ('message' in e) {
        finish(false)
        // Same shape as a browser network failure; for a non-2xx the message
        // is the provider's own (capped) error body.
        const err = new TypeError(String(e.message))
        if (headSeen) controller.error(err)
        else rejectHead(err)
      } else if ('text' in e || 'b64' in e) {
        if (firstChunkMs === null) firstChunkMs = Date.now() - startedAt
        chunks++
        try {
          controller.enqueue(e.b64 ? decodeB64(e.b64) : encoder.encode(e.text ?? ''))
        } catch {
          // Body already cancelled or errored — the cancel path closed native.
        }
      } else {
        finish(false)
        try {
          controller.close()
        } catch {
          /* already errored */
        }
      }
    }

    function onAbort(): void {
      if (settled) return
      finish(true)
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

    // The fence first: a refused target never reaches the plugin at all.
    // The caller still gets a handle (rejected head) rather than a fallback,
    // so a blocked address cannot slip through to the plain fetch path.
    let why: string | null
    try {
      why = remoteTargetError(new URL(url))
    } catch {
      why = `target "${url.slice(0, 120)}" is not a valid absolute URL`
    }
    if (why) {
      detach()
      const err = new TypeError(why)
      rejectHead(err)
      try {
        controller.error(err)
      } catch {
        /* unreachable: the stream just started */
      }
      emitMetrics(false, true)
      return { head, body }
    }

    for (const event of ['chunk', 'end', 'error'] as const) {
      listeners.push(plugin.addListener(event, onEvent))
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    void plugin
      .start({
        id,
        url,
        method: req.method,
        headers: req.headers,
        ...(req.body !== undefined ? { body: req.body } : {}),
        ...(req.idleMs !== undefined ? { idleMs: req.idleMs } : {}),
        ...(req.timeoutMs !== undefined ? { timeoutMs: req.timeoutMs } : {})
      })
      .then((res) => {
        // An abort or an early consumer already called close(id): the id was
        // minted here, so it was never unknown to the cancel path.
        if (settled) return
        headSeen = true
        status = res.status
        const headers: Record<string, string> = {}
        for (const [key, value] of Object.entries(res.headers ?? {})) {
          if (typeof value === 'string') headers[key.toLowerCase()] = value
        }
        resolveHead({
          status: res.status,
          statusText: typeof res.statusText === 'string' ? res.statusText : '',
          headers
        })
      })
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err)
        if (/^BAD_(URL|ID)/.test(msg)) {
          // The plugin itself is broken, not this address: step aside for
          // every later stream, exactly like a missing plugin.
          degraded = true
          console.info(`[domino-stream] fallback=failed-plugin (${msg}) fetch path resumes`)
        }
        finish(false)
        rejectHead(new TypeError(msg))
      })

    return { head, body } satisfies StreamHandle
  }
}
