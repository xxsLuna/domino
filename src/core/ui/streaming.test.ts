import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'
import type { CardNode, PageSpec, UiSpec } from '../spec'
import { changedNodeIds, fallbackSkeletonPage, skeletonFromPage, streamView } from './streaming'

const node = (
  id: string,
  y: number,
  props: Record<string, unknown> = {},
  grid = true
): CardNode => ({
  name: 'Card',
  id,
  props,
  ...(grid ? { grid: { x: 0, y, w: 12, h: 1 } } : {})
})
const spec = (page: string, layout: CardNode[]): UiSpec => ({
  version: 1,
  page,
  pages: [{ id: page, name: page, layout }]
})
const ids = (v: ReturnType<typeof streamView>) => v.spec.pages[0].layout.map((n) => n.id)

describe('streamView', () => {
  it('streams a new page from scratch with the last node pending', () => {
    const preview = spec('leads', [node('a', 0), node('b', 1)])
    const v = streamView(spec('main', [node('x', 0)]), preview)
    expect(ids(v)).toEqual(['a', 'b'])
    expect(v.pending?.id).toBe('b')
  })

  it('hides a streaming node until its grid position arrives', () => {
    const preview = spec('leads', [node('a', 0), node('b', 1, {}, false)])
    const v = streamView(null, preview)
    expect(v.hidden?.id).toBe('b')
    expect(v.pending).toBeUndefined()
  })

  it('keeps the current screen during a same-page update', () => {
    const current = spec('leads', [
      node('head', 0),
      node('table', 1, { rows: 8 }),
      node('pages', 2)
    ])
    // Only the header has streamed so far, and the table is mid-way.
    const preview = spec('leads', [
      node('head', 0, { title: 'new' }),
      node('table', 1, { rows: 2 })
    ])
    const v = streamView(current, preview)
    expect(ids(v)).toEqual(['head', 'table', 'pages'])
    const layout = v.spec.pages[0].layout
    expect(layout[0].props).toEqual({ title: 'new' })
    // The half-streamed table keeps showing its complete current version.
    expect(layout[1].props).toEqual({ rows: 8 })
    expect(v.pending).toBeUndefined()
  })

  it('appends new nodes of a same-page update, placeholder for the streaming one', () => {
    const current = spec('leads', [node('head', 0)])
    const preview = spec('leads', [node('head', 0), node('alert', 1), node('table', 2)])
    const v = streamView(current, preview)
    expect(ids(v)).toEqual(['head', 'alert', 'table'])
    expect(v.pending?.id).toBe('table')
  })

  it('gives a new-page preview a state map before its `state` streams in', () => {
    // No state anywhere yet: an empty map, so bindings resolve to nothing.
    const fresh = streamView(spec('main', [node('x', 0)]), spec('leads', [node('a', 0)]))
    expect(fresh.spec.state).toEqual({})
    // The current screen's values carry over meanwhile…
    const current = { ...spec('main', [node('x', 0)]), state: { q: 'acme' } }
    expect(streamView(current, spec('leads', [node('a', 0)])).spec.state).toEqual({ q: 'acme' })
    // …and the preview's own state wins once it arrives.
    const own = { ...spec('leads', [node('a', 0)]), state: { q: '' } }
    expect(streamView(current, own).spec.state).toEqual({ q: '' })
  })
})

/**
 * Id churn: the model re-renders the same page with every node id rewritten.
 * The preview must never show a block twice, never blank one, and must leave
 * the final landing exactly as the strict spec says.
 */
