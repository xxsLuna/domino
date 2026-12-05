import type { CardNode, PageSpec, UiSpec } from '../spec'

/**
 * What to show while a render_ui call is still streaming.
 *
 * - A different page streams in from scratch: completed nodes render, the
 *   node still being written is a placeholder (`pending`), or nothing at all
 *   until its `grid` arrives (`hidden`) so it can't flash in a wrong spot.
 * - The same page re-rendering (a filter, a save) keeps the current screen and
 *   swaps nodes in by id as their new versions complete — the way a real app
 *   updates in place instead of blanking and rebuilding the page.
 */
export interface StreamView {
  spec: UiSpec
  /** The node still being written; render a placeholder in its slot. */
  pending?: CardNode
  /** Still-streaming node with no position yet; leave it out for now. */
  hidden?: CardNode
}

const pageOf = (spec: UiSpec): PageSpec | undefined =>
  spec.pages.find((p) => p.id === spec.page) ?? spec.pages[0]

/**
 * Ids of top-level cells whose subtree changed between two versions of the
 * same page — what the edit highlight glows on. Keys match CardGrid's React
 * keys (`id ?? name-index`); a child change marks its parent cell whole;
 * deletions don't highlight (nothing left to point at), and a different page
 * is always an empty set (nothing comparable).
 */
export function changedNodeIds(base: UiSpec, next: UiSpec): Set<string> {
  const changed = new Set<string>()
  const prev = base.page === next.page ? pageOf(base) : undefined
  const after = pageOf(next)
  if (!prev || !after) return changed
  const keyOf = (n: CardNode, i: number): string => n.id ?? `${n.name}-${i}`
  const before = new Map(prev.layout.map((n, i) => [keyOf(n, i), n]))
  after.layout.forEach((n, i) => {
    const key = keyOf(n, i)
    const old = before.get(key)
    if (!old || JSON.stringify(old) !== JSON.stringify(n)) changed.add(key)
  })
  return changed
}

/**
 * Dev-only churn-probe state: the pages currently inside a churn episode.
 * Module-level so the probe prints one line per episode per page, not one
 * per 80 ms preview (per-preview filled the phone's logcat ring buffer and
 * destroyed the evidence it collects). Never read by anything that renders.
 */
const churnEpisodes = new Set<string>()

