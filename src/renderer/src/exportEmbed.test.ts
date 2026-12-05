import { describe, expect, it, vi } from 'vitest'
import { dominoFingerprint } from '@core/domino/fingerprint'
import { parseDomino } from '@core/domino/parse'
import { withScreensSection } from '@core/domino/sections'
import type { GraphEdge } from '@core/pageGraph'
import type { UiSpec } from '@core/spec'
import { buildAppExport } from './exportEmbed'
import type { LoadedDomino } from './loadDomino'

/**
 * The export-with-[screens] path must not re-scan the text the open already
 * parsed — and it must keep producing byte-identical output for the files
 * users share.
 */

const TEXT = [
  '[meta]',
  'name = Export Test',
  'home = main',
  '[pages]',
  'main = Main | a purpose | nav'
].join('\n')

const parsed = parseDomino(TEXT)
const fingerprint = dominoFingerprint(parsed.domino!)

const loadedWith = (text?: string): LoadedDomino => ({
  domino: parsed.domino!,
  source: { type: 'text', text: TEXT },
  name: 'Export Test',
  warnings: [],
  ...(text !== undefined ? { text } : {})
})
const loaded = loadedWith(TEXT)

const known = {
  version: 1,
  page: 'main',
  pages: [{ id: 'main', name: 'Main' }],
  blocks: []
} as unknown as UiSpec

const graph: GraphEdge[] = [
  { from: 'main', to: 'main', via: 'save', kind: 'action' }
] as unknown as GraphEdge[]

const expected = (source: string, g: GraphEdge[]): string =>
  withScreensSection(source, { spec: known, graph: g, def: fingerprint }, [
    'Exported with the built app — 1 page(s) and their action links are embedded below.',
    'Anyone opening this file can run the app as-is, with no LLM or API key.'
  ])

describe('buildAppExport', () => {
  it('reuses the parse of the exported text: no second parseDomino', () => {
    const spy = vi.fn(parseDomino)
    const out = buildAppExport(loaded, TEXT, known, [], fingerprint, spy)
    expect(out).not.toBeNull()
    expect(spy).not.toHaveBeenCalled()
    // Byte-identical to what the pre-optimization export produced.
    expect(out).toBe(expected(TEXT, []))
  })

  it('pays for a parse only when the text is not the one that was parsed', () => {
    const spy = vi.fn(parseDomino)
    const sameDef = `; a fresh comment\n${TEXT}\n`
    const out = buildAppExport(loaded, sameDef, known, [], fingerprint, spy)
    expect(spy).toHaveBeenCalledTimes(1)
    expect(out).toBe(expected(sameDef, []))
  })

  it('refuses a text whose definition no longer fits the built screens', () => {
    const other = parseDomino(`${TEXT}\n[actions]\nsave = goto main\n`)
    const spy = vi.fn(() => other)
    // A text that is NOT the one the open parsed (a revalidated cache copy,
    // say): it gets parsed, and the fingerprint decides.
    expect(buildAppExport(loaded, `${TEXT} ; changed\n`, known, [], fingerprint, spy)).toBeNull()
    expect(spy).toHaveBeenCalledTimes(1)
  })

  it('refuses without a definition to compare at all', () => {
    const spy = vi.fn(() => ({ ok: false, errors: [], warnings: [] }))
    expect(buildAppExport(loaded, 'other text', known, [], fingerprint, spy)).toBeNull()
  })

  it('falls back to parsing when the loaded result carries no text', () => {
    const spy = vi.fn(parseDomino)
    const out = buildAppExport(loadedWith(), TEXT, known, [], fingerprint, spy)
    expect(spy).toHaveBeenCalledTimes(1)
    expect(out).toBe(expected(TEXT, []))
  })

  it('embeds the observed graph and replaces a previous embed', () => {
    const out = buildAppExport(loaded, TEXT, known, graph, fingerprint, vi.fn())!
    expect(out).toContain('graph = ')
    expect(out).toBe(expected(TEXT, graph))
    // A re-export of an export: exactly one [screens] section in the end.
    const again = buildAppExport(loadedWith(out), out, known, graph, fingerprint, vi.fn())!
    expect(again.match(/^\[screens\]/gm)).toHaveLength(1)
    expect(again).toBe(out)
  })
})
