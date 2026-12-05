/**
 * Replay of the REAL captured provider stream.
 *
 * `e2e/fixtures/stream-2026-12-05.sse` is a byte-for-byte tee of one
 * complete, healthy `render_ui` turn from mimo-v2.6-flash (OpenAI-compatible
 * chat completions), captured through the on-device proxy on 2026-12-05:
 * 6192 body bytes, 15 `data:` events plus a `: PROCESSING` keep-alive,
 * from the first delta to `[DONE]`.
 *
 * These are the bytes the sparse-chunk preview fix (#28) had to be proven
 * against: the whole pipeline below is the product's own — the fetch layer,
 * `openStream`, `sseData`, the tool-call tracker and `runAgentTurn` — with
 * only two concessions to determinism, both documented at their use:
 * the body is replayed as one captured event per network chunk (the tee
 * recorded whole events; finer splits cannot change what the engine sees,
 * because arguments grow only when an event completes), and the clock is a
 * fake monotonic one driven by the capture's own second-granular `created`
 * stamps with a floor, so the engine's preview throttle resolves the same
 * way every run instead of racing the wall clock. No network, no timers.
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { ChatMessage, LLMAdapter, LLMConfig, StreamDelta } from '../llm/types'
import { setHttpFetch } from '../net'
import { createOpenAIAdapter } from '../llm/openai'
import { runAgentTurn, type AgentUpdate } from './engine'

const RAW = readFileSync(resolve(__dirname, '../../../e2e/fixtures/stream-2026-12-05.sse'))
const SEP = Buffer.from('\n\n')

type Captured = {
  /** The event exactly as captured, `data: …` line(s) and separator included. */
  chunk: Buffer
  /** Byte offset of the event's first byte inside the file. */
  start: number
  created: number
  /** Concatenated tool-call arguments this event carries ('' when none). */
  argsDelta: string
  isUsage: boolean
  isDone: boolean
}

const SEP_S = '\n\n'

function parseCapture(): Captured[] {
  const out: Captured[] = []
  const text = RAW.toString('utf8')
  let start = 0
  let prevCreated = 0
  for (const seg of text.split(SEP_S)) {
    if (seg.length) {
      const isData = seg.startsWith('data:')
      const payload = isData ? seg.slice('data: '.length) : ''
      const isDone = payload === '[DONE]'
      let argsDelta = ''
      let created = prevCreated
      let isUsage = false
      if (isData && !isDone) {
        const json = JSON.parse(payload)
        created = json.created ?? 0
        isUsage = Boolean(json.usage)
        for (const ch of json.choices ?? [])
          for (const tc of ch.delta?.tool_calls ?? []) argsDelta += tc.function?.arguments ?? ''
      }
      const bytes = Buffer.byteLength(seg) + SEP.length
      out.push({ chunk: RAW.subarray(start, start + bytes), start, created, argsDelta, isUsage, isDone })
      prevCreated = created
      start += bytes
    }
  }
  return out
}

const EVENTS = parseCapture()
const ARGS_EVENTS = EVENTS.filter((e) => e.argsDelta)
const FULL_ARGS = ARGS_EVENTS.map((e) => e.argsDelta).join('')
/** The one big flush: 99% of the arguments arrive in this single event. */
const BIG = ARGS_EVENTS.reduce((a, b) => (b.argsDelta.length > a.argsDelta.length ? b : a))
const BIG_END = BIG.start + BIG.chunk.length
const USAGE_START = EVENTS.find((e) => e.isUsage)!.start
const DONE_START = EVENTS.find((e) => e.isDone)!.start
const CAPTURED_USAGE = JSON.parse(
  EVENTS.find((e) => e.isUsage)!.chunk.toString('utf8').slice('data: '.length)
).usage

/**
 * The capture's clock is second-granular, so the spacing between events that
 * share a second is unknown but certainly not zero. FLOOR is the engine's own
 * progress interval: below it the replay could not show what the throttle
 * would have shown anyway; above it the throttle never invents a gap.
 */
const FLOOR_MS = 160

const CFG: LLMConfig = {
  provider: 'chat_completions',
  model: 'mimo-v2.6-flash',
  apiKey: 'k',
  baseUrl: 'https://replay.invalid/v1'
}
const API = { allow: ['/a'], baseUrl: 'https://api.example.com/v1', token: null }

