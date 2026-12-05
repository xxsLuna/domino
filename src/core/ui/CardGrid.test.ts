import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { CardGrid, PageSkeleton } from './CardGrid'
import { createScreenState, type ScreenState } from './screenState'
import type { CardNode, UiSpec } from '../spec'
import { setTranslator } from './i18n'

setTranslator((key, params) => {
  const ko: Record<string, string> = {
    'ui.empty.noItems': 'No items',
    'ui.pager.label': 'Pagination',
    'ui.table.capped': '렌더링 상한으로 처음 {shown}행만 표시합니다 (전체 {total}행)',
    'ui.list.capped': '렌더링 상한으로 처음 {shown}개만 표시합니다 (전체 {total}개)'
  }
  const raw = ko[key] ?? key
  return params
    ? raw.replace(/\{(\w+)\}/g, (m, name) => (name in params ? String(params[name]) : m))
    : raw
})

const grid = (y: number, w = 12) => ({ x: 0, y, w, h: 1 })

function html(
  layout: CardNode[],
  extra: Partial<UiSpec> = {},
  data?: Record<string, unknown>
): string {
  const spec: UiSpec = { version: 1, page: 'p', pages: [{ id: 'p', name: 'P', layout }], ...extra }
  return renderToStaticMarkup(
    createElement(CardGrid, { page: spec.pages[0], spec, onEvent: () => {}, data })
  )
}

const CHECKED_SWITCH = /<input[^>]*(?:role="switch"[^>]*checked=""|checked=""[^>]*role="switch")/g

describe('CardGrid binding resolution', () => {
  it('never renders raw binding objects, even without state or data', () => {
    const out = html([
      { name: 'Paragraph', id: 'a', grid: grid(0), props: { text: { $state: 'count' } } },
      {
        name: 'StatCard',
        id: 'b',
        grid: grid(1),
        props: { label: 'Leads', value: { $data: 'leads.total' } }
      },
      { name: 'Input', id: 'c', grid: grid(2), props: { label: 'Q', value: { $state: 'q' } } }
    ])
    expect(out).not.toContain('$state')
    expect(out).not.toContain('$data')
  })

  it('substitutes state and data values', () => {
    const out = html(
      [
        { name: 'Paragraph', id: 'a', grid: grid(0), props: { text: { $state: 'count' } } },
        {
          name: 'StatCard',
          id: 'b',
          grid: grid(1),
          props: { label: 'Leads', value: { $data: 'leads.total' } }
        }
      ],
      { state: { count: 'seven' } },
      { leads: { total: 1234 } }
    )
    expect(out).toContain('seven')
    expect(out).toContain('1234')
  })

  it('two switches bound to one key both show its value (controlled)', () => {
    const sw = (id: string, y: number): CardNode => ({
      name: 'Switch',
      id,
      grid: grid(y),
      props: { label: id, name: 'dark', checked: { $state: 'dark' } }
    })
    const on = html([sw('s1', 0), sw('s2', 1)], { state: { dark: true } })
    expect(on.match(CHECKED_SWITCH)?.length).toBe(2)
    const off = html([sw('s1', 0), sw('s2', 1)], { state: { dark: false } })
    expect(off.match(CHECKED_SWITCH)).toBeNull()
  })
})