export function streamView(current: UiSpec | null, preview: UiSpec): StreamView {
  const next = pageOf(preview)
  if (!next) return { spec: preview }
  const last = next.layout[next.layout.length - 1]
  const prev = current && current.page === preview.page ? pageOf(current) : undefined

  if (!prev) {
    const hidden = last && !last.grid && next.layout.some((n) => n.grid) ? last : undefined
    // `state` may stream after the nodes that bind it: carry the current values
    // (or an empty map) so bindings resolve to a value or to nothing — never
    // to a raw {"$state"} object an input would then keep as its text.
    const state = preview.state ?? current?.state ?? {}
    return { spec: { ...preview, state }, pending: hidden ? undefined : last, hidden }
  }

  // In-place update: keep every current node, replace those whose new version
  // has fully arrived, append brand-new ones.
  const known = new Set(prev.layout.map((n) => n.id).filter(Boolean))
  const arrived = new Map<string, CardNode>()
  for (const n of next.layout) if (n.id && n !== last) arrived.set(n.id, n)

  // Dev-only churn probe: a same-page stream whose ids share nothing with the
  // current page is id churn — the shape that used to duplicate blocks
  // mid-turn. One line per churn episode per page, counted in ids and not
  // layout length, so a device session can grep one line per turn; any
  // overlapping (normal) preview re-arms the probe for the next episode.
  if (import.meta.env.DEV) {
    const ids = next.layout.map((n) => n.id).filter((id): id is string => id !== undefined)
    const churn = ids.length >= 2 && !ids.some((id) => known.has(id))
    if (!churn) churnEpisodes.delete(preview.page)
    else if (!churnEpisodes.has(preview.page)) {
      churnEpisodes.add(preview.page)
      console.log(
        `[domino-churn] page=${preview.page} incomingIds=${ids.length} prevIds=${prev.layout.filter((n) => n.id !== undefined).length}`
      )
    }
  }

  // Id churn fallback: a re-render may rewrite node ids, and id-only matching
  // would then treat the new node as brand-new and append it beside its old
  // self — the page briefly shows the header twice. An incoming node whose id
  // is not on the current page takes over the slot of the old node with the
  // SAME NAME at the SAME index-within-name, but only while both layouts hold
  // that name equally often and an id match has not already claimed the slot.
  // Duplicate names with mismatched counts, or any other reshaping, fall back
  // to keeping the old node and appending the new: a block that lands late
  // beats a block that lands wrong. (Id-keyed side effects — the action cache
  // in core/runtime/turn.ts, learned links, press marks, the edit highlight —
  // stay stale across a churn; tracked separately.)
  const slots = new Map<string, number[]>() // prev slots per name, in order
  prev.layout.forEach((n, i) => {
    const at = slots.get(n.name)
    if (at) at.push(i)
    else slots.set(n.name, [i])
  })
  const taken = new Set<number>() // slots an incoming node with the same id places into
  prev.layout.forEach((n, i) => {
    if (n.id && next.layout.some((m) => m.id === n.id)) taken.add(i)
  })
  const nextCount = new Map<string, number>()
  for (const n of next.layout) nextCount.set(n.name, (nextCount.get(n.name) ?? 0) + 1)
  const replaced = new Map<number, CardNode>()
  const fresh: CardNode[] = []
  const seen = new Map<string, number>()
  for (const n of next.layout) {
    const k = seen.get(n.name) ?? 0 // this node's index within its name
    seen.set(n.name, k + 1)
    if (n.id && known.has(n.id)) continue // id match: placed where its old self sits
    const at = slots.get(n.name)
    const slot = at && at.length === nextCount.get(n.name) && k < at.length ? at[k] : undefined
    if (slot === undefined || taken.has(slot)) fresh.push(n)
    else if (n !== last) replaced.set(slot, n)
    // a streaming name match keeps showing its current version: never blank
    // an old node before the final landing, even when it is already paired.
  }

  // A name fallback never overrides an id match: the id match wins.
  const layout = prev.layout.map((n, i) => (n.id && arrived.get(n.id)) || replaced.get(i) || n)
  // The streaming node either still shows its current version (matched by id
  // or by name) or is new.
  const lastIsNew = last !== undefined && fresh.includes(last)
  const hidden = lastIsNew && !last.grid ? last : undefined
  layout.push(...fresh.filter((n) => n !== hidden))

  return {
    spec: {
      ...preview,
      nav: preview.nav ?? current?.nav,
      // State streams in after the nodes that bind it; keep the current
      // values until it arrives so bindings never flash raw {$state} objects.
      state: preview.state ?? current?.state,
      pages: preview.pages.map((p) => (p === next ? { ...next, layout } : p))
    },
    pending: lastIsNew && !hidden ? last : undefined,
    hidden
  }
}

/* ------------------------------ page skeletons ------------------------------ */

/** Text props a skeleton keeps on the nodes it renders for real (see PageSkeleton). */
const SKELETON_TEXT_PROPS: Record<string, readonly string[]> = {
  PageHeader: ['title', 'icon']
}

/**
 * A known page reduced to its shape — the input of PageSkeleton while the
 * real page streams in. Top-level nodes keep their name, id and grid (so each
 * placeholder sits where the real cell will land, sized by its component);
 * props and children are dropped, except a header's plain-text title and icon.
 * Bound or non-text props never survive, so a skeleton shows no stale data.
 */
export function skeletonFromPage(page: PageSpec): PageSpec {
  const layout = page.layout.map((n): CardNode => {
    const node: CardNode = { name: n.name }
    if (n.id !== undefined) node.id = n.id
    if (n.grid) node.grid = n.grid
    const keep = SKELETON_TEXT_PROPS[n.name]
    if (keep && n.props) {
      const props = Object.fromEntries(
        keep.flatMap((k) => {
          const v = n.props![k]
          return typeof v === 'string' || typeof v === 'number' ? [[k, v]] : []
        })
      )
      if (Object.keys(props).length) node.props = props
    }
    return node
  })
  return { id: page.id, name: page.name, layout }
}

/**
 * The generic shape of an app screen — a titled header, a row of four tiles
 * and a table — for a destination whose layout is not known yet.
 */
export function fallbackSkeletonPage(id: string, title: string): PageSpec {
  const tile = (i: number): CardNode => ({
    name: 'StatCard',
    id: `skeleton-tile-${i}`,
    grid: { x: i * 3, y: 1, w: 3, h: 1 }
  })
  return {
    id,
    name: title || id,
    layout: [
      {
        name: 'PageHeader',
        id: 'skeleton-header',
        grid: { x: 0, y: 0, w: 12, h: 1 },
        ...(title ? { props: { title } } : {})
      },
      tile(0),
      tile(1),
      tile(2),
      tile(3),
      { name: 'Table', id: 'skeleton-table', grid: { x: 0, y: 2, w: 12, h: 4 } }
    ]
  }
}
