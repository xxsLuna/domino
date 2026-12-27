import { describe, expect, it } from 'vitest'
import type { HistoryEntry } from '@core/session/session'
import { displayHistory, matchesHistoryQuery } from './historyDisplay'

/** One drawer row; callers override what the case is about. */
function row(
  over: Partial<HistoryEntry> & { index: number; label: string; at: number }
): HistoryEntry {
  return { id: `${over.at}-0`, pageId: 'dashboard', kind: 'action', current: false, ...over }
}

// Newest-first, like the drawer receives them from the stack.
const start = row({ index: 0, label: 'Dashboard', at: 1000, kind: 'start' })
const edit = row({ index: 1, label: 'Dashboard', note: 'tweak the wording', at: 2000 })
const orders = row({ index: 2, label: '주문 목록', pageId: 'orders', at: 3000 })
// Newest first: orders, edit, start.
const list = [orders, edit, start]

describe('matchesHistoryQuery', () => {
  it('matches the title, case-insensitively', () => {
    expect(matchesHistoryQuery(start, 'dashboard')).toBe(true)
    expect(matchesHistoryQuery(start, 'DASH')).toBe(true)
    expect(matchesHistoryQuery(start, 'board')).toBe(true) // partials, not just prefixes
  })

  it('matches the edit note — the request text is searchable content', () => {
    expect(matchesHistoryQuery(edit, 'tweak')).toBe(true)
    expect(matchesHistoryQuery(start, 'tweak')).toBe(false) // the note belongs to its row only
  })

  it('matches Korean at any position', () => {
    expect(matchesHistoryQuery(orders, '주문')).toBe(true)
    expect(matchesHistoryQuery(orders, '문 목')).toBe(true) // a middle slice, space included
    expect(matchesHistoryQuery(orders, '목록!')).toBe(false)
  })

  it('treats a blank (or whitespace-only) query as no filter', () => {
    for (const entry of list) {
      expect(matchesHistoryQuery(entry, '')).toBe(true)
      expect(matchesHistoryQuery(entry, '   ')).toBe(true)
    }
  })

  it('misses what no row shows (page ids are not on screen, so not searchable)', () => {
    expect(matchesHistoryQuery(start, 'zzz')).toBe(false)
    expect(matchesHistoryQuery(orders, 'orders')).toBe(false)
  })
})

describe('displayHistory', () => {
  it('keeps the incoming (newest-first) order without a query or pins', () => {
    expect(displayHistory(list, '', new Set())).toEqual(list)
  })

  it('filters rows by the query — including to none', () => {
    expect(displayHistory(list, '주문', new Set())).toEqual([orders])
    expect(displayHistory(list, 'tweak', new Set())).toEqual([edit])
    expect(displayHistory(list, 'nomatch', new Set())).toEqual([])
  })

  it('floats a pinned row to the top, everything else keeping its order', () => {
    expect(displayHistory(list, '', new Set([start.id]))).toEqual([start, orders, edit])
  })

  it('keeps multiple pins in their own relative order', () => {
    expect(displayHistory(list, '', new Set([orders.id, start.id]))).toEqual([orders, start, edit])
  })

  it('searches pinned rows like any other: they match, float, and drop out', () => {
    const pinned = new Set([orders.id])
    // A query the pinned row matches — it stays on top of the smaller result.
    expect(displayHistory(list, '주문', pinned)).toEqual([orders])
    // A query it does not match — the pin grants no exemption from the filter.
    expect(displayHistory(list, 'tweak', pinned)).toEqual([edit])
  })

  it('applies the pin partition on top of the filtered set', () => {
    // 'dashboard' matches both the start and the edit row; pinning the older
    // start row pulls it over the newer edit row inside the search results.
    expect(displayHistory(list, 'Dashboard', new Set([start.id]))).toEqual([start, edit])
  })
})
