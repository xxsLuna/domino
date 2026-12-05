import { dominoFingerprint } from '@core/domino/fingerprint'
import { parseDomino } from '@core/domino/parse'
import { withScreensSection } from '@core/domino/sections'
import type { DominoFile, ParseResult } from '@core/domino/types'
import type { GraphEdge } from '@core/pageGraph'
import type { UiSpec } from '@core/spec'
import type { LoadedDomino } from './loadDomino'

/**
 * Building the "export with the built app" text.
 *
 * The embed is stamped with the definition its screens were built against;
 * a text that no longer matches it would ship screens as current for a file
 * they do not fit. That check normally costs nothing: the open already
 * parsed its text (loaded.text), and exporting that exact text reuses the
 * document it was parsed from — no second scan. Only a text obtained
 * elsewhere (a cached copy a background revalidation may have replaced) is
 * parsed again to compare definitions. The output is byte-identical either
 * way: the same text with the [screens] section embedded.
 */

/**
 * The [screens] comment is metadata inside a shareable file, not app chrome:
 * keep it in neutral English so an export reads the same for recipients and
 * tooling whatever UI language made it.
 */
function exportComments(pageCount: number): string[] {
  return [
    `Exported with the built app — ${pageCount} page(s) and their action links are embedded below.`,
    'Anyone opening this file can run the app as-is, with no LLM or API key.'
  ]
}

/**
 * The export text with the built screens embedded, or null when the text no
 * longer carries the definition the screens were built for. `parse` is a
 * seam for tests; the export path never re-scans text the open parsed.
 */
export function buildAppExport(
  loaded: LoadedDomino,
  text: string,
  known: UiSpec,
  graph: GraphEdge[],
  fingerprint: string,
  parse: (text: string) => ParseResult = parseDomino
): string | null {
  const fromParsedText = loaded.text !== undefined && text === loaded.text
  const def: DominoFile | null | undefined = fromParsedText
    ? loaded.domino
    : parse(text).domino
  if (!def || dominoFingerprint(def) !== fingerprint) return null
  return withScreensSection(text, { spec: known, graph, def: fingerprint }, exportComments(
    known.pages.length
  ))
}