describe('CardGrid live-state overlay', () => {
  // The runtime applies state-keyed field writes to the store, not to the
  // spec in props (that is what keeps a keystroke from re-rendering the whole
  // screen). The grid subscribes and merges: what the user typed must render,
  // and a [data] refresh arriving mid-keystroke must not revert it.
  const storeHtml = (
    layout: CardNode[],
    extra: Partial<UiSpec>,
    data: Record<string, unknown> | undefined,
    store: ScreenState
  ): string => {
    const spec: UiSpec = { version: 1, page: 'p', pages: [{ id: 'p', name: 'P', layout }], ...extra }
    return renderToStaticMarkup(
      createElement(CardGrid, { page: spec.pages[0], spec, onEvent: () => {}, data, screenState: store })
    )
  }
  const noteNodes: CardNode[] = [
    { name: 'Input', id: 'f', grid: grid(0), props: { label: 'Note', value: { $state: 'note' } } },
    {
      name: 'Table',
      id: 't',
      grid: grid(1),
      props: { columns: ['n'], rows: { $data: 'rows' } }
    }
  ]

  it('the overlay rides over the spec state a stale copy of props carries', () => {
    const store = createScreenState()
    store.set({ note: 'typed' })
    const out = storeHtml(noteNodes, { state: { note: 'old' } }, { rows: [] }, store)
    expect(out).toContain('value="typed"')
    expect(out).not.toContain('value="old"')
  })

  it('a data refresh with the overlay set keeps the typed value on screen', () => {
    const store = createScreenState()
    store.set({ note: 'typed' })
    const before = storeHtml(noteNodes, { state: { note: '' } }, { rows: [{ n: 1 }] }, store)
    // The poll lands: a NEW snapshot object, the same overlay. The bound
    // table follows; the field the user is typing in does not move.
    const after = storeHtml(noteNodes, { state: { note: '' } }, { rows: [{ n: 1 }, { n: 2 }] }, store)
    expect(before).toContain('value="typed"')
    expect(after).toContain('value="typed"')
    expect(after).toContain('>2<')
  })

  it('overlay keys the spec never declared still resolve', () => {
    const store = createScreenState()
    store.set({ note: 'fresh' })
    const out = storeHtml(noteNodes, {}, { rows: [] }, store)
    expect(out).toContain('value="fresh"')
  })
})

describe('bound values render as text a human can read', () => {
  const card = (_value?: unknown): CardNode => ({
    name: 'StatCard',
    id: 's',
    grid: grid(0),
    props: { label: 'Log entries', value: { $data: 'v.x' } }
  })

  it('a list bound where a count was meant shows its size, never raw JSON', () => {
    const out = html([card(1)], {}, { v: { x: [{ id: 1 }, { id: 2 }, { id: 3 }] } })
    expect(out).toContain('>3<')
    expect(out).not.toContain('[{')
    expect(out).not.toContain('{"id"')
  })

  it('a scalar list joins readably; a bare object shows a dash, never its keys', () => {
    const tags = html([card(1)], {}, { v: { x: ['new', 'urgent'] } })
    expect(tags).toContain('new, urgent')
    const obj = html([card(1)], {}, { v: { x: { deep: { nested: 1 } } } })
    expect(obj).not.toContain('deep')
    expect(obj).not.toContain('{')
    expect(obj).toContain('—')
  })

  it('ISO timestamps become "date time", booleans Yes/No', () => {
    const when = html(
      [{ name: 'Paragraph', id: 'p', grid: grid(0), props: { text: { $data: 'v.x' } } }],
      {},
      { v: { x: '2026-11-13T06:25:19.582Z' } }
    )
    expect(when).toContain('2026-11-13 06:25')
    expect(when).not.toContain('06:25:19')
    const on = html(
      [{ name: 'Paragraph', id: 'p', grid: grid(0), props: { text: { $data: 'v.x' } } }],
      {},
      { v: { x: true } }
    )
    expect(on).toContain('Yes')
  })

  it('a human-styled column label still finds its field (Plus ones ≡ plusOnes)', () => {
    const out = html(
      [
        {
          name: 'Table',
          id: 't',
          grid: grid(0),
          props: { columns: ['Name', 'Plus ones'], rows: { $data: 'rows' } }
        }
      ],
      {},
      { rows: [{ name: 'Ana', plusOnes: 2 }] }
    )
    expect(out).toContain('Ana')
    expect(out).toContain('>2<')
    expect(out).not.toContain('—')
  })

  it('a column label that is a unique prefix finds its field; ambiguous ones stay honest', () => {
    const out = html(
      [
        {
          name: 'Table',
          id: 't',
          grid: grid(0),
          props: {
            columns: ['Name', 'Created', 'Updated', 'Note'],
            rows: { $data: 'rows' }
          }
        }
      ],
      {},
      {
        rows: [
          {
            name: 'Ana',
            createdAt: '2026-11-13',
            updatedAt: '2026-11-14',
            noteId: 'n1',
            noteCount: 3
          }
        ]
      }
    )
    expect(out).toContain('2026-11-13') // Created → createdAt (the only match)
    expect(out).toContain('2026-11-14') // Updated → updatedAt
    expect(out).toContain('—') // Note could be noteId or noteCount: never guessed
  })

  it('Breadcrumbs survive duplicate ids (HeroUI collections reject them)', () => {
    const out = html([
      {
        name: 'Breadcrumbs',
        id: 'b',
        grid: grid(0),
        props: { items: [{ id: 'main', label: 'Home' }, { id: 'main', label: 'Home' }] }
      }
    ])
    expect(out).toContain('Home')
    expect(out).not.toContain('could not be displayed')
  })

  it('a Table with pageSize pages loaded rows locally and shows a pager', () => {
    const rows = Array.from({ length: 5 }, (_, i) => ({ n: `row-${i + 1}` }))
    const out = html(
      [
        {
          name: 'Table',
          id: 't',
          grid: grid(0),
          props: { columns: ['n'], rows, pageSize: 2 }
        }
      ]
    )
    expect(out).toContain('row-1')
    expect(out).toContain('row-2')
    expect(out).not.toContain('row-3') // first page holds only pageSize rows
    expect(out).toContain('aria-label="Pagination"')
    expect(out).not.toContain('렌더링 상한') // paging, not a truncation notice
  })
  it('a table past the render cap says so in the UI language', () => {
    const rows = Array.from({ length: 201 }, (_, i) => ({ n: `row-${i + 1}` }))
    const out = html([{ name: 'Table', id: 't', grid: grid(0), props: { columns: ['n'], rows } }])
    expect(out).toContain('렌더링 상한으로 처음 200행만 표시합니다 (전체 201행)')
  })
  it('a Table without pageSize keeps the whole set (no pager)', () => {
    const rows = Array.from({ length: 5 }, (_, i) => ({ n: `row-${i + 1}` }))
    const out = html([
      { name: 'Table', id: 't', grid: grid(0), props: { columns: ['n'], rows } }
    ])
    expect(out).toContain('row-5')
    expect(out).not.toContain('aria-label="Pagination"')
  })
  it('an Accordion shows a data record\'s description as its body', () => {
    const out = html([
      {
        name: 'Accordion',
        id: 'a',
        grid: grid(0),
        props: { items: [{ title: 'Q one', description: 'because the answer lives in description' }] }
      }
    ])
    expect(out).toContain('Q one')
    expect(out).toContain('because the answer lives in description')
  })
  it('a List of {label,value} pair records shows the value, not a bare label', () => {
    const out = html([
      {
        name: 'List',
        id: 'l',
        grid: grid(0),
        props: { items: [{ label: 'Email', value: 'ana@test.dev' }] }
      }
    ])
    expect(out).toContain('Email')
    expect(out).toContain('ana@test.dev')
  })
  it('an empty bound List says "No items" instead of blank space', () => {
    const out = html(
      [{ name: 'List', id: 'l', grid: grid(0), props: { items: { $data: 'x.items' } } }],
      {},
      { x: { items: [] } }
    )
    expect(out).toContain('No items')
    const filled = html(
      [{ name: 'List', id: 'l', grid: grid(0), props: { items: { $data: 'x.items' } } }],
      {},
      { x: { items: ['one'] } }
    )
    expect(filled).toContain('one')
    expect(filled).not.toContain('No items')
  })
})

