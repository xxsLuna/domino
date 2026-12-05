import { describe, expect, it, vi } from 'vitest'
import {
  createNativeStreamTransport,
  type NativeStreamPlugin,
  type StreamEvent
} from './nativeStream'

/**
 * A stand-in for the DominoStream plugin proxy: records the calls, replays
 * events through the registered listeners. Like the Capacitor bridge, every
 * emit lets the `start` promise (and the transport's id capture) settle
 * first, since both travel over one ordered channel.
 */
function fakePlugin(streamId = 's1') {
  const listeners = new Map<string, Array<(e: StreamEvent) => void>>()
  const startCalls: Parameters<NativeStreamPlugin['start']>[0][] = []
  const closedIds: string[] = []
  const plugin: NativeStreamPlugin = {
    start: async (call) => {
      startCalls.push(call)
      return { id: streamId }
    },
    close: async ({ id }) => {
      closedIds.push(id)
    },
    addListener: async (event, cb) => {
      const arr = listeners.get(event) ?? []
      arr.push(cb)
      listeners.set(event, arr)
      return { remove: async () => void arr.splice(arr.indexOf(cb), 1) }
    }
  }
  const emit = async (event: 'head' | 'chunk' | 'end' | 'error', e: StreamEvent) => {
    await new Promise((resolve) => setTimeout(resolve, 0))
    for (const cb of [...(listeners.get(event) ?? [])]) cb(e)
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
  return { plugin, emit, startCalls, closedIds }
}

const REQ = { method: 'POST', headers: { authorization: 'Bearer k' }, body: '{"x":1}' }

const HEAD: StreamEvent = {
  id: 's1',
  status: 200,
  statusText: 'OK',
  headers: { 'content-type': 'text/event-stream' }
}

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

describe('createNativeStreamTransport', () => {
  it('settles the head with status and headers, and concatenates chunks in order', async () => {
    const { plugin, emit } = fakePlugin()
    const handle = createNativeStreamTransport(plugin)('https://llm.test/v1', REQ, null)!
    await emit('head', HEAD)
    expect(await handle.head).toEqual({
      status: 200,
      statusText: 'OK',
      headers: { 'content-type': 'text/event-stream' }
    })
    await emit('chunk', { id: 's1', text: 'data: one\n\n' })
    await emit('chunk', { id: 's1', text: 'data: two\n\n' })
    await emit('end', { id: 's1' })
    expect(await readAll(handle.body)).toBe('data: one\n\ndata: two\n\n')
  })

  it('decodes a multi-byte character split across two chunk events', async () => {
    const { plugin, emit } = fakePlugin()
    const handle = createNativeStreamTransport(plugin)('https://llm.test/v1', REQ, null)!
    await emit('head', HEAD)
    // '你' (E4 BD A0) split byte-wise across events, as a raw-byte bridge would
    await emit('chunk', { id: 's1', b64: b64(0xe4) })
    await emit('chunk', { id: 's1', b64: b64(0xbd, 0xa0) })
    await emit('chunk', { id: 's1', text: '!\n' })
    await emit('end', { id: 's1' })
    expect(await readAll(handle.body)).toBe('你!\n')
  })

  it('forwards url, method, headers, body and the idle window to the plugin', async () => {
    const { plugin, startCalls } = fakePlugin()
    createNativeStreamTransport(plugin)('https://llm.test/v1', { ...REQ, idleMs: 4_000 }, null)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(startCalls[0]).toEqual({
      url: 'https://llm.test/v1',
      method: 'POST',
      headers: { authorization: 'Bearer k' },
      body: '{"x":1}',
      idleMs: 4_000
    })
  })

  it('abort() rejects the head and closes the native id', async () => {
    const { plugin, emit, closedIds } = fakePlugin()
    const ctl = new AbortController()
    const handle = createNativeStreamTransport(plugin)('https://llm.test/v1', REQ, ctl.signal)!
    ctl.abort(new Error('superseded'))
    await expect(handle.head).rejects.toThrow('superseded')
    await emit('head', HEAD) // late events after the abort are ignored
    expect(closedIds).toEqual(['s1'])
  })

  it('abort() errors an open body and closes the native id', async () => {
    const { plugin, emit, closedIds } = fakePlugin()
    const ctl = new AbortController()
    const handle = createNativeStreamTransport(plugin)('https://llm.test/v1', REQ, ctl.signal)!
    await emit('head', HEAD)
    const reader = handle.body.getReader()
    const pending = reader.read()
    ctl.abort()
    await expect(pending).rejects.toThrow(/aborted/i)
    expect(closedIds).toEqual(['s1'])
  })

  it('an error event rejects the head like a network failure', async () => {
    const { plugin, emit } = fakePlugin()
    const handle = createNativeStreamTransport(plugin)('https://llm.test/v1', REQ, null)!
    const failure = handle.head.catch((e: unknown) => e)
    await emit('error', { id: 's1', message: 'connection failed' })
    const err = await failure
    expect(err).toBeInstanceOf(TypeError)
    expect((err as Error).message).toBe('connection failed')
  })

  it('an error mid-body fails the open stream', async () => {
    const { plugin, emit } = fakePlugin()
    const handle = createNativeStreamTransport(plugin)('https://llm.test/v1', REQ, null)!
    await emit('head', HEAD)
    const reader = handle.body.getReader()
    await emit('chunk', { id: 's1', text: 'data: a\n' })
    expect((await reader.read()).value).not.toBeUndefined()
    await emit('error', { id: 's1', message: 'connection failed' })
    await expect(reader.read()).rejects.toThrow('connection failed')
  })

  it('a consumer that stops reading early closes the native id', async () => {
    const { plugin, emit, closedIds } = fakePlugin()
    const handle = createNativeStreamTransport(plugin)('https://llm.test/v1', REQ, null)!
    await emit('head', HEAD)
    await emit('chunk', { id: 's1', text: 'data: a\n' })
    const reader = handle.body.getReader()
    await reader.read()
    await reader.cancel()
    expect(closedIds).toEqual(['s1'])
  })

  it('ignores events for other stream ids', async () => {
    const { plugin, emit } = fakePlugin('mine')
    const handle = createNativeStreamTransport(plugin)('https://llm.test/v1', REQ, null)!
    await emit('chunk', { id: 'theirs', text: 'noise' })
    await emit('head', { ...HEAD, id: 'mine' })
    expect((await handle.head).status).toBe(200)
    await emit('end', { id: 'mine' })
    expect(await readAll(handle.body)).toBe('')
  })

  it('returns null on an already-aborted signal so the caller falls back', () => {
    const { plugin } = fakePlugin()
    const ctl = new AbortController()
    ctl.abort()
    expect(createNativeStreamTransport(plugin)('https://llm.test/v1', REQ, ctl.signal)).toBeNull()
  })

  it('rejects the head when the plugin itself refuses to start', async () => {
    const { plugin } = fakePlugin()
    vi.spyOn(plugin, 'start').mockRejectedValueOnce(new Error('not implemented'))
    const handle = createNativeStreamTransport(plugin)('https://llm.test/v1', REQ, null)!
    await expect(handle.head).rejects.toThrow('not implemented')
  })
})
