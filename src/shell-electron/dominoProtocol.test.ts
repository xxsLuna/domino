import { describe, expect, it, vi } from 'vitest'
import { dominoProtocolResponse } from './dominoProtocol'
import type { TargetFetch } from '@core/net/targets'

/**
 * The fence behind `domino://` (see ./dominoProtocol.ts), driven directly: the
 * stubbed transport records what was REQUESTED, which is the proof that a
 * refused target never reaches the network at all.
 */

const fetchStub = (): ReturnType<typeof vi.fn<TargetFetch>> => vi.fn<TargetFetch>()

const textOf = async (res: Response): Promise<string> => await res.text()

describe('domino:// handler — refused before any request is made', () => {
  it('answers 502 for a link-local (cloud-metadata) host without fetching it', async () => {
    const impl = fetchStub()
    const res = await dominoProtocolResponse('domino://169.254.169.254/latest/meta-data/', impl)
    expect(res.status).toBe(502)
    expect(await textOf(res)).toContain('link-local')
    expect(impl).not.toHaveBeenCalled()
  })

  it('answers 502 for a *.internal metadata name without fetching it', async () => {
    const impl = fetchStub()
    const res = await dominoProtocolResponse('domino://metadata.google.internal/latest', impl)
    expect(res.status).toBe(502)
    expect(await textOf(res)).toContain('internal')
    expect(impl).not.toHaveBeenCalled()
  })

  it('blocks a public definition host that 302s to the metadata address', async () => {
    const impl = vi.fn<TargetFetch>(async () =>
      new Response(null, {
        status: 302,
        headers: { location: 'https://169.254.169.254/latest/meta-data/' }
      })
    )
    const res = await dominoProtocolResponse('domino://host.example/app.domino', impl)
    expect(res.status).toBe(502)
    const text = await textOf(res)
    expect(text).toContain('link-local')
    expect(text).toContain('https://169.254.169.254/latest/meta-data/')
    // Only the first hop was requested — the redirect target never was.
    expect(impl).toHaveBeenCalledTimes(1)
    expect(impl.mock.calls[0][0]).toBe('https://host.example/app.domino')
  })
})

describe('domino:// handler — what still works', () => {
  it('loads a normal public https definition, query string included', async () => {
    const impl = vi.fn<TargetFetch>(
      async () =>
        new Response('[app] name: Demo', {
          status: 200,
          headers: { 'content-type': 'text/plain; charset=utf-8' }
        })
    )
    const res = await dominoProtocolResponse('domino://cdn.example.org/apps/app.domino?v=2', impl)
    expect(res.ok).toBe(true)
    expect(await textOf(res)).toBe('[app] name: Demo')
    expect(impl).toHaveBeenCalledTimes(1)
    expect(impl.mock.calls[0][0]).toBe('https://cdn.example.org/apps/app.domino?v=2')
  })

  it('serves inline content (?c=) without touching the network', async () => {
    const impl = fetchStub()
    const res = await dominoProtocolResponse('domino://hero?c=%5Bapp%5D%20name%3ADemo', impl)
    expect(res.ok).toBe(true)
    expect(await textOf(res)).toBe('[app] name:Demo')
    expect(impl).not.toHaveBeenCalled()
  })
})