describe('streamView under id churn', () => {
  let log: MockInstance
  beforeEach(() => {
    log = vi.spyOn(console, 'log').mockImplementation(() => {})
  })
  afterEach(() => log.mockRestore())

  const cn = (
    name: string,
    id: string,
    y: number,
    props: Record<string, unknown> = {}
  ): CardNode => ({ name, id, props, grid: { x: 0, y, w: 12, h: 1 } })
  const current = spec('leads', [
    cn('PageHeader', 'h1', 0, { title: 'Leads' }),
    cn('Table', 't1', 1, { rows: 4 }),
    cn('StatCard', 's1', 2)
  ])
  const page = (s: UiSpec): PageSpec => s.pages[0]
  const names = (v: ReturnType<typeof streamView>): string[] =>
    page(v.spec)
      .layout.map((n) => n.name)
      .sort()
  // The same three blocks with all ids rewritten, arriving node by node: the
  // preview after `upto` nodes have streamed in.
  const stage = (upto: number): UiSpec =>
    spec(
      'leads',
      [
        cn('PageHeader', 'h2', 0, { title: 'Leads' }),
        cn('Table', 't2', 1, { rows: 8 }),
        cn('StatCard', 's2', 2)
      ].slice(0, upto)
    )
  // Preview slots filled with a different block than the one they held.
  const mispaired = (v: ReturnType<typeof streamView>, base: UiSpec): number =>
    page(v.spec)
      .layout.slice(0, page(base).layout.length)
      .filter((n, i) => n.name !== page(base).layout[i].name).length

  it('a churned re-render never duplicates a block mid-turn', () => {
    for (const upto of [1, 2, 3]) {
      const v = streamView(current, stage(upto))
      // one header, not two — and no extra node beside an old self
      expect(names(v)).toEqual(['PageHeader', 'StatCard', 'Table'])
      expect(page(v.spec).layout).toHaveLength(3)
      expect(mispaired(v, current)).toBe(0)
      expect(v.pending).toBeUndefined() // the old version stays visible until landing
      expect(v.hidden).toBeUndefined()
    }
  })

  it('is pure: previews leave both specs untouched and the landing stays byte-exact', () => {
    const beforeCurrent = structuredClone(current)
    const final = stage(3)
    const beforeFinal = structuredClone(final)
    const strict = JSON.stringify(final)
    for (const upto of [1, 2]) streamView(current, stage(upto))
    const v = streamView(current, final)
    expect(current).toEqual(beforeCurrent)
    expect(final).toEqual(beforeFinal)
    // Every placed node IS the incoming spec's own object; only the node still
    // streaming shows its old version. The runtime renders the (untouched)
    // strict spec at landing, so the final page is that spec byte for byte.
    const landed = page(final).layout
    expect(page(v.spec).layout.filter((n, i) => n !== landed[i])).toEqual([page(current).layout[2]])
    expect(JSON.stringify(final)).toBe(strict)
  })

  it('an inserted block, alone or with churn, never lands in the wrong slot', () => {
    const banner = cn('Banner', 'b2', 0, { text: 'Saved' })
    // Insertion at the top, ids stable: the new block appends, slots hold.
    const keep = streamView(current, spec('leads', [banner, ...page(current).layout]))
    expect(mispaired(keep, current)).toBe(0)
    expect(page(keep.spec).layout.map((n) => n.id)).toEqual(['h1', 't1', 's1', 'b2'])
    // Insertion at the top while every surviving id churns: still zero
    // mispairings — the Banner where the header sat breaks the name sequence,
    // so nothing pairs and the whole incoming page only appends. Blocks show
    // twice until landing, because a wrong pairing is worse than a duplicate.
    const churn = streamView(
      current,
      spec('leads', [
        banner,
        cn('PageHeader', 'h2', 0, { title: 'Leads' }),
        cn('Table', 't2', 1, { rows: 8 })
      ])
    )
    expect(mispaired(churn, current)).toBe(0)
    expect(page(churn.spec).layout.map((n) => n.name)).toEqual([
      'PageHeader',
      'Table',
      'StatCard',
      'Banner',
      'PageHeader',
      'Table'
    ])
    expect(page(churn.spec).layout.map((n) => n.id)).toEqual(['h1', 't1', 's1', 'b2', 'h2', 't2'])
    expect(churn.pending?.id).toBe('t2') // the appended tail still streams
  })

  it('a full churn of a repeated name never grows the visible page', () => {
    // A card grid re-rendered with every id rewritten: eight same-name cards.
    // The old strict same-count guard made each arriving card look brand-new
    // while the stream carried fewer copies than the page held, so the grid
    // showed 9, 10 … 15 cards for a whole turn. At no stage may the visible
    // count exceed the old one now.
    const cards = (p: string, upto: number): CardNode[] =>
      Array.from({ length: upto }, (_, i) => cn('LeadCard', `${p}${i}`, i))
    const before = spec('leads', cards('o', 8))
    for (let upto = 1; upto <= 8; upto++) {
      const v = streamView(before, spec('leads', cards('n', upto)))
      expect(page(v.spec).layout).toHaveLength(8)
      expect(mispaired(v, before)).toBe(0)
      expect(v.pending).toBeUndefined() // the old version stays visible until landing
      expect(v.hidden).toBeUndefined()
    }
    // Every arrived card sits in its own old slot; only the one still
    // streaming shows its current version until the final landing.
    const v = streamView(before, spec('leads', cards('n', 8)))
    expect(page(v.spec).layout.map((n) => n.id)).toEqual([
      'n0',
      'n1',
      'n2',
      'n3',
      'n4',
      'n5',
      'n6',
      'o7'
    ])
  })

  it('a churned block whose placement differs refuses the pairing', () => {
    // A block inserted at the very top reflows the surviving cards' grids by
    // one row. Index matching would then pair every card with the wrong old
    // slot, so disagreeing grids refuse the pairing and the cards append
    // instead — an inserted block cannot shift the pairing.
    const before = spec(
      'leads',
      [0, 1, 2].map((i) => cn('LeadCard', `o${i}`, i))
    )
    const shifted = spec(
      'leads',
      [0, 1, 2].map((i) => ({
        ...cn('LeadCard', `n${i}`, i),
        grid: { x: 0, y: i + 1, w: 12, h: 1 }
      }))
    )
    const v = streamView(before, shifted)
    expect(page(v.spec).layout.map((n) => n.id)).toEqual(['o0', 'o1', 'o2', 'n0', 'n1', 'n2'])
    expect(mispaired(v, before)).toBe(0)
    expect(v.pending?.id).toBe('n2')
    // A grid-less node may not take a grid-bearing slot either: placement
    // conditions skip only when neither side has a grid, so this stream is
    // refused and waits, hidden, for its own position to arrive.
    const bare = streamView(before, spec('leads', [{ name: 'LeadCard', id: 'n0' }]))
    expect(page(bare.spec).layout.map((n) => n.id)).toEqual(['o0', 'o1', 'o2'])
    expect(bare.hidden?.id).toBe('n0')
  })

  it('a same-name sequence beyond a prefix keeps the old and appends the new', () => {
    const twin = spec('leads', [cn('StatCard', 's1', 1), cn('StatCard', 's2', 2)])
    // Same name, more copies: the stream is LONGER than the page, so it is no
    // prefix and nothing pairs — the whole stream appends beside its old
    // selves (duplicates acceptable, mispairings not), placeholder on the tail.
    const more = streamView(
      twin,
      spec('leads', [cn('StatCard', 'x1', 1), cn('StatCard', 'x2', 2), cn('StatCard', 'x3', 3)])
    )
    expect(page(more.spec).layout.map((n) => n.id)).toEqual(['s1', 's2', 'x1', 'x2', 'x3'])
    expect(more.pending?.id).toBe('x3')
    // Same name, fewer copies streamed so far: a streaming PREFIX aligns, so
    // this copy already holds the first slot's position — and while it
    // streams, the old self stays visible. The strict same-count guard used to
    // append it here beside its old self; that doubling is what this replaces.
    const few = streamView(twin, spec('leads', [cn('StatCard', 'x1', 1)]))
    expect(page(few.spec).layout.map((n) => n.id)).toEqual(['s1', 's2'])
    expect(few.pending).toBeUndefined()
    expect(few.hidden).toBeUndefined()
    // Counts agree but an id match already claimed the only candidate slot.
    const crossed = streamView(
      twin,
      spec('leads', [cn('StatCard', 'x1', 1), cn('StatCard', 's1', 2)])
    )
    expect(page(crossed.spec).layout.map((n) => n.id)).toEqual(['s1', 's2', 'x1'])
  })

  it('probes a pure id churn: one line per episode, counted in ids', () => {
    // A normal update first, so an earlier test's episode cannot mask this one.
    streamView(current, spec('leads', [cn('PageHeader', 'h1', 0), cn('Table', 't2', 1)]))
    expect(log).not.toHaveBeenCalled()
    streamView(current, stage(2))
    expect(log).toHaveBeenCalledTimes(1) // ids counted, not layout length
    // No reorder: the reorder token is carried only by a line that flagged
    // one; the undetectable floor is printed on every line.
    expect(log).toHaveBeenCalledWith(
      '[domino-churn] page=leads incomingIds=2 prevIds=3 reorder_undetectable=1'
    )
    log.mockClear()
    // Later previews of the same episode stay quiet: per-preview filled a
    // logcat ring buffer and the count would not be one line per turn.
    streamView(current, stage(3))
    expect(log).not.toHaveBeenCalled()
    // A normal update re-arms the probe; the next churn episode logs again…
    streamView(current, spec('leads', [cn('PageHeader', 'h1', 0), cn('Table', 't2', 1)]))
    streamView(current, stage(3))
    expect(log).toHaveBeenCalledTimes(1)
    log.mockClear()
    // …and a stream that has not carried two ids yet is never a churn signal.
    streamView(current, stage(1))
    expect(log).not.toHaveBeenCalled()
  })

  it('flags a reorder in the probe line', () => {
    // Same blocks in the other order, churned ids: the matched slot carries
    // another old slot's text — whitespace normalised, case and digits kept
    // — so content moved. Text only: a slot whose nodes carry no props.text
    // has nothing to compare, is excluded, and feeds reorder_undetectable,
    // keeping the number a lower bound. No text ever reaches the log.
    const pair = spec('leads', [
      cn('LeadCard', 'o1', 0, { text: 'A' }),
      cn('LeadCard', 'o2', 1, { text: 'B  two' })
    ])
    streamView(pair, spec('leads', [cn('LeadCard', 'o1', 0, { text: 'A' })])) // re-arm the probe
    streamView(
      pair,
      spec('leads', [
        cn('LeadCard', 'n1', 0, { text: ' B\n\ttwo ' }),
        cn('LeadCard', 'n2', 1, { text: 'A' })
      ])
    )
    expect(log).toHaveBeenCalledTimes(1)
    expect(log).toHaveBeenCalledWith(expect.stringContaining('reorder=1 reorder_undetectable=0'))
    // A churn that rewrites ids and values finds no text match elsewhere:
    // no reorder token at all, and its text-less slots count as undetectable.
    streamView(current, spec('leads', [cn('PageHeader', 'h1', 0)])) // re-arm
    log.mockClear()
    streamView(current, stage(3))
    expect(log).toHaveBeenCalledTimes(1)
    expect(log).toHaveBeenCalledWith(expect.stringContaining('reorder_undetectable=2'))
    expect(log).not.toHaveBeenCalledWith(expect.stringContaining('reorder=1'))
  })

  it('a swap of text-less nodes reads through the content keys', () => {
    // The case the text proxy cannot see: two Charts with different props
    // swap slots and neither node carries props.text, so the proxy has no
    // voice (the props-JSON fallback that once "compared" them mis-flagged).
    // The pair is content-identical minus placement, so the content keys see
    // the move: the swap absorbs (the old page holds until the strict spec
    // lands the new order) and the fingerprint verdict rides the reorder
    // line, counted in cells — no text ever reaches either log.
    const dash = spec('leads', [
      cn('Chart', 'c1', 0, { series: 'north' }),
      cn('Chart', 'c2', 1, { series: 'south' }),
      cn('StatCard', 's1', 2)
    ])
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    try {
      streamView(dash, spec('leads', [cn('Chart', 'c1', 0, { series: 'north' })])) // re-arm
      log.mockClear()
      const v = streamView(
        dash,
        spec('leads', [
          cn('Chart', 'n1', 0, { series: 'south' }),
          cn('Chart', 'n2', 1, { series: 'north' }),
          cn('StatCard', 's2', 2)
        ])
      )
      // Absorbed whole: the preview keeps the old page, nothing doubled.
      expect(page(v.spec).layout.map((n) => n.id)).toEqual(['c1', 'c2', 's1'])
      expect(v.pending).toBeUndefined()
      expect(v.hidden).toBeUndefined()
      // The proxy line has no slots to speak of; the reorder line decides.
      expect(log).toHaveBeenCalledTimes(1)
      expect(log).toHaveBeenCalledWith(
        '[domino-churn] page=leads incomingIds=3 prevIds=3 reorder_undetectable=0'
      )
      expect(info).toHaveBeenCalledTimes(1)
      expect(info).toHaveBeenCalledWith('[domino-churn] reorder page=leads moved=2')
    } finally {
      info.mockRestore()
    }
  })

  it('absorbs a pure reorder across the whole stream and counts it once', () => {
    // The #39 residual risk: same names, same count, order only changed, ids
    // re-drawn. Index pairing would write each card's new version onto
    // ANOTHER card's slot while its old self still shows in its own — the
    // moved card twice, the last one missing, for a beat. Absorbing holds
    // the old page at every stage of the stream; the new order arrives with
    // the strict spec at landing. The counter counts cells whose content
    // sits at another slot (here: the swapped ends; the held middle is none).
    const board = spec('leads', [
      cn('LeadCard', 'o1', 0, { text: 'A' }),
      cn('LeadCard', 'o2', 1, { text: 'B' }),
      cn('LeadCard', 'o3', 2, { text: 'C' })
    ])
    const sorted = [
      cn('LeadCard', 'n3', 0, { text: 'C' }),
      cn('LeadCard', 'n2', 1, { text: 'B' }),
      cn('LeadCard', 'n1', 2, { text: 'A' })
    ]
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    try {
      streamView(board, spec('leads', [cn('LeadCard', 'o1', 0, { text: 'A' })])) // re-arm
      log.mockClear()
      for (const upto of [1, 2, 3]) {
        const v = streamView(board, spec('leads', sorted.slice(0, upto)))
        expect(page(v.spec).layout.map((n) => n.id)).toEqual(['o1', 'o2', 'o3'])
        expect(mispaired(v, board)).toBe(0)
        expect(v.pending).toBeUndefined() // nothing blanks before the landing
        expect(v.hidden).toBeUndefined()
      }
      expect(log).toHaveBeenCalledTimes(1) // still one episode line…
      expect(log).toHaveBeenCalledWith(
        expect.stringContaining('incomingIds=2 prevIds=3 reorder_undetectable=0')
      )
      expect(log).not.toHaveBeenCalledWith(expect.stringContaining('reorder=1'))
      // …and one reorder line, on the same throttle gate. The line printed
      // when TWO cards had streamed — moved counts the cells observed on
      // another slot then (the first card only: the swap's other half was
      // still the streaming tail), a lower bound like the undetectable floor.
      expect(info).toHaveBeenCalledTimes(1)
      expect(info).toHaveBeenCalledWith('[domino-churn] reorder page=leads moved=1')
    } finally {
      info.mockRestore()
    }
  })

  it('a reorder that also edits content pairs positionally and counts nothing', () => {
    // The safety rule against reading an edit as a move: same cards, other
    // order, but one card's text changed too — the content-key bijection
    // breaks, so nothing absorbs. The existing positional pairing runs and
    // the reorder line stays silent.
    const board = spec('leads', [
      cn('LeadCard', 'o1', 0, { text: 'A' }),
      cn('LeadCard', 'o2', 1, { text: 'B' }),
      cn('LeadCard', 'o3', 2, { text: 'C' })
    ])
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    try {
      streamView(board, spec('leads', [cn('LeadCard', 'o1', 0, { text: 'A' })])) // re-arm
      log.mockClear()
      const v = streamView(
        board,
        spec('leads', [
          cn('LeadCard', 'n3', 0, { text: 'C!' }),
          cn('LeadCard', 'n2', 1, { text: 'B' }),
          cn('LeadCard', 'n1', 2, { text: 'A' })
        ])
      )
      // Existing path: the name-prefix pairing, streaming tail kept whole.
      expect(page(v.spec).layout.map((n) => n.id)).toEqual(['n3', 'n2', 'o3'])
      expect(v.pending).toBeUndefined()
      expect(log).toHaveBeenCalledTimes(1)
      expect(log).toHaveBeenCalledWith(
        '[domino-churn] page=leads incomingIds=3 prevIds=3 reorder_undetectable=0'
      )
      expect(info).not.toHaveBeenCalled()
    } finally {
      info.mockRestore()
    }
  })

  it('a churn that adds or deletes a block keeps the existing path', () => {
    // No content-key bijection (an added block has no twin) and no shift of
    // survivors (a tail deletion) both leave the name-sequence pairing
    // untouched and the reorder line silent.
    const board = spec('leads', [
      cn('LeadCard', 'o1', 0, { text: 'A' }),
      cn('LeadCard', 'o2', 1, { text: 'B' })
    ])
    const board3 = spec('leads', [
      cn('LeadCard', 'o1', 0, { text: 'A' }),
      cn('LeadCard', 'o2', 1, { text: 'B' }),
      cn('LeadCard', 'o3', 2, { text: 'C' })
    ])
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    try {
      // Reorder-shaped stream PLUS a new block: nothing pairs, all appends.
      streamView(board, spec('leads', [cn('LeadCard', 'o1', 0, { text: 'A' })])) // re-arm
      log.mockClear()
      const added = streamView(
        board,
        spec('leads', [
          cn('LeadCard', 'n2', 0, { text: 'B' }),
          cn('LeadCard', 'n1', 1, { text: 'A' }),
          cn('Banner', 'b2', 2, { text: 'Saved' })
        ])
      )
      expect(page(added.spec).layout.map((n) => n.id)).toEqual(['o1', 'o2', 'n2', 'n1', 'b2'])
      expect(added.pending?.id).toBe('b2')
      expect(info).not.toHaveBeenCalled()
      // Tail deletion: survivors hold their slots — a plain churn pairs, the
      // removed card keeps showing until the strict spec lands.
      streamView(board3, spec('leads', [cn('LeadCard', 'o1', 0, { text: 'A' })])) // re-arm
      log.mockClear()
      const deleted = streamView(
        board3,
        spec('leads', [
          cn('LeadCard', 'n1', 0, { text: 'A' }),
          cn('LeadCard', 'n2', 1, { text: 'B' })
        ])
      )
      expect(page(deleted.spec).layout.map((n) => n.id)).toEqual(['n1', 'o2', 'o3'])
      expect(deleted.pending).toBeUndefined()
      expect(info).not.toHaveBeenCalled()
    } finally {
      info.mockRestore()
    }
  })

  it('flags a moved text that differs only by whitespace', () => {
    // The miss the raw-text comparison caused: 'Bob ' moved to another slot,
    // differing only in whitespace. Whitespace runs fold to one space and the
    // ends trim, while case and digits stay — so the move flags, both slots
    // have text (nothing undetectable), and the floor prints even at 0.
    const board = spec('leads', [
      cn('LeadCard', 'o1', 0, { text: 'Alice' }),
      cn('LeadCard', 'o2', 1, { text: 'Bob' }),
      cn('LeadCard', 'o3', 2, { text: 'Carol' })
    ])
    streamView(board, spec('leads', [cn('LeadCard', 'o1', 0, { text: 'Alice' })])) // re-arm
    log.mockClear()
    streamView(
      board,
      spec('leads', [
        cn('LeadCard', 'n1', 0, { text: 'Bob ' }),
        cn('LeadCard', 'n2', 1, { text: 'Alice' }),
        cn('LeadCard', 'n3', 2, { text: 'Carol' })
      ])
    )
    expect(log).toHaveBeenCalledTimes(1)
    expect(log).toHaveBeenCalledWith(
      '[domino-churn] page=leads incomingIds=3 prevIds=3 reorder=1 reorder_undetectable=0'
    )
  })

  it('a text-less slot stays undetectable beside a flagged reorder', () => {
    // One churn, both verdicts on one line: the moved LeadCard text says
    // reorder, the ImageCard has no text to speak — a props-JSON fallback
    // would have "compared" it and shrunk the count, so it must land in
    // reorder_undetectable instead. The streaming tail (the second LeadCard)
    // is not a matched slot yet and is counted by neither.
    const mixed = spec('leads', [
      cn('ImageCard', 'o3', 0, { src: '/a.png' }),
      cn('LeadCard', 'o1', 1, { text: 'A' }),
      cn('LeadCard', 'o2', 2, { text: 'B' })
    ])
    // A one-id stream is no churn signal: this only re-arms the probe.
    streamView(mixed, spec('leads', [cn('ImageCard', 'o3', 0, { src: '/a.png' })]))
    log.mockClear()
    streamView(
      mixed,
      spec('leads', [
        cn('ImageCard', 'n3', 0, { src: '/b.png' }),
        cn('LeadCard', 'n1', 1, { text: 'B' }),
        cn('LeadCard', 'n2', 2, { text: 'A' })
      ])
    )
    expect(log).toHaveBeenCalledTimes(1)
    expect(log).toHaveBeenCalledWith(expect.stringContaining('reorder=1 reorder_undetectable=1'))
  })

  it('re-reports a churn episode that outlives the two-second throttle', () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000)
    try {
      // A normal update first, so an earlier test's episode cannot mask this one.
      streamView(current, spec('leads', [cn('PageHeader', 'h1', 0)]))
      streamView(current, stage(2)) // the episode opens at t=1s: one line…
      expect(log).toHaveBeenCalledTimes(1)
      streamView(current, stage(3)) // …and previews inside the throttle stay quiet
      expect(log).toHaveBeenCalledTimes(1)
      now.mockReturnValue(3_000) // a turn longer than the throttle…
      streamView(current, stage(3)) // …lets the still-open churn report again,
      expect(log).toHaveBeenCalledTimes(2)
      streamView(current, stage(3)) // once per window, not once per preview.
      expect(log).toHaveBeenCalledTimes(2)
    } finally {
      now.mockRestore()
    }
  })
})

