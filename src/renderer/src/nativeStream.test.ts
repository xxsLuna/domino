import { describe, expect, it } from 'vitest'
import {
  createNativeStreamTransport,
  type NativeStreamPlugin,
  type StreamEvent,
  type StreamMetrics
} from './nativeStream'

/**
 * A stand-in for the DominoStream plugin proxy. `start` is a promise the
 * test resolves when the (scripted) response head becomes known, so the
 * connect-in-flight paths are testable too. Events replay through the
 * registered listeners after a macrotask, the way the bridge delivers them
 * after the start call settles.
 */
function fakePlugin(survived = false) {
  const listeners = new Map<string, Array<(e: StreamEvent) => void>>()
  const startCalls: Parameters<NativeStreamPlugin['start']>[0][] = []
  const closedIds: string[] = []
  type StartResult = Awaited<ReturnType<NativeStreamPlugin['start']>>
  let resolveStart!: (r: StartResult) => void
  let rejectStart!: (err: unknown) => void
  const startPromise = new Promise<StartResult>((resolve, reject) => {
    resolveStart = resolve
    rejectStart = reject
  })
  const plugin: NativeStreamPlugin = {
    start: async (call) => {
      startCalls.push(call)
      return startPromise
    },
    close: async ({ id }) => {
      closedIds.push(id)
      return { closed: true, survived }
    },
    addListener: async (event, cb) => {
      const arr = listeners.get(event) ?? []
      arr.push(cb)
      listeners.set(event, arr)
      return { remove: async () => void arr.splice(arr.indexOf(cb), 1) }
    }
  }
  const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))
  const emit = async (event: 'chunk' | 'end' | 'error', e: StreamEvent): Promise<void> => {
    await tick()
    for (const cb of [...(listeners.get(event) ?? [])]) cb(e)
    await tick()
  }
  const head = async (status = 200, headers: Record<string, string> = {}): Promise<string> => {
    const id = startCalls[0].id
    resolveStart({ id, status, statusText: 'OK', headers })
    await tick()
    return id
  }
  const failStart = async (err: unknown): Promise<void> => {
    rejectStart(err)
    await tick()
  }
  return { plugin, emit, head, failStart, startCalls, closedIds }
}

const URL_OK = 'https://api.example.com/v1'
const REQ = { method: 'POST', headers: { authorization: 'Bearer k' }, body: '{"x":1}' }

/** Read a body the way sseData does: streaming decode, so split reads must survive. */
async function readAll(body: ReadableStream<Uint8Array>): Promise<string> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let out = ''
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    out += decoder.decode(value, { stream: true })
  }
  return out + decoder.decode()
}

const b64 = (...bytes: number[]): string => btoa(String.fromCharCode(...bytes))

function transportFor(survived?: boolean) {
  const fake = fakePlugin(survived)
  const metrics: StreamMetrics[] = []
  const transport = createNativeStreamTransport(fake.plugin, (m) => metrics.push(m))
  return { ...fake, metrics, transport }
}

