import { hashContext } from './session/session'
import { iterateNodes, type CardNode, type PageSpec } from './spec'

/**
 * Content-addressed node identity — the key that survives an edit turn that
 * rewrites every node id (id churn). The press cache, learned links, press
 * marks and click pre-generation are keyed by the pressed node's id, so a
 * churn used to invalidate them wholesale: the same button re-modelled after
 * every edit. A content fingerprint keeps those decisions where the button's
 * content did not change, while ANY content change moves the fingerprint (a
 * stale-warm answer is the failure this must never allow).
 *
 * The fingerprint is the node's whole subtree minus node ids (at every
 * depth), serialized with sorted keys; prop values — bindings included, and
 * `id` fields INSIDE props, which are data, not node identity — are content.
 * Keys here are memory-only decisions (caches, link matching, marks): where
 * an id travels an external contract (stored screens, the graph's `action`,
 * history, deep links) the id itself is still what travels, and the
 * fingerprint only joins as an extra match key.
 */

/** Deep copy with every object's keys sorted, so serialization is property-order-free. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical)
  if (value && typeof value === 'object') {
    const src = value as Record<string, unknown>
    const out: Record<string, unknown> = {}
    for (const k of Object.keys(src).sort()) out[k] = canonical(src[k])
    return out
  }
  return value
}

const OMIT_ID = ['id']
/** A cell's own placement is not content for a content key (see `contentKey`). */
const OMIT_ID_GRID = ['id', 'grid']

/**
 * The node with the listed top-level keys stripped (ids at every level,
 * props kept as content).
 */
function stripped(node: CardNode, omit: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  const src = node as unknown as Record<string, unknown>
  for (const k of Object.keys(src).sort()) {
    if (omit.includes(k)) continue
    const v = src[k]
    out[k] =
      k === 'children' && Array.isArray(v)
        ? v.map((c) => stripped(c as CardNode, OMIT_ID))
        : canonical(v)
  }
  return out
}

/** Content fingerprint of one node: equal iff the subtrees are equal minus node ids. */
export function nodeFingerprint(node: CardNode): string {
  return hashContext(stripped(node, OMIT_ID))
}

/**
 * Placement-free content fingerprint: the node minus its id and its own grid
 * — what a cell IS, not where it sits. Two cells share it exactly when their
 * content is identical and only their placement differs, the match that
 * tells a same-page reorder (identical cells, other order) from an edit
 * (content moved). A child's `grid`, if any, stays content: only the cell's
 * own placement is placement here.
 */
export function contentKey(node: CardNode): string {
  return hashContext(stripped(node, OMIT_ID_GRID))
}

/**
 * Stable keys for every id-ed node of one page: the fingerprint, scoped to
 * the page (the same button on two pages answers for two different presses)
 * and suffixed by the node's occurrence among cells with identical content
 * (two equal buttons get distinct keys; their order is part of their
 * identity, so swapping them moves the keys and invalidates rather than
 * silently sharing one stale answer). First node wins per id, like findNode.
 */
export function pageStableKeys(page: Pick<PageSpec, 'id' | 'layout'>): Map<string, string> {
  const out = new Map<string, string>()
  const seen = new Map<string, number>()
  for (const n of iterateNodes(page.layout)) {
    const fp = nodeFingerprint(n)
    const at = seen.get(fp) ?? 0
    seen.set(fp, at + 1)
    if (n.id !== undefined && !out.has(n.id))
      out.set(n.id, `${page.id}|${fp}${at > 0 ? `#${at}` : ''}`)
  }
  return out
}

/**
 * The stable key of the node `nodeId` names on `page` — the key caches and
 * link matching use in place of the raw id. A node the page does not hold
 * (or no page at all) keeps the bare id: exactly the pre-churn key, so the
 * fallback can only miss, never misshare.
 */
export function stableNodeKey(
  page: Pick<PageSpec, 'id' | 'layout'> | null | undefined,
  nodeId: string
): string {
  return (page && pageStableKeys(page).get(nodeId)) || nodeId
}