describe('skeletonFromPage', () => {
  it('keeps the shape (name, id, grid) and only a header title and icon', () => {
    const page = {
      id: 'lead',
      name: 'Lead',
      layout: [
        {
          name: 'PageHeader',
          id: 'h',
          grid: { x: 0, y: 0, w: 12, h: 1 },
          props: { title: 'Acme', description: 'Old record', icon: 'user', badge: { $state: 'x' } },
          children: [{ name: 'Button', props: { text: 'Edit' } }]
        },
        { name: 'Table', id: 't', grid: { x: 0, y: 1, w: 12, h: 4 }, props: { rows: [[1]] } },
        { name: 'Card', props: { title: { $data: 'lead.name' } } }
      ]
    }
    expect(skeletonFromPage(page)).toEqual({
      id: 'lead',
      name: 'Lead',
      layout: [
        {
          name: 'PageHeader',
          id: 'h',
          grid: { x: 0, y: 0, w: 12, h: 1 },
          props: { title: 'Acme', icon: 'user' }
        },
        { name: 'Table', id: 't', grid: { x: 0, y: 1, w: 12, h: 4 } },
        { name: 'Card' }
      ]
    })
  })
})

describe('fallbackSkeletonPage', () => {
  it('is a titled header, four tiles and a table', () => {
    const p = fallbackSkeletonPage('reports', 'Reports')
    expect(p.id).toBe('reports')
    expect(p.layout.map((n) => n.name)).toEqual([
      'PageHeader',
      'StatCard',
      'StatCard',
      'StatCard',
      'StatCard',
      'Table'
    ])
    expect(p.layout[0].props).toEqual({ title: 'Reports' })
    expect(fallbackSkeletonPage('x', '').layout[0].props).toBeUndefined()
  })
})

