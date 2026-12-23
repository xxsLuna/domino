import { describe, expect, it, vi } from 'vitest'

// The loader's platform/i18n edges need a browser; the parsing contract
// under test doesn't.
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

const { DominoLoadError, UnopenableDominoError, loadAndParse, parseLoaded } = await import(
  './loadDomino'
)
// The class arrives via dynamic import (a value binding), so the type is
// re-derived from the module for the error-shape assertions below.
type DominoLoadErr = import('./loadDomino').DominoLoadError

const FILE = [
  '[meta]',
  'name = Shop',
  'home = main',
  'colour = red',
  '[pages]',
  'main = Main | | nav',
  '[data]',
  'orders = POST /orders',
  '[actions]',
  'go = goto checkout'
].join('\n')

describe('loadDomino warnings', () => {
  it('surfaces non-fatal parse warnings on the loaded result', async () => {
    const loaded = await loadAndParse({ type: 'text', text: FILE })
    expect(loaded.name).toBe('Shop')
    const msgs = loaded.warnings.map((w) => `${w.line}: ${w.message}`)
    expect(msgs).toHaveLength(3)
    expect(msgs[0]).toMatch(/^4: \[meta\] unknown key "colour"/)
    expect(msgs[1]).toMatch(/^8: \[data\] orders: POST is not allowed/)
    expect(msgs[2]).toMatch(/^10: \[actions\] go: goto "checkout" is not a page in \[pages\]/)
  })

  it('parseLoaded matches loadAndParse and returns null for a fatal file', () => {
    expect(parseLoaded(FILE, { type: 'text', text: FILE })?.warnings).toHaveLength(3)
    // The exact text it was parsed from travels along (export/share use it).
    expect(parseLoaded(FILE, { type: 'text', text: FILE })?.text).toBe(FILE)
    expect(parseLoaded('[meta]\nhome = x\n', { type: 'text', text: '' })).toBeNull()
  })

  it('still fails with diagnostics when the file cannot open', async () => {
    await expect(loadAndParse({ type: 'text', text: '[api]\n' })).rejects.toBeInstanceOf(
      DominoLoadError
    )
  })
})

describe('loadDomino [api] base_url fence', () => {
  const fileWith = (baseUrl: string): string =>
    [
      '[meta]',
      'name = Box',
      'home = main',
      '[api]',
      `base_url = ${baseUrl}`,
      'allow = /x',
      '[data]',
      'x = GET /x'
    ].join('\n')
  const TEXT = { type: 'text' as const, text: '' }

  it('refuses a file whose backend is cloud metadata, with the translated message', () => {
    expect(() => parseLoaded(fileWith('http://169.254.169.254'), TEXT)).toThrow(DominoLoadError)
    try {
      parseLoaded(fileWith('http://169.254.169.254'), TEXT)
      expect.unreachable('a metadata backend must not open')
    } catch (err) {
      // i18n is mocked to the key itself: the message IS the catalog key, so the
      // user never sees the guard's raw English.
      expect((err as Error).message).toBe('net.blockedTarget')
    }
  })

  it('opens the local and LAN backends files actually use', () => {
    for (const base of [
      'http://127.0.0.1:8787',
      'http://localhost:3000',
      'http://192.168.1.20:8000',
      'http://nas.local:8080',
      'https://api.example.com'
    ]) {
      expect(parseLoaded(fileWith(base), TEXT)?.domino.api.baseUrl, base).toBe(base)
    }
  })

  it('fails the same way through loadAndParse (so every open path fences)', async () => {
    await expect(
      loadAndParse({ type: 'text', text: fileWith('https://crm.internal') })
    ).rejects.toBeInstanceOf(DominoLoadError)
  })

  it('carries the policy reason as detail, never in the sentence', () => {
    try {
      parseLoaded(fileWith('http://169.254.169.254'), TEXT)
      expect.unreachable('a metadata backend must not open')
    } catch (err) {
      const e = err as DominoLoadErr
      // Message = the translated phrase alone; the guard's own words (host
      // class) sit in the collapsed detail the UI can hide.
      expect(e.message).toBe('net.blockedTarget')
      expect(e.message).not.toContain('private')
      expect(e.detail).toContain('private')
    }
  })

  it('names the unparseable file in the message and keeps the lines as detail', async () => {
    const err = await loadAndParse({ type: 'text', text: '[api]\n' }).catch((e: unknown) => e)
    const e = err as DominoLoadErr
    expect(e).toBeInstanceOf(DominoLoadError)
    expect(e.message).toBe('load.parseFailShort')
    // The per-line findings (parser wording) are the collapsible second line.
    expect(e.detail).toBe('load.parseFail')
    expect(e.diagnostics.length).toBeGreaterThan(0)
  })
})

describe('unopenable classification (issue #33)', () => {
  it('a file whose body has no screens is unopenable — the dialog case', async () => {
    await expect(loadAndParse({ type: 'text', text: '[api]\n' })).rejects.toBeInstanceOf(
      UnopenableDominoError
    )
  })

  it('a refused backend fence is NOT unopenable: the banner says why', async () => {
    const file = [
      '[meta]',
      'name = Box',
      'home = main',
      '[api]',
      'base_url = https://crm.internal',
      'allow = /x',
      '[data]',
      'x = GET /x'
    ].join('\n')
    const err = await loadAndParse({ type: 'text', text: file }).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(DominoLoadError)
    expect(err).not.toBeInstanceOf(UnopenableDominoError)
  })
})