describe('PageSkeleton', () => {
  it('shows the destination title and placeholders, busy and inert', () => {
    const out = renderToStaticMarkup(
      createElement(PageSkeleton, { title: 'Reports', label: 'Loading' })
    )
    expect(out).toContain('Reports')
    expect(out).toContain('aria-busy="true"')
    expect(out).toContain('inert')
    expect(out).toContain('data-skeleton="true"')
  })

  it('lays a known page out as placeholders without its stale content', () => {
    const page = {
      id: 'lead',
      name: 'Lead',
      layout: [
        { name: 'PageHeader', id: 'h', grid: grid(0), props: { title: 'Old Acme' } },
        { name: 'Paragraph', id: 'p', grid: grid(1), props: { text: 'stale body text' } }
      ]
    }
    const out = renderToStaticMarkup(createElement(PageSkeleton, { page, title: 'Lead detail' }))
    expect(out).toContain('Lead detail')
    expect(out).not.toContain('Old Acme')
    expect(out).not.toContain('stale body text')
  })

  it('without a title, a known page keeps its own header title', () => {
    const page = {
      id: 'leads',
      name: 'Leads',
      layout: [{ name: 'PageHeader', id: 'h', grid: grid(0), props: { title: 'All leads' } }]
    }
    expect(renderToStaticMarkup(createElement(PageSkeleton, { page }))).toContain('All leads')
  })
})
