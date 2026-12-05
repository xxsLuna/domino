import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ParseResult } from '../domino/types'

const parseSpy = vi.fn()

vi.mock('../domino/parse', () => ({
  parseDomino: (text: string): ParseResult => parseSpy(text)
}))

const { parseCached, __resetSpecCache } = await import('./specCache')

const ok = (marker: string): ParseResult => ({
  ok: true,
  // The cache treats the result as opaque data; a marker stands in for a spec.
  domino: { marker } as unknown as ParseResult['domino'],
  errors: [],
  warnings: []
})

beforeEach(() => {
  __resetSpecCache()
  parseSpy.mockReset()
})

describe('parseCached', () => {
  it('parses each text once and hands the same result back', () => {
    parseSpy.mockReturnValue(ok('a'))
    const first = parseCached('some domino text')
    const second = parseCached('some domino text')
    expect(parseSpy).toHaveBeenCalledTimes(1)
    expect(second).toBe(first)
  })

  it('does not cache failures: a retry sees the fresh diagnostics', () => {
    parseSpy.mockReturnValue({ ok: false, errors: [], warnings: [] })
    parseCached('junk')
    parseCached('junk')
    expect(parseSpy).toHaveBeenCalledTimes(2)
  })

  it('re-parses when the text changed, even at the same length', () => {
    parseSpy.mockReturnValue(ok('a'))
    parseCached('aaaa')
    parseCached('aaab') // same length, different text
    expect(parseSpy).toHaveBeenCalledTimes(2)
  })

  it('evicts the oldest spec beyond the total char budget', () => {
    parseSpy.mockReturnValue(ok('x'))
    const a = '1'.repeat(3_100_000)
    const b = '2'.repeat(3_100_000) // 6.2M > the 6M cache
    parseCached(a)
    parseCached(b)
    parseSpy.mockClear()
    parseCached(b) // b is the newest — still cached
    expect(parseSpy).toHaveBeenCalledTimes(0)
    parseCached(a) // a was evicted to make room for b
    expect(parseSpy).toHaveBeenCalledTimes(1)
  })

  it('touches a hit so the LRU follows use, not just insertion', () => {
    parseSpy.mockReturnValue(ok('x'))
    const a = '1'.repeat(3_000_000)
    const b = '2'.repeat(3_000_000)
    parseCached(a)
    parseCached(b)
    parseSpy.mockClear()
    parseCached(a) // using a bumps it to the front (a hit costs no parse)
    const c = '3'.repeat(3_000_000) // evicts b, not a
    parseCached(c)
    expect(parseSpy).toHaveBeenCalledTimes(1) // only c's parse
    parseSpy.mockClear()
    parseCached(a)
    expect(parseSpy).toHaveBeenCalledTimes(0) // a survived
  })
})
