import type { HistoryEntry } from '@core/session/session'

/**
 * The history drawer's view over the session stack: a local search filter
 * and the pin partition. Pure and storage-free — the drawer holds rows from
 * the SessionStore already newest-first, the query is typed locally, and
 * pinned moments are a set of timestamps this module only consults (their
 * persistence lives in prefs). Both operations preserve order: filtering
 * drops rows, pinning floats a row to the top of what remains.
 */

/** The text a row answers to: its title and, for edit rows, the request line. */
export function historySearchText(entry: HistoryEntry): string {
  return `${entry.label}\n${entry.note ?? ''}`.toLowerCase()
}

/**
 * Substring match against the row's own shown text, case-insensitively (the
 * lowercase compare is what makes "DASH" find a "Dashboard" row; Korean
 * partials need no folding — plain substring matching already splits words
 * at any character). A blank query matches every row.
 */
export function matchesHistoryQuery(entry: HistoryEntry, query: string): boolean {
  const needle = query.trim().toLowerCase()
  if (!needle) return true
  return historySearchText(entry).includes(needle)
}

/**
 * The rows the drawer shows, in draw order: pinned matches first, then the
 * rest, each group keeping the incoming (newest-first) order. Pins float
 * through the filter — a pinned row that stops matching is gone like any
 * other, and pinned rows stay searchable like any other.
 */
export function displayHistory(
  entries: HistoryEntry[],
  query: string,
  pinned: ReadonlySet<number>
): HistoryEntry[] {
  const matched = entries.filter((e) => matchesHistoryQuery(e, query))
  const top = matched.filter((e) => pinned.has(e.at))
  const rest = matched.filter((e) => !pinned.has(e.at))
  return [...top, ...rest]
}