type Replay = { updates: AgentUpdate[]; offsets: number[] }

/**
 * Stream `chunks` through the product's reader and engine; record, for every
 * update the turn yields, how many body bytes had entered the reader. The
 * reader runs at most one event ahead of what the engine has processed, so
 * an offset is the stream position the update surfaced at, ± one event.
 */
async function replay(chunks: Buffer[]): Promise<Replay> {
  let read = 0
  let q = 0
  let clock = EVENTS[0].created * 1000
  let prevCreated = EVENTS[0].created
  const real = Date.now
  Date.now = () => clock
  try {
    setHttpFetch(async () => {
      const body = new ReadableStream<Uint8Array>({
        pull(c) {
          if (q >= chunks.length) {
            c.close()
            return
          }
          clock += Math.max((EVENTS[q].created - prevCreated) * 1000, FLOOR_MS)
          prevCreated = EVENTS[q].created
          read += chunks[q].byteLength
          c.enqueue(chunks[q++])
        }
      })
      return new Response(body, { status: 200 })
    })
    const adapter: LLMAdapter = createOpenAIAdapter(CFG)
    const updates: AgentUpdate[] = []
    const offsets: number[] = []
    const history: ChatMessage[] = [{ role: 'user', content: '그려줘' }]
    for await (const u of runAgentTurn({ adapter, system: 's', history, api: API })) {
      updates.push(u)
      offsets.push(read)
    }
    return { updates, offsets }
  } finally {
    Date.now = real
  }
}

afterEach(() => setHttpFetch((input, init) => globalThis.fetch(input, init)))

const previews = (r: Replay): Array<AgentUpdate & { type: 'spec' }> =>
  r.updates.filter((u): u is AgentUpdate & { type: 'spec' } => u.type === 'spec' && !u.final)
const finals = (r: Replay): AgentUpdate[] => r.updates.filter((u) => u.type === 'spec' && u.final)
const previewOffsets = (r: Replay): number[] =>
  r.updates.flatMap((u, i) => (u.type === 'spec' && !u.final ? [r.offsets[i]] : []))

