import { contentKey, nodeFingerprint } from '../nodeKey'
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
 *
 * Cells are matched by CONTENT, not by id: an incoming cell is unchanged
 * when it repeats an old cell's content fingerprint (node ids stripped — a
 * churned re-render of a cell is the same cell, and glowing the whole page
 * for a churn that changed nothing would highlight the churn, not the
 * change). Equal cells consume old cells in layout order, so duplicates pair
 * like-for-like; a reorder of distinct cells is not a change. Only an
 * incoming cell no old cell matches — new content, or a cell whose content
 * moved out — glows, under its NEW key.
 */
export function changedNodeIds(base: UiSpec, next: UiSpec): Set<string> {
  const changed = new Set<string>()
  const prev = base.page === next.page ? pageOf(base) : undefined
  const after = pageOf(next)
  if (!prev || !after) return changed
  const keyOf = (n: CardNode, i: number): string => n.id ?? `${n.name}-${i}`
  const left = prev.layout.map((n) => nodeFingerprint(n))
  after.layout.forEach((n, i) => {
    const at = left.indexOf(nodeFingerprint(n))
    if (at >= 0) left.splice(at, 1)
    // Same cell came back — id churn or not, nothing about it changed.
    else changed.add(keyOf(n, i))
  })
  return changed
}

/**
 * Dev-only churn-probe state: when each page inside a churn episode last saw
 * a probe line. Module-level so the probe prints one line per turn per page,
 * not one per 80 ms preview (per-preview filled the phone's logcat ring
 * buffer and destroyed the evidence it collects); an overlapping (normal)
 * preview re-arms the page, and a still-open episode may report again only
 * past the 2 s throttle — two turns of churn need not be split by a normal
 * preview. Never read by anything that renders.
 */
const churnEpisodes = new Map<string, number>()
const CHURN_PROBE_THROTTLE_MS = 2000

/**
 * How many cells a same-page id churn merely REORDERED, or 0 when the stream
 * is no pure reorder. Every incoming node must re-match one distinct old
 * cell's CONTENT KEY (the subtree minus ids and the cell's own grid — see
 * core/nodeKey.ts), consumed in slot order, and at least one pair must sit at
 * a different slot. Edited content breaks a pair — the safety rule that a
 * real edit is never read as a move — and an added cell has no key to match,
 * so both keep the existing path. A deletion whose survivors hold their slots
 * (a tail deletion) keeps it too; a shifted one reads as a move and absorbs,
 * which never blanks or doubles anything either. A grid reflow that keeps
 * each cell in its slot moves nothing and counts nothing. A stream still
 * arriving reads as a permutation SO FAR, which is what lets a reorder stay
 * absorbed from its first preview to its last.
 */
