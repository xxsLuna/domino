import { stripSection } from '@core/domino/sections'

/**
 * The share link carries the whole definition inline (`?c=<payload>`), so its
 * length is the file's length times the URL-encoding expansion. The receiver
 * accepts up to MAX_DOMINO_CHARS, but that only counts the LAST hop: chat
 * previews, mail clients and proxies refuse or silently TRUNCATE long URLs,
 * and a cut payload is a corrupt app. The per-path limits are unknown (they
 * range from folklore ~2K up to the receiver's own cap), so this is the
 * sender's conservative line: past it no link is built at all and the UI
 * offers a fallback — a truncated link is worse than no link. 32 000 keeps
 * every realistic hand-written definition shareable (those are KBs; the
 * largest embed-bearing file measured here built a ~150 KB link) while
 * staying two orders of magnitude under the receiver's cap.
 */
export const MAX_SHARE_LINK_CHARS = 32_000

/**
 * A guarded link: the string exists ONLY when it fits (`ok`), so callers can
 * never show a half-built one; the refusal carries the numbers to show in the
 * fallback dialog. `maxChars` is a parameter — not a read of the constant at
 * call sites — so tests can probe the boundary without a 32 KB source.
 */
export type BuiltShareLink =
  { ok: true; link: string; linkChars: number } | { ok: false; linkChars: number; maxChars: number }

/**
 * `domino://<name>?c=<urlencoded text>`, byte-compatible with the old inline
 * builder. The length is measured before the final string is ever joined:
 * over the line, no link exists — nothing is copied, nothing is truncated.
 */
export function buildShareLink(
  name: string,
  text: string,
  maxChars: number = MAX_SHARE_LINK_CHARS
): BuiltShareLink {
  const prefix = `domino://${encodeURIComponent(name || 'app')}?c=`
  const payload = encodeURIComponent(text)
  const linkChars = prefix.length + payload.length
  if (linkChars > maxChars) return { ok: false, linkChars, maxChars }
  return { ok: true, link: prefix + payload, linkChars }
}

/**
 * The fallback link: the definition with its built-app `[screens]` embed cut
 * (see stripSection) — the smallest share of the file its structure allows.
 * Runs through the same guard: a definition too big even stripped is refused
 * here too, never offered as a cut link.
 */
export function buildDefinitionShareLink(
  name: string,
  text: string,
  maxChars: number = MAX_SHARE_LINK_CHARS
): BuiltShareLink {
  return buildShareLink(name, stripSection(text, 'screens'), maxChars)
}

/** The chooser state when the guard refused the link (the fallback dialog). */
export interface ShareFallback {
  /** Length the full link would have had — what the guard refused. */
  linkChars: number
  /** The line it crossed (the guard's own, so the dialog quotes it). */
  maxChars: number
  /** The embed-stripped definition link — when EVEN THAT fits (task (b)). */
  defLink: string | null
}