describe('createNativeStreamTransport', () => {
  it('resolves the head from the start result and concatenates chunks in order', async () => {
    const { emit, head, transport, metrics } = transportFor()
    const handle = transport(URL_OK, REQ, null)!
    const id = await head(200, { 'content-type': 'text/event-stream' })
    expect(await handle.head).toEqual({
      status: 200,
      statusText: 'OK',
      headers: { 'content-type': 'text/event-stream' }
    })
    await emit('chunk', { id, text: 'data: one\n\n' })
    await emit('chunk', { id, text: 'data: two\n\n' })
    await emit('end', { id })
    expect(await readAll(handle.body)).toBe('data: one\n\ndata: two\n\n')
    expect(metrics).toHaveLength(1)
    expect(metrics[0]).toMatchObject({
      host: 'api.example.com',
      status: 200,
      chunks: 2,
      cancelled: false,
      survivedClose: false,
      blocked: false
    })
    expect(metrics[0].firstChunkMs).not.toBeNull()
  })

  it('decodes multi-byte characters split across chunk events, one byte per event', async () => {
    const { emit, head, transport } = transportFor()
    const handle = transport(URL_OK, REQ, null)!
    const id = await head()
    // é (C3 A9), 你 (E4 BD A0), 𝄞 (F0 9D 84 9E): every byte its own event.
    for (const byte of [0xc3, 0xa9, 0xe4, 0xbd, 0xa0, 0xf0, 0x9d, 0x84, 0x9e]) {
      await emit('chunk', { id, b64: b64(byte) })
    }
    await emit('chunk', { id, text: '!\n' })
    await emit('end', { id })
    expect(await readAll(handle.body)).toBe('é你𝄞!\n')
  })

  it('forwards the id, url, method, headers, body and both timeout windows', async () => {
    const { startCalls, transport } = transportFor()
    transport(URL_OK, { ...REQ, idleMs: 90_000, timeoutMs: 300_000 }, null)
    expect(startCalls[0].url).toBe(URL_OK)
    expect(startCalls[0].method).toBe('POST')
    expect(startCalls[0].headers).toEqual({ authorization: 'Bearer k' })
    expect(startCalls[0].body).toBe('{"x":1}')
    expect(startCalls[0].idleMs).toBe(90_000)
    expect(startCalls[0].timeoutMs).toBe(300_000)
    expect(startCalls[0].id).toMatch(/\S{8,}/)
  })

  it('a non-2xx head settles and the body errors with the provider detail', async () => {
    const { emit, head, transport } = transportFor()
    const handle = transport(URL_OK, REQ, null)!
    const id = await head(429, { 'retry-after': '2' })
    const failure = handle.body.getReader().read().catch((e: unknown) => e)
    await emit('error', { id, message: '{"error":{"message":"no quota"}}' })
    expect((await handle.head).status).toBe(429)
    const err = await failure
    expect(err).toBeInstanceOf(TypeError)
    expect((err as Error).message).toContain('no quota')
  })

  it('abort() during the connect rejects the head and closes the id it minted', async () => {
    const { emit, head, closedIds, transport, metrics, startCalls } = transportFor()
    const ctl = new AbortController()
    const handle = transport(URL_OK, REQ, ctl.signal)!
    const failure = handle.head.catch((e: unknown) => e)
    ctl.abort(new Error('superseded'))
    const id = await head() // the plugin learns the head only after the cancel
    await emit('end', { id }) // late events after the abort are ignored
    expect((await failure) as Error).toMatchObject({ message: 'superseded' })
    expect(closedIds).toEqual(startCalls.map((c) => c.id))
    expect(metrics[0]).toMatchObject({ cancelled: true, status: 0 })
  })

  it('abort() mid-body errors the open stream and counts as a cancel', async () => {
    const { emit, head, closedIds, transport, metrics } = transportFor()
    const ctl = new AbortController()
    const handle = transport(URL_OK, REQ, ctl.signal)!
    const id = await head()
    await emit('chunk', { id, text: 'data: a\n' })
    const reader = handle.body.getReader()
    await reader.read()
    const rejected = expect(reader.read()).rejects.toThrow(/aborted/i)
    ctl.abort()
    await rejected
    expect(closedIds.length).toBe(1)
    expect(metrics[0]).toMatchObject({ cancelled: true, chunks: 1 })
  })

  it('a cancel the socket ignored surfaces as survivedClose', async () => {
    const { head, transport, metrics } = transportFor(true)
    const ctl = new AbortController()
    const handle = transport(URL_OK, REQ, ctl.signal)!
    await head()
    handle.body.getReader()
    ctl.abort()
    await new Promise((resolve) => setTimeout(resolve, 0)) // close() settles async
    expect(metrics[0]).toMatchObject({ cancelled: true, survivedClose: true })
  })

  it('a consumer that stops reading early closes the native id', async () => {
    const { emit, head, closedIds, transport, metrics } = transportFor()
    const handle = transport(URL_OK, REQ, null)!
    const id = await head()
    await emit('chunk', { id, text: 'data: a\n' })
    const reader = handle.body.getReader()
    await reader.read()
    await reader.cancel()
    expect(closedIds.length).toBe(1)
    expect(metrics[0].cancelled).toBe(true)
  })

  it('a start rejection (no connection made) rejects the head like a network failure', async () => {
    const { failStart, transport } = transportFor()
    const handle = transport(URL_OK, REQ, null)!
    const failure = handle.head.catch((e: unknown) => e)
    await failStart(new Error('connection failed'))
    const err = await failure
    expect(err).toBeInstanceOf(TypeError)
    expect((err as Error).message).toBe('connection failed')
  })

  it('an error event after the head fails the open stream with its message', async () => {
    const { emit, head, transport, metrics } = transportFor()
    const handle = transport(URL_OK, REQ, null)!
    const id = await head()
    const reader = handle.body.getReader()
    await emit('chunk', { id, text: 'data: a\n' })
    await reader.read()
    const rejected = expect(reader.read()).rejects.toThrow('connection failed')
    await emit('error', { id, message: 'connection failed' })
    await rejected
    expect(metrics[0]).toMatchObject({ status: 200, chunks: 1, cancelled: false })
  })

  it('ignores events for other stream ids', async () => {
    const { emit, head, transport } = transportFor()
    const handle = transport(URL_OK, REQ, null)!
    const id = await head()
    await emit('chunk', { id: `${id}-other`, text: 'noise' })
    await emit('end', { id })
    expect(await readAll(handle.body)).toBe('')
  })

  it('the fence refuses metadata and internal targets before any connect', async () => {
    for (const [blocked, why] of [
      ['http://169.254.169.254/latest/meta-data', /cloud-metadata|link-local|use https/],
      ['https://169.254.169.254/latest/meta-data', /link-local|cloud-metadata/],
      ['https://svc.internal/v1', /internal/]
    ] as const) {
      const { startCalls, transport, metrics } = transportFor()
      const handle = transport(blocked, REQ, null)!
      const err = await handle.head.catch((e: unknown) => e)
      expect((err as Error).message, blocked).toMatch(why)
      expect(startCalls, blocked).toHaveLength(0) // the connection was never opened
      expect(metrics[0]).toMatchObject({ blocked: true, cancelled: false })
      await expect(handle.body.getReader().read()).rejects.toThrow(why)
    }
  })

  it('the fence lets a public https and a loopback http target through', async () => {
    for (const allowed of ['https://api.example.com/v1', 'http://127.0.0.1:8787/v1']) {
      const { head, transport } = transportFor()
      const handle = transport(allowed, REQ, null)
      expect(handle, allowed).not.toBeNull()
      await head()
      expect((await handle!.head).status, allowed).toBe(200)
    }
  })

  it('a plugin that fails on shape falls back to the fetch path for good', async () => {
    const { failStart, transport } = transportFor()
    const handle = transport(URL_OK, REQ, null)!
    const failure = handle.head.catch((e: unknown) => e)
    await failStart(new Error('BAD_URL:scheme'))
    await expect(failure).resolves.toBeInstanceOf(TypeError)
    expect(transport(URL_OK, REQ, null)).toBeNull() // every later stream: plain fetch
  })

  it('returns null on an already-aborted signal so the caller falls back', () => {
    const { transport } = transportFor()
    const ctl = new AbortController()
    ctl.abort()
    expect(transport(URL_OK, REQ, ctl.signal)).toBeNull()
  })
})
