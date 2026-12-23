import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { parseDomino } from '@core/domino/parse'
import { withScreensSection } from '@core/domino/sections'
import { buildDefinitionShareLink, buildShareLink, MAX_SHARE_LINK_CHARS } from './shareLink'

// The loader's platform/i18n edges need a browser; the inline-payload contract
// under test doesn't (same mock as loadDomino.test.ts).
vi.mock('./platform', () => {
  const store = new Map<string, string>()
  return {
    isElectron: () => false,
    isNativeMobile: () => false,
    getStorage: () => ({
      get: async (k: string) => store.get(k) ?? null,
      set: async (k: string, v: string) => void store.set(k, v),
      remove: async (k: string) => void store.delete(k)
    })
  }
})
vi.mock('./i18n', () => ({ t: (key: string) => key }))

const { loadDominoText } = await import('./loadDomino')

const BASE = [
  '[meta]',
  'name = Guard',
  'home = main',
  '[pages]',
  'main = Main | the board | nav'
].join('\n')

const EMBED = withScreensSection(
  BASE,
  { spec: { version: 1, page: 'main', pages: [{ id: 'main', name: 'Main', layout: [] }] } },
  ['a built-app embed big enough to be the payload']
)

const FIXTURE = readFileSync(resolve(__dirname, '../../../e2e/fixtures/big-export.domino'), 'utf8')

describe('buildShareLink (sender-side size guard)', () => {
  it('builds the exact link the unguarded code built, as long as it fits', () => {
    const built = buildShareLink('App', 'a b')
    expect(built.ok && built.link).toBe('domino://App?c=a%20b')
    // Same fallback for an unnamed file as before.
    const unnamed = buildShareLink('', 'x')
    expect(unnamed.ok && unnamed.link).toBe('domino://app?c=x')
  })

  it('a link of exactly the limit is built; one char more is refused with no link at all', () => {
    const max = MAX_SHARE_LINK_CHARS
    const head = 'domino://X?c=' // name 'X' encodes to itself, so this is the real prefix
    const exact = 'a'.repeat(max - head.length)
    const ok = buildShareLink('X', exact, max)
    expect(ok.ok).toBe(true)
    if (!ok.ok) throw new Error('unreachable')
    expect(ok.link.length).toBe(max)

    const over = buildShareLink('X', exact + 'a', max)
    expect(over.ok).toBe(false)
    if (over.ok) throw new Error('unreachable')
    // No link exists to be truncated — the numbers are what the dialog shows.
    expect('link' in over).toBe(false)
    expect(over.linkChars).toBe(max + 1)
    expect(over.maxChars).toBe(max)
  })

  it('the limit is injectable, so the boundary is testable without a 32 KB source', () => {
    // 'domino://n?c=' is 13 chars; 'abc' stays 3 under encoding.
    expect(buildShareLink('n', 'abc', 16).ok).toBe(true)
    expect(buildShareLink('n', 'abc', 15).ok).toBe(false)
  })
})

describe('buildDefinitionShareLink (the embed-stripped fallback)', () => {
  it('opens through the receiving parser and equals the original minus the embed', async () => {
    const full = buildShareLink('Guard', EMBED, 300)
    expect(full.ok).toBe(false) // the embed makes this (tiny) file too big
    const def = buildDefinitionShareLink('Guard', EMBED, 300)
    expect(def.ok).toBe(true)
    if (!def.ok) throw new Error('unreachable')

    // The receiver's own door for a pasted link: the inline `?c=` payload.
    const received = await loadDominoText({ type: 'url', url: def.link })
    expect(received).toBe(BASE)

    const original = parseDomino(EMBED)
    const opened = parseDomino(received)
    expect(opened.ok).toBe(true)
    expect(opened.errors).toEqual(original.errors)
    // Everything the app needs except the embedded screens is byte-equal.
    expect(opened.domino).toEqual({ ...original.domino, screens: undefined })
    expect(opened.domino?.meta.name).toBe('Guard')
    expect(original.domino?.screens).toBeDefined()
  })
})

describe('the real-size guard (88.7 KB fixture)', () => {
  it('the fixture is the size that was measured', () => {
    expect(Buffer.byteLength(FIXTURE, 'utf8')).toBeGreaterThanOrEqual(88_000)
    expect(Buffer.byteLength(FIXTURE, 'utf8')).toBeLessThan(89_500)
  })

  it('its inline link blows the limit and is refused; the definition fits', () => {
    const full = buildShareLink('BigExport', FIXTURE)
    expect(full.ok).toBe(false)
    if (full.ok) throw new Error('unreachable')
    // Measured: ~88.9 KB of text, URL-encoding to ~165 KB — five times the line.
    expect(full.linkChars).toBeGreaterThan(MAX_SHARE_LINK_CHARS * 4)

    const def = buildDefinitionShareLink('BigExport', FIXTURE)
    expect(def.ok).toBe(true)
    if (!def.ok) throw new Error('unreachable')
    expect(def.linkChars).toBeLessThan(MAX_SHARE_LINK_CHARS / 4)
  })

  it('the refused file still opens from the fallback link through the real parser', async () => {
    const def = buildDefinitionShareLink('BigExport', FIXTURE)
    if (!def.ok) throw new Error('fallback link was refused')
    const received = await loadDominoText({ type: 'url', url: def.link })
    const opened = parseDomino(received)
    expect(opened.ok).toBe(true)
    const original = parseDomino(FIXTURE)
    expect(opened.errors).toEqual(original.errors)
    expect(opened.domino).toEqual({ ...original.domino, screens: undefined })
  })
})
