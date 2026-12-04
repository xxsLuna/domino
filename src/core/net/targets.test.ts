import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { assertBackendTarget, assertPublicTarget, remoteTargetError } from './external'
import { fetchGuarded, MAX_TARGET_HOPS, TargetBlockedError, type TargetFetch } from './targets'

/**
 * The redirect half of the fence, against a real HTTP server: a guard that
 * only saw the first URL would pass every one of these chains. The stub plays
 * the public host (plain http on this machine is the one carve-out the public
 * policy makes), and the redirect targets that must be refused — 169.254 and
 * `*.internal` — never need to resolve, because the policy stops them before
 * a request is made. `seen` is the proof of that.
 */

const seen: Array<{ method: string; path: string }> = []
let server: Server
let base = ''

beforeAll(async () => {
  server = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://stub.invalid').pathname
    seen.push({ method: req.method ?? 'GET', path })
    const redirectTo = (location: string, status = 302): void => {
      res.writeHead(status, { location })
      res.end()
    }
    if (path === '/ok') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{"served":true}')
    } else if (path === '/to-metadata') {
      redirectTo('https://169.254.169.254/latest/meta-data/')
    } else if (path === '/to-metadata-http') {
      redirectTo('http://169.254.169.254/latest/meta-data/')
    } else if (path === '/to-internal') {
      redirectTo('https://metadata.google.internal/latest')
    } else if (path === '/to-loopback') {
      redirectTo(`${base}/ok`)
    } else if (path === '/to-relative') {
      redirectTo('/ok')
    } else if (path === '/nowhere') {
      res.writeHead(302, {})
      res.end()
    } else if (path === '/loop') {
      redirectTo(`${base}/loop`)
    } else if (path === '/method') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ method: req.method }))
    } else if (path === '/to-get-303') {
      redirectTo(`${base}/method`, 303)
    } else if (path === '/to-get-302') {
      redirectTo(`${base}/method`, 302)
    } else if (path === '/to-keep-307') {
      redirectTo(`${base}/method`, 307)
    } else {
      res.writeHead(404, {})
      res.end('not found')
    }
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
})

const pathsSeen = (): string[] => seen.map((s) => s.path)

describe('fetchGuarded — the first target', () => {
  it('refuses a metadata address without ever fetching it', async () => {
    const impl = vi.fn<TargetFetch>()
    const err = await fetchGuarded(
      impl,
      'https://169.254.169.254/latest/meta-data/',
      {},
      assertBackendTarget
    ).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(TargetBlockedError)
    expect((err as TargetBlockedError).why).toContain('link-local')
    expect(impl).not.toHaveBeenCalled()
  })

  it('refuses a link-local target under the strict policy too', async () => {
    await expect(
      fetchGuarded(
        globalThis.fetch,
        'https://169.254.169.254/latest/meta-data/',
        {},
        assertPublicTarget
      )
    ).rejects.toThrow(/link-local/)
  })

  it('reports a URL that is not absolute instead of fetching it', async () => {
    const impl = vi.fn<TargetFetch>()
    await expect(fetchGuarded(impl, 'app.domino', {}, assertBackendTarget)).rejects.toThrow(
      /not a valid absolute URL/
    )
    expect(impl).not.toHaveBeenCalled()
  })
})

describe('fetchGuarded — redirects are re-validated, not followed blindly', () => {
  it('blocks a public https host that 302s to 169.254.169.254', async () => {
    seen.length = 0
    const err = await fetchGuarded(
      globalThis.fetch,
      `${base}/to-metadata`,
      {},
      remoteTargetError
    ).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(TargetBlockedError)
    expect((err as TargetBlockedError).target).toBe('https://169.254.169.254/latest/meta-data/')
    expect((err as TargetBlockedError).why).toContain('link-local')
    // The redirect was never requested: only the first hop reached the stub.
    expect(pathsSeen()).toEqual(['/to-metadata'])
  })

  it('blocks a public https host that 302s to *.internal', async () => {
    seen.length = 0
    const err = await fetchGuarded(
      globalThis.fetch,
      `${base}/to-internal`,
      {},
      assertBackendTarget
    ).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(TargetBlockedError)
    expect((err as TargetBlockedError).target).toBe('https://metadata.google.internal/latest')
    expect((err as TargetBlockedError).why).toContain('internal')
    expect(pathsSeen()).toEqual(['/to-internal'])
  })

  it('blocks the same metadata hop for the relaxed backend policy', async () => {
    seen.length = 0
    await expect(
      fetchGuarded(globalThis.fetch, `${base}/to-metadata-http`, {}, assertBackendTarget)
    ).rejects.toThrow(/link-local/)
    expect(pathsSeen()).toEqual(['/to-metadata-http'])
  })

  it('follows a redirect to a target the policy allows, and reads the final body', async () => {
    seen.length = 0
    const res = await fetchGuarded(globalThis.fetch, `${base}/to-loopback`, {}, assertBackendTarget)
    expect(await res.json()).toEqual({ served: true })
    expect(pathsSeen()).toEqual(['/to-loopback', '/ok'])
  })

  it('resolves a relative Location against the hop that sent it', async () => {
    seen.length = 0
    const res = await fetchGuarded(globalThis.fetch, `${base}/to-relative`, {}, assertBackendTarget)
    expect(await res.json()).toEqual({ served: true })
    expect(pathsSeen()).toEqual(['/to-relative', '/ok'])
  })

  it('stops after MAX_TARGET_HOPS redirects instead of walking forever', async () => {
    seen.length = 0
    await expect(
      fetchGuarded(globalThis.fetch, `${base}/loop`, {}, assertBackendTarget)
    ).rejects.toThrow(/too many redirects/)
    expect(pathsSeen()).toHaveLength(MAX_TARGET_HOPS + 1) // first request + the cap
  })

  it('hands back a 3xx with no Location — nothing to validate, nothing to follow', async () => {
    const res = await fetchGuarded(globalThis.fetch, `${base}/nowhere`, {}, assertBackendTarget)
    expect(res.status).toBe(302)
    expect(await res.text()).toBe('')
  })

  it('lets a caller that asked for manual redirects own the chain, after one validated hop', async () => {
    seen.length = 0
    const res = await fetchGuarded(
      globalThis.fetch,
      `${base}/to-loopback`,
      { redirect: 'manual' },
      assertBackendTarget
    )
    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toBe(`${base}/ok`)
    expect(await res.text()).toBe('')
    expect(pathsSeen()).toEqual(['/to-loopback'])
  })
})

describe('fetchGuarded — the method rules a browser applies', () => {
  const post = (path: string): Promise<Response> =>
    fetchGuarded(globalThis.fetch, `${base}${path}`, { method: 'POST', body: '{"a":1}' }, (u) =>
      u.hostname === '127.0.0.1' ? null : 'only this stub'
    )

  it('continues a 303 answer as GET, without the body', async () => {
    const res = await post('/to-get-303')
    expect(await res.json()).toEqual({ method: 'GET' })
  })

  it('continues a 302 answer to a POST as GET', async () => {
    const res = await post('/to-get-302')
    expect(await res.json()).toEqual({ method: 'GET' })
  })

  it('keeps method and body through a 307', async () => {
    const res = await post('/to-keep-307')
    expect(await res.json()).toEqual({ method: 'POST' })
  })
})
