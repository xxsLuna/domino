import { describe, expect, it } from 'vitest'
import { contentKey, nodeFingerprint, pageStableKeys, stableNodeKey } from './nodeKey'
import type { CardNode, PageSpec } from './spec'

const page = (id: string, layout: CardNode[]): PageSpec => ({ id, name: id, layout })
const btn = (id: string | undefined, text: string, extra: Partial<CardNode> = {}): CardNode => ({
  name: 'Button',
  ...(id !== undefined ? { id } : {}),
  props: { text },
  ...extra
})

describe('nodeFingerprint', () => {
  it('is what the node id was renamed to', () => {
    expect(nodeFingerprint(btn('a', 'Save'))).toBe(nodeFingerprint(btn('z9', 'Save')))
    expect(nodeFingerprint(btn(undefined, 'Save'))).toBe(nodeFingerprint(btn('a', 'Save')))
  })

  it('ignores ids at any depth and property order', () => {
    const a: CardNode = {
      name: 'Card',
      id: 'a',
      props: { title: 'T' },
      children: [btn('child-1', 'Edit'), btn('child-2', 'Delete')]
    }
    const b: CardNode = {
      children: [btn('renamed-1', 'Edit'), btn('renamed-2', 'Delete')],
      props: { title: 'T' },
      name: 'Card',
      id: 'renamed-3'
    }
    expect(nodeFingerprint(a)).toBe(nodeFingerprint(b))
  })

  it('moves with the content', () => {
    expect(nodeFingerprint(btn('a', 'Save'))).not.toBe(nodeFingerprint(btn('a', 'Submit')))
    // Placement is content too: a cell that moved is a changed cell.
    const moved = btn('a', 'Save', { grid: { x: 0, y: 0, w: 3, h: 1 } })
    expect(nodeFingerprint(moved)).not.toBe(nodeFingerprint(btn('a', 'Save')))
    // A binding replacement is a change; a `{"$state"}` value is content.
    const bound = btn('a', '', { props: { text: { $state: 't' } } })
    expect(nodeFingerprint(bound)).not.toBe(nodeFingerprint(btn('a', 'Save')))
    // A child's content is the parent's content.
    const c1: CardNode = { name: 'Card', children: [btn('x', 'Edit')] }
    const c2: CardNode = { name: 'Card', children: [btn('x', 'Delete')] }
    expect(nodeFingerprint(c1)).not.toBe(nodeFingerprint(c2))
    // An `id` INSIDE props is data, not node identity — and data is content.
    const d1: CardNode = { name: 'Table', props: { row: { id: 1 } } }
    const d2: CardNode = { name: 'Table', props: { row: { id: 2 } } }
    expect(nodeFingerprint(d1)).not.toBe(nodeFingerprint(d2))
  })
})

describe('contentKey', () => {
  it('matches a cell whose placement alone differs', () => {
    const at = btn('a', 'Save', { grid: { x: 0, y: 0, w: 3, h: 1 } })
    const moved = btn('z9', 'Save', { grid: { x: 9, y: 4, w: 3, h: 1 } })
    // A reorder is the same cell: id churn and a new slot change neither key.
    expect(contentKey(moved)).toBe(contentKey(at))
    expect(contentKey(btn('a', 'Save'))).toBe(contentKey(at))
  })

  it('is still content: props, bindings and child placements key it', () => {
    const g = { x: 0, y: 1, w: 12, h: 1 }
    expect(contentKey(btn('a', 'Save', { grid: g }))).not.toBe(
      contentKey(btn('a', 'Submit', { grid: g }))
    )
    // A CHILD's grid is content — only the cell's OWN placement is ignored.
    const childGrid: CardNode = {
      name: 'Card',
      grid: g,
      children: [btn('x', 'Edit', { grid: { x: 0, y: 0, w: 3, h: 1 } })]
    }
    expect(contentKey(childGrid)).not.toBe(contentKey({ name: 'Card', grid: g, children: [btn('x', 'Edit')] }))
    // Ids stay invisible at every level, exactly as in nodeFingerprint.
    expect(contentKey(childGrid)).toBe(
      contentKey({
        name: 'Card',
        grid: { x: 5, y: 5, w: 1, h: 1 },
        children: [btn('renamed', 'Edit', { grid: { x: 0, y: 0, w: 3, h: 1 } })]
      })
    )
  })
})