describe('replay of the captured stream (2026-12-05, mimo-v2.6-flash)', () => {
  it('the capture is a complete healthy turn', () => {
    // 15 `data:` events plus the provider's own `: PROCESSING` keep-alive,
    // flushed between the two argument bursts — real wire traffic, kept.
    expect(EVENTS).toHaveLength(16)
    expect(EVENTS.filter((e) => e.chunk.toString('utf8').startsWith('data: '))).toHaveLength(15)
    expect(EVENTS.some((e) => e.chunk.toString('utf8').startsWith(':'))).toBe(true)
    expect(RAW.byteLength).toBe(6192)
    // The turn renders: one login page, one layout node, strict-valid args.
    expect(JSON.parse(FULL_ARGS).spec.pages[0].layout).toHaveLength(1)
  })

  it('previews assemble while the captured bytes are still arriving', async () => {
    const r = await replay(EVENTS.map((e) => e.chunk))
    const ps = previews(r)
    const offs = previewOffsets(r)
    // The phone saw NOTHING before the fix; the owner's bar is more than one
    // preview, and each one before the stream closed.
    expect(ps.length, `previews at byte offsets ${offs.join(', ')}`).toBeGreaterThanOrEqual(2)
    for (let i = 0; i < ps.length; i++) {
      // Every preview is the real page, not a shell: the capture's single
      // Card is in it from the first one.
      expect(ps[i].spec.pages).toHaveLength(1)
      expect(ps[i].spec.page).toBe('login')
      expect(ps[i].spec.pages[0].layout.length).toBeGreaterThanOrEqual(1)
    }
    // No preview before the big flush made a spec parseable, and none after
    // the usage chunk — the previews belong to the stream, not to its end.
    // (An offset is the bytes that entered the reader; the reader runs at
    // most one event ahead, and the event after the args is finish_reason,
    // so USAGE_START is the exact ceiling.)
    for (const off of offs) expect(off).toBeGreaterThanOrEqual(BIG_END)
    for (const off of offs) expect(off).toBeLessThanOrEqual(USAGE_START)
    // The stream was accounted for byte by byte while it arrived.
    const progress = r.updates.filter((u) => u.type === 'progress')
    expect(progress.length).toBeGreaterThanOrEqual(2)
    expect(progress.at(-1)).toMatchObject({ chars: FULL_ARGS.length, nodes: 1 })
    // Exactly one final screen, and the provider's own usage totals made it.
    expect(finals(r)).toHaveLength(1)
    expect(r.updates.filter((u) => u.type === 'usage').at(-1)).toMatchObject({
      usage: {
        prompt: CAPTURED_USAGE.prompt_tokens,
        completion: CAPTURED_USAGE.completion_tokens,
        total: CAPTURED_USAGE.total_tokens
      }
    })
  })

  it('the replayed page is byte-identical to the strict non-streaming render', async () => {
    const streamed = await replay(EVENTS.map((e) => e.chunk))
    // The same input as one whole (non-streamed) response, through the same
    // engine: what lands on screen must be what a non-streaming turn renders.
    const whole: LLMAdapter = {
      async *chat(): AsyncIterable<StreamDelta> {
        yield { type: 'tool_call_start', id: 'c1', name: 'render_ui' }
        yield { type: 'tool_call_args', id: 'c1', argsDelta: FULL_ARGS }
        yield { type: 'tool_call_end', id: 'c1' }
        yield { type: 'done' }
      }
    }
    const history: ChatMessage[] = [{ role: 'user', content: '그려줘' }]
    const direct: AgentUpdate[] = []
    for await (const u of runAgentTurn({ adapter: whole, system: 's', history, api: API }))
      direct.push(u)
    const fin = (ups: AgentUpdate[]) => JSON.stringify(ups.filter((u) => u.type === 'spec' && u.final))
    expect(fin(streamed.updates)).toBe(fin(direct))
    expect(fin(streamed.updates)).toContain('login-card')
  })

  it('a flush landing before the page pointer still assembles (draft path)', async () => {
    // The same captured turn in the burst shape this provider ALSO shows
    // (device trace, PR #28): `pages` before `page`, the page's `layout`
    // before its own `id`. The content is the capture's, byte-for-byte
    // re-keyed; the flush boundary is placed where no strict schema can be
    // satisfied — a complete Card sits in a page that has no id and no
    // pointer yet. Only the preview-path draft validation can draw it.
    const spec = JSON.parse(FULL_ARGS).spec
    const [page] = spec.pages
    const text = JSON.stringify({
      spec: { pages: [{ layout: page.layout, id: page.id, name: page.name }], version: spec.version, nav: spec.nav, page: spec.page }
    })
    const cut = text.lastIndexOf(',"id"') // before the page's own id closes
    expect(cut).toBeGreaterThan(9)
    const pieces = [text.slice(0, 9), text.slice(9, cut), text.slice(cut)]
    let next = 0
    const chunks = EVENTS.map((e) => {
      if (!e.argsDelta) return e.chunk
      const json = JSON.parse(e.chunk.toString('utf8').slice('data: '.length))
      json.choices[0].delta.tool_calls[0].function.arguments = pieces[next++] ?? ''
      return Buffer.from(`data: ${JSON.stringify(json)}${SEP_S}`, 'utf8')
    })
    const r = await replay(chunks)
    const ps = previews(r)
    const offs = previewOffsets(r)
    // Reverting the draft validation path drops the first preview — strict
    // validation cannot pass on a page whose id has not streamed — and the
    // page arrives in a single swap again: exactly the on-device defect.
    expect(ps.length, `previews at byte offsets ${offs.join(', ')}`).toBeGreaterThanOrEqual(2)
    expect(ps[0].spec.page).toBe('preview') // the borrowed draft id
    expect(ps[0].spec.pages[0].layout.length).toBeGreaterThanOrEqual(1)
    for (const off of offs) expect(off).toBeLessThan(DONE_START)
    // And the finished screen is still the capture's own, identical.
    const pure = await replay(EVENTS.map((e) => e.chunk))
    expect(JSON.stringify(finals(r))).toBe(JSON.stringify(finals(pure)))
  })
})