function reorderMoves(prev: readonly CardNode[], next: readonly CardNode[]): number {
  if (next.length === 0 || next.length > prev.length) return 0
  const slots = new Map<string, number[]>() // old slots per content key, in order
  prev.forEach((n, i) => {
    const at = slots.get(contentKey(n))
    if (at) at.push(i)
    else slots.set(contentKey(n), [i])
  })
  let moved = 0
  for (let i = 0; i < next.length; i++) {
    const at = slots.get(contentKey(next[i]))
    const slot = at?.shift()
    if (slot === undefined) return 0 // incoming content no old cell holds
    if (slot !== i) moved++
  }
  return moved
}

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

  // Id churn fallback: a re-render may rewrite node ids, and id-only matching
  // would then treat the new node as brand-new and append it beside its old
  // self — a card grid would briefly double. Duplicates are acceptable,
  // mispairings are not, so the loose match is admitted only where the shape
  // leaves no room for one: under FULL churn (no incoming id exists on the
  // page) AND only while the incoming NAME SEQUENCE is a PREFIX of the page's
  // — same name, same order, at every incoming position. Then the k-th
  // incoming node of a name takes the k-th old node of that name; a stream
  // still arriving is exactly a truncated prefix, so a re-rendered page pairs
  // while it streams. The one shape a prefix cannot read is a REORDER — the
  // same cells in another order: pairing it by index would write each cell's
  // new version onto ANOTHER cell's slot while its old self still shows in
  // its own, the moved cell twice and the last one missing, mid-turn. A pure
  // reorder therefore absorbs whole (below): the preview keeps every cell
  // exactly where it sits until the strict spec lands the new order. Any
  // other shape — a block inserted at the top, an insertion in the middle,
  // a stream longer than the page — appends, as it did before. Partial churn
  // (at least one id matches) keeps the strict same-count guard: the page is
  // being updated, not rewritten, and a count mismatch means a real reshape.
  // Either rule also demands the same placement — both sides carrying a grid
  // must agree on it, and a node with a grid never takes a grid-less slot or
  // the other way round.
  // (Id-keyed side effects — the action cache in core/runtime/turn.ts,
  // learned links, press marks, the edit highlight — follow the node's
  // content fingerprint (stableNodeKey) instead of its id, so a churn like
  // this one no longer invalidates them; see core/nodeKey.ts.)
  const fullChurn = !next.layout.some((n) => n.id !== undefined && known.has(n.id))
  // Reorder absorb (content identity): the cells a pure reorder moved, 0 for
  // every other shape (see reorderMoves). Absorbing is the safe side of the
  // bet — an old order held one preview longer is cosmetic, a cell written
  // over another cell's slot is the mispairing the churn rules never allow.
  const reordered = fullChurn ? reorderMoves(prev.layout, next.layout) : 0
  const replaced = new Map<number, CardNode>()
  const fresh: CardNode[] = []
  if (reordered === 0) {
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
    const aligned = next.layout.every((n, i) => prev.layout[i]?.name === n.name)
    const nextCount = new Map<string, number>()
    for (const n of next.layout) nextCount.set(n.name, (nextCount.get(n.name) ?? 0) + 1)
    // A churned node may only take a slot that sits where it will sit: agreeing
    // grids (or neither side having one) is what tells a churned re-render from
    // a shifted or inserted page.
    const keepsPlacement = (n: CardNode, slot: number): boolean => {
      const [mine, old] = [n.grid, prev.layout[slot].grid]
      if (!mine || !old) return !mine && !old
      return mine.x === old.x && mine.y === old.y && mine.w === old.w && mine.h === old.h
    }
    const seen = new Map<string, number>()
    for (const n of next.layout) {
      const k = seen.get(n.name) ?? 0 // this node's index within its name
      seen.set(n.name, k + 1)
      if (n.id && known.has(n.id)) continue // id match: placed where its old self sits
      const at = slots.get(n.name)
      const count = nextCount.get(n.name) ?? 0
      const mayPair = fullChurn ? aligned : count === at?.length
      const slot = at && k < at.length && mayPair ? at[k] : undefined
      if (slot === undefined || taken.has(slot) || !keepsPlacement(n, slot)) fresh.push(n)
      else if (n !== last) replaced.set(slot, n)
      // a streaming name match keeps showing its current version: never blank
      // an old node before the final landing, even when it is already paired.
    }
  }

  // Dev-only churn probe: a same-page stream whose ids share nothing with the
  // current page is id churn — the shape that used to duplicate blocks
  // mid-turn. One line per churn episode per page (counted in ids, not in
  // layout length), so a device session can grep one line per turn: an
  // overlapping (normal) preview re-arms the probe for the next episode, and
  // an episode that outlives the 2 s throttle reports again — a back-to-back
  // second turn would otherwise go unseen in the log. It sits after the slot
  // matching so the line can carry the reorder proxy: a name-fallback match
  // whose props.text (whitespace-normalised, case and digits kept) equals
  // ANOTHER old slot's text and differs from its own is content that moved
  // between slots — ` reorder=1` is printed only then, boolean, however many
  // slots match. Slots with no text to compare on either side (images,
  // charts) cannot speak: excluded from the comparison and counted in
  // reorder_undetectable, printed on every line even at 0 — the floor that
  // makes the flag a lower bound, never proof that reorders are rare. Text
  // and content itself never reach the log — only flags and counts. A stream
  // the reorder absorb matched is the case the text proxy cannot see (it has
  // no replaced slots to compare): it rides one further local-only line,
  // `[domino-churn] reorder page=… moved=N`, the fingerprint verdict counted
  // in cells as moved AT THE MOMENT the line prints — a stream prefix counts
  // as a lower bound, like the floor. Printed on the same throttle gate so
  // an episode stays one probe line plus at most one reorder line.
  if (import.meta.env.DEV) {
    const ids = next.layout.map((n) => n.id).filter((id): id is string => id !== undefined)
    const churn = ids.length >= 2 && fullChurn
    if (!churn) churnEpisodes.delete(preview.page)
    else {
      const lastLine = churnEpisodes.get(preview.page)
      const now = Date.now()
      if (lastLine === undefined || now - lastLine >= CHURN_PROBE_THROTTLE_MS) {
        churnEpisodes.set(preview.page, now)
        const textOf = (n: CardNode): string | undefined => {
          const t = n.props?.text
          return typeof t === 'string' ? t.replace(/\s+/g, ' ').trim() : undefined
        }
        const oldTexts = prev.layout.map(textOf)
        let reorder = false
        let undetectable = 0
        for (const [slot, n] of replaced) {
          const [mine, own] = [textOf(n), oldTexts[slot]]
          if (mine === undefined || own === undefined) undetectable++
          else if (mine !== own && oldTexts.some((t, i) => i !== slot && t === mine)) reorder = true
        }
        console.log(
          `[domino-churn] page=${preview.page} incomingIds=${ids.length} prevIds=${prev.layout.filter((n) => n.id !== undefined).length}${reorder ? ' reorder=1' : ''} reorder_undetectable=${undetectable}`
        )
        if (reordered > 0)
          console.info(`[domino-churn] reorder page=${preview.page} moved=${reordered}`)
      }
    }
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
