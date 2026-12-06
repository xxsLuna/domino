/**
 * Plain-text release notes for the update dialog — no markdown engine.
 *
 * The release body is curated (design 0.7.2): the dialog shows the bullets
 * of a literal `## 요약` heading, up to four, and "view all" expands the
 * whole body inside the modal as plain text. Raw HTML is never interpreted
 * (it renders as the text it is), image syntax is stripped so a release
 * cannot fire tracking beacons through the CSP's `img-src https:`, and a
 * link survives only as a label — clicking any of them goes to
 * `openReleases()`, so no URL from the response is ever followed.
 */

export interface NoteSegment {
  text: string
  /** True for a former `[label](http…)` link — rendered as a button. */
  link: boolean
}

export interface NoteLine {
  kind: 'heading' | 'bullet' | 'text'
  segments: NoteSegment[]
}

export interface ReleaseNotes {
  /** Bullets of the curated `## 요약` section — already capped at MAX_SUMMARY. */
  summary: NoteLine[]
  /** The whole body, flattened to plain lines. */
  full: NoteLine[]
}

/** The design caps the summary block at four bullets. */
export const MAX_SUMMARY = 4

/** A curated section heading: `## 요약` (any level, exact word). Regex so the
 * Korean stays data, not a UI string (i18n hygiene scans string literals). */
const SUMMARY_HEADING = /^#{2,6}[ \t]+요약[ \t]*$/
const ANY_HEADING = /^#{1,6}[ \t]+/
const BULLET = /^[-*+][ \t]+/
/** Markdown image syntax: `![alt](url)` — stripped whole (tracking beacons). */
const IMAGE_MD = /!\[[^\]]*\]\([^)]*\)/g
/** A raw <img> tag reads as an image even when HTML isn't rendered — strip. */
const IMG_TAG = /<img\b[^>]*>/gi
/** Markdown link: `[label](url)`; the URL may not contain spaces or ')'. */
const LINK_MD = /\[([^\]]*)\]\(([^)\s]+)[^)]*\)/g
/** Only these schemes turn a label back into a button; javascript:, file:,
 * relative paths and everything else stay plain text. */
const HTTP_URL = /^https?:\/\//i

/** Flatten one markdown line to segments: images gone, links reduced. */
function lineSegments(content: string): NoteSegment[] {
  const stripped = content.replace(IMAGE_MD, '').replace(IMG_TAG, '')
  const segments: NoteSegment[] = []
  let last = 0
  for (const m of stripped.matchAll(LINK_MD)) {
    const at = m.index ?? 0
    const before = stripped.slice(last, at)
    if (before) segments.push({ text: before, link: false })
    last = at + m[0].length
    // A label survives; its URL never gets followed. Only http(s) becomes a
    // button (clicking it opens the release page), the rest stay plain text.
    const label = m[1].trim() || m[2]
    segments.push({ text: label, link: HTTP_URL.test(m[2]) })
  }
  const tail = stripped.slice(last)
  if (tail) segments.push({ text: tail, link: false })
  return segments.length ? segments : [{ text: '', link: false }]
}

function toLine(raw: string): NoteLine | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  const mk = (kind: NoteLine['kind'], content: string): NoteLine | null => {
    const segments = lineSegments(content)
    // A line that was only an image leaves nothing to read.
    return segments.some((s) => s.text) ? { kind, segments } : null
  }
  if (ANY_HEADING.test(trimmed)) return mk('heading', trimmed.replace(/^#{1,6}[ \t]+/, ''))
  if (BULLET.test(trimmed)) return mk('bullet', trimmed.replace(BULLET, ''))
  return mk('text', trimmed)
}

/** Parse a release body into the dialog's summary + full plain-text views. */
export function parseReleaseNotes(body: string): ReleaseNotes {
  const lines = body.split(/\r?\n/)
  const full: NoteLine[] = []
  const summary: NoteLine[] = []
  let inSummary = false
  for (const raw of lines) {
    const heading = ANY_HEADING.test(raw.trim())
    if (heading && SUMMARY_HEADING.test(raw.trim())) inSummary = true
    else if (heading) inSummary = false
    const line = toLine(raw)
    if (line) full.push(line)
    if (inSummary && line?.kind === 'bullet' && summary.length < MAX_SUMMARY) summary.push(line)
  }
  return { summary, full }
}
