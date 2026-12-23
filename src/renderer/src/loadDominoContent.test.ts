import { describe, expect, it, vi } from 'vitest'

/**
 * Android document hand-off: "Open with" delivers a content://… (or legacy
 * file://…) URI the WebView cannot fetch itself. The loader must hand the
 * exact URI to the native reader — NOT let the bare-host fallback rewrite it
 * into `domino://content://…` (the regression this file pins down) — refuse
 * files whose received name is not *.domino before parsing anything, and
 * enforce the parser's size cap on what the native side returned.
 */

const mock: {
  native: boolean
  doc: { name: string; text: string } | Error | null
  reads: Array<{ uri: string; maxBytes: number }>
} = { native: true, doc: null, reads: [] }

vi.mock('./platform', () => {
  const store = new Map<string, string>()
  return {
    isElectron: () => false,
    isNativeMobile: () => mock.native,
    getStorage: () => ({
      get: async (k: string) => store.get(k) ?? null,
      set: async (k: string, v: string) => void store.set(k, v),
      remove: async (k: string) => void store.delete(k)
    })
  }
})
vi.mock('./i18n', () => ({ t: (key: string) => key }))
vi.mock('./nativeDocument', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./nativeDocument')>()
  return {
    ...actual,
    readNativeDocument: async (uri: string, maxBytes: number) => {
      mock.reads.push({ uri, maxBytes })
      if (mock.doc instanceof Error) throw mock.doc
      if (!mock.doc) throw new Error('no document staged')
      return mock.doc
    }
  }
})

const { DominoLoadError, UnopenableDominoError, loadAndParse, MAX_DOMINO_CHARS } = await import(
  './loadDomino'
)
const { isNativeDocumentUrl } = await import('./nativeDocument')

const FILE = ['[meta]', 'name = Shop', 'home = main', '[pages]', 'main = Main'].join('\n')

describe('loadDomino document hand-off', () => {
  it('reads a content:// document at its exact URI — no domino:// rewrite', async () => {
    mock.doc = { name: 'crm.domino', text: FILE }
    const uri = 'content://ui.domino.runtime.fileprovider/shared/crm.domino'
    const loaded = await loadAndParse({ type: 'url', url: uri })
    expect(loaded.name).toBe('Shop')
    // The rewrite bug in full: the URI reaching the native reader must be the
    // one the intent carried, not domino://content://…, and it must carry the
    // parser's own size cap.
    expect(mock.reads).toEqual([{ uri, maxBytes: MAX_DOMINO_CHARS }])
  })

  it('reads a file:// hand-off through the same native path', async () => {
    mock.doc = { name: 'a.domino', text: FILE }
    const loaded = await loadAndParse({ type: 'url', url: 'file:///sdcard/a.domino' })
    expect(loaded.name).toBe('Shop')
    expect(mock.reads.at(-1)?.uri).toBe('file:///sdcard/a.domino')
  })

  it('refuses a received name that is not *.domino, without trying to parse it', async () => {
    mock.doc = { name: 'notes.txt', text: 'plain text that could never parse' }
    await expect(
      loadAndParse({ type: 'url', url: 'content://x/documents/notes.txt' })
    ).rejects.toThrow('load.notDomino')
  })

  it('refuses even a valid domino body when the received name is not *.domino', async () => {
    mock.doc = { name: 'readme.txt', text: FILE }
    await expect(
      loadAndParse({ type: 'url', url: 'content://x/documents/readme.txt' })
    ).rejects.toThrow('load.notDomino')
  })

  it('enforces the parser size cap on the text the plugin returned', async () => {
    mock.doc = { name: 'big.domino', text: 'x'.repeat(MAX_DOMINO_CHARS) }
    await expect(
      loadAndParse({ type: 'url', url: 'content://x/documents/big.domino' })
    ).rejects.toThrow('load.tooBigUrl')
  })

  it('maps the plugin TOO_BIG rejection to the same message', async () => {
    mock.doc = new Error('TOO_BIG')
    await expect(
      loadAndParse({ type: 'url', url: 'content://x/documents/big.domino' })
    ).rejects.toThrow('load.tooBigUrl')
  })

  it('surfaces other native failures as a readable refusal', async () => {
    mock.doc = new Error('READ_FAIL:unreadable uri')
    await expect(
      loadAndParse({ type: 'url', url: 'content://x/y/z.domino' })
    ).rejects.toBeInstanceOf(DominoLoadError)
  })

  it('outside the phone shell a content:// source fails as desktop-only', async () => {
    mock.native = false
    mock.doc = { name: 'crm.domino', text: FILE }
    await expect(
      loadAndParse({ type: 'url', url: 'content://x/documents/crm.domino' })
    ).rejects.toThrow('load.desktopOnly')
    mock.native = true
  })

  it('every hand-off refusal that leaves the file unopenable raises the dialog class', async () => {
    // The My Files case (issue #33): the file reached the app and still has
    // no screens — name refused, unreadable stream, size cap. Each must
    // arrive as UnopenableDominoError so the shell answers with the dialog.
    const cases: Array<{ doc: { name: string; text: string } | Error; key: string }> = [
      { doc: { name: 'notes.txt', text: 'hello' }, key: 'load.notDomino' },
      { doc: new Error('READ_FAIL:unreadable uri'), key: 'load.docFail' },
      { doc: new Error('TOO_BIG'), key: 'load.tooBigUrl' },
      { doc: { name: 'junk.domino', text: '[api]\n' }, key: 'load.parseFailShort' }
    ]
    for (const c of cases) {
      mock.doc = c.doc
      const err = await loadAndParse({ type: 'url', url: 'content://x/documents/f' }).catch(
        (e: unknown) => e
      )
      expect(err, c.key).toBeInstanceOf(UnopenableDominoError)
      expect((err as Error).message, c.key).toBe(c.key)
    }
  })

  it('desktop-only is NOT the dialog case: it is a platform answer, not a bad file', async () => {
    mock.native = false
    mock.doc = { name: 'crm.domino', text: FILE }
    const err = await loadAndParse({ type: 'url', url: 'content://x/documents/crm.domino' }).catch(
      (e: unknown) => e
    )
    mock.native = true
    expect(err).toBeInstanceOf(DominoLoadError)
    expect(err).not.toBeInstanceOf(UnopenableDominoError)
  })
})

describe('isNativeDocumentUrl', () => {
  it('accepts exactly the document schemes', () => {
    expect(isNativeDocumentUrl('content://a/b')).toBe(true)
    expect(isNativeDocumentUrl('file:///sdcard/x.domino')).toBe(true)
    expect(isNativeDocumentUrl(' CONTENT://a ')).toBe(true)
    expect(isNativeDocumentUrl('domino://a.domino')).toBe(false)
    expect(isNativeDocumentUrl('https://x/y.domino')).toBe(false)
    // The nonsense the old rewrite produced must not look like a document.
    expect(isNativeDocumentUrl('domino://content://a/b')).toBe(false)
  })
})
