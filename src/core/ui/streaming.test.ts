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
    // mispairings — the churned header takes the header's slot, the new
    // banner only appends (today's behaviour, nothing wedged in between).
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
      'Banner'
    ])
    expect(page(churn.spec).layout.map((n) => n.id)).toEqual(['h2', 't1', 's1', 'b2'])
  })

  it('an ambiguous same-name shape falls back to keeping the old and appending the new', () => {
    const twin = spec('leads', [cn('StatCard', 's1', 1), cn('StatCard', 's2', 2)])
    // Same name, more copies: index-within-name has nothing safe to pair.
    const more = streamView(
      twin,
      spec('leads', [cn('StatCard', 'x1', 1), cn('StatCard', 'x2', 2), cn('StatCard', 'x3', 3)])
    )
    expect(page(more.spec).layout.map((n) => n.id)).toEqual(['s1', 's2', 'x1', 'x2', 'x3'])
    expect(more.pending?.id).toBe('x3')
    // Same name, fewer copies streamed so far — counts still disagree.
    const few = streamView(twin, spec('leads', [cn('StatCard', 'x1', 1)]))
    expect(page(few.spec).layout.map((n) => n.id)).toEqual(['s1', 's2', 'x1'])
    expect(few.pending?.id).toBe('x1')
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
    expect(log).toHaveBeenCalledWith('[domino-churn] page=leads incomingIds=2 prevIds=3')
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
})