describe('changedNodeIds', () => {
  it('reports nothing for an identical screen', () => {
    const s = spec('main', [node('a', 0), node('b', 1)])
    expect(changedNodeIds(s, s)).toEqual(new Set())
  })

  it('flags a node whose props changed', () => {
    const base = spec('main', [node('a', 0), node('b', 1)])
    const next = spec('main', [node('a', 0), node('b', 1, { title: 'renamed' })])
    expect(changedNodeIds(base, next)).toEqual(new Set(['b']))
  })

  it('flags a node that moved on the grid', () => {
    const base = spec('main', [node('a', 0), node('b', 1)])
    const next = spec('main', [node('a', 0), { ...node('b', 1), grid: { x: 4, y: 2, w: 8, h: 1 } }])
    expect(changedNodeIds(base, next)).toEqual(new Set(['b']))
  })

  it('flags brand-new nodes', () => {
    const base = spec('main', [node('a', 0)])
    const next = spec('main', [node('a', 0), node('fresh', 1)])
    expect(changedNodeIds(base, next)).toEqual(new Set(['fresh']))
  })

  it('ignores deletions — there is no cell left to highlight', () => {
    const base = spec('main', [node('a', 0), node('b', 1)])
    const next = spec('main', [node('a', 0)])
    expect(changedNodeIds(base, next)).toEqual(new Set())
  })

  it('falls back to name-index keys for id-less nodes, like CardGrid', () => {
    const base = spec('main', [node('a', 0), node('b', 1)])
    const bare = (title: string): CardNode => ({
      name: 'Card',
      props: { title },
      grid: { x: 0, y: 1, w: 12, h: 1 }
    })
    const prev = spec('main', [node('a', 0), bare('one')])
    const next = spec('main', [node('a', 0), bare('two')])
    expect(changedNodeIds(prev, next)).toEqual(new Set(['Card-1']))
    // `b` was deleted, so only the id-less replacement glows — same rule.
    expect(changedNodeIds(base, next)).toEqual(new Set(['Card-1']))
  })

  it('reports nothing across different pages', () => {
    const base = spec('main', [node('a', 0)])
    const next = spec('leads', [node('a', 0, { totally: 'different' })])
    expect(changedNodeIds(base, next)).toEqual(new Set())
  })

  it('a whole-page id churn glows nothing — the same cells came back renamed', () => {
    // The bug this replaces: id-matching saw every renumbered cell as new
    // content and lit the whole page, highlighting the churn rather than
    // the change.
    const base = spec('main', [node('a', 0, { rows: 8 }), node('b', 1, { title: 'ok' })])
    const next = spec('main', [node('x', 0, { rows: 8 }), node('y', 1, { title: 'ok' })])
    expect(changedNodeIds(base, next)).toEqual(new Set())
    // A reorder of the churned cells is still nothing: content decides.
    const swapped = spec('main', [node('y', 1, { title: 'ok' }), node('x', 0, { rows: 8 })])
    expect(changedNodeIds(base, swapped)).toEqual(new Set())
  })

  it('glows only the churned cell whose content actually changed', () => {
    const base = spec('main', [node('a', 0, { rows: 8 }), node('b', 1, { title: 'ok' })])
    const next = spec('main', [node('x', 0, { rows: 9 }), node('y', 1, { title: 'ok' })])
    expect(changedNodeIds(base, next)).toEqual(new Set(['x']))
    // An id-less cell glows under its name-index key, churn included.
    const bare = (title: string): CardNode => ({
      name: 'Card',
      props: { title },
      grid: { x: 0, y: 1, w: 12, h: 1 }
    })
    expect(changedNodeIds(spec('main', [bare('one')]), spec('main', [bare('two')]))).toEqual(
      new Set(['Card-0'])
    )
  })
})