describe('stableNodeKey', () => {
  it('keeps every node key across a whole-page id churn', () => {
    const p = page('home', [btn('h', 'New'), btn('b', 'Open'), btn('c', 'Help')])
    const churned = page('home', [btn('x', 'New'), btn('y', 'Open'), btn('z', 'Help')])
    for (const [oldId, newId] of [
      ['h', 'x'],
      ['b', 'y'],
      ['c', 'z']
    ]) {
      expect(stableNodeKey(churned, newId)).toBe(stableNodeKey(p, oldId))
    }
    // A renamed cell moves ONLY its own key.
    const edited = page('home', [btn('x', 'New'), btn('y', 'Submit'), btn('z', 'Help')])
    expect(stableNodeKey(edited, 'y')).not.toBe(stableNodeKey(p, 'b'))
    expect(stableNodeKey(edited, 'x')).toBe(stableNodeKey(p, 'h'))
    expect(stableNodeKey(edited, 'z')).toBe(stableNodeKey(p, 'c'))
  })

  it('is scoped to the page: the same button on two pages is two keys', () => {
    expect(stableNodeKey(page('a', [btn('n', 'New')]), 'n')).not.toBe(
      stableNodeKey(page('b', [btn('n', 'New')]), 'n')
    )
  })

  it('a reorder of distinct cells moves no keys', () => {
    const p = page('home', [btn('a', 'New'), btn('b', 'Open')])
    const r = page('home', [btn('b', 'Open'), btn('a', 'New')])
    expect(stableNodeKey(r, 'a')).toBe(stableNodeKey(p, 'a'))
    expect(stableNodeKey(r, 'b')).toBe(stableNodeKey(p, 'b'))
  })

  it('tells duplicate content apart, keeps that across churn, and a swap moves it', () => {
    // Two equal buttons are two cells: their order is part of their identity.
    const p = page('home', [btn('t1', 'Copy'), btn('t2', 'Copy')])
    const k1 = stableNodeKey(p, 't1')
    const k2 = stableNodeKey(p, 't2')
    expect(k1).not.toBe(k2)
    // A churn keeps each cell's key — the buttons cannot swap by being renamed.
    const churned = page('home', [btn('t3', 'Copy'), btn('t4', 'Copy')])
    expect(stableNodeKey(churned, 't3')).toBe(k1)
    expect(stableNodeKey(churned, 't4')).toBe(k2)
    // An actual SWAP moves both keys: presses are invalidated, never silently
    // answered with the other button's warm copy.
    const swapped = page('home', [btn('t2', 'Copy'), btn('t1', 'Copy')])
    expect(stableNodeKey(swapped, 't1')).toBe(k2)
    expect(stableNodeKey(swapped, 't2')).toBe(k1)
  })

  it('counts a mix of equal and distinct cells by occurrence', () => {
    const p = page('home', [btn('a', 'X'), btn('b', 'Y'), btn('c', 'X')])
    const keys = pageStableKeys(p)
    expect(keys.get('a')).not.toBe(keys.get('c'))
    expect(keys.get('b')).not.toBe(keys.get('a'))
    expect(keys.get('b')).not.toBe(keys.get('c'))
  })

  it('falls back to the bare id for a node the page does not hold', () => {
    expect(stableNodeKey(page('home', [btn('h', 'New')]), 'ghost')).toBe('ghost')
    expect(stableNodeKey(undefined, 'h')).toBe('h')
    // The fallback is exactly the pre-churn key — a miss, never a misshare.
    expect(stableNodeKey(page('home', []), 'h')).toBe(stableNodeKey(null, 'h'))
  })
})
