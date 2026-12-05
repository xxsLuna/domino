/**
 * Shape-based secret redaction for anything that can reach a log.
 *
 * A bearer token that reaches logcat is a leaked key: adb, bug reports and
 * log-collection apps all read it. Exact-match redaction ("replace the stored
 * key's exact value") only covers the key this screen knows about — a provider
 * that echoes back a *different* key (an old saved one, a gateway's own) or a
 * credential from anywhere else sails straight through. So this module never
 * asks "is this our key?": it redacts by SHAPE — auth header names, Bearer/
 * Basic schemes, provider key prefixes, and any long opaque run that a key,
 * JWT or secret looks like. Over-redacting a log line costs one lost model
 * name; under-redacting costs every user's key.
 *
 * The output is structurally incapable of carrying a secret: whatever the
 * input, every matched shape collapses to `[key]`.
 */

/** The one placeholder every redacted shape collapses to. */
export const REDACTED = '[key]'

// Already-redacted text must survive a second pass unchanged, so every value
// pattern refuses to start where `[key]` starts.
const NOT_REDACTED = String.raw`(?!\[key\])`

/** The charset real credentials are built from (base64url-ish + JWT punctuation). */
const CRED_CHARS = String.raw`[A-Za-z0-9._~+\/=-]`

/** A credential-looking token-shaped run: 8+ chars of the credential charset. */
const TOKEN_RUN = `${NOT_REDACTED}${CRED_CHARS}{8,}`

/**
 * An auth header or key field with its value: `"Authorization": "Bearer …"`,
 * `x-api-key: sk-…`, `api_key=…` — quoted, JSON-ish or bare prose. The name
 * and the scheme word stay (they are diagnostics); the value collapses.
 * `(?!\bearer\b)` style guards stop the value pattern from swallowing the
 * scheme word when the value itself is already `[key]`.
 */
const HEADER_PAIR = new RegExp(
  String.raw`\b(authorization|x-api-key|api[-_ ]?key|apikey|access[-_ ]?token)\b` +
    String.raw`(["']?\s*[:=]\s*["']?)` +
    String.raw`(?:bearer\s+|basic\s+|token\s+)?` +
    `${NOT_REDACTED}(?!bearer\\b|basic\\b|token\\b)${CRED_CHARS}{6,}`,
  'gi'
)

/** A bare credential scheme anywhere in the text: `Bearer eyJ…`, `Basic dXNlcg==`. */
const BARE_SCHEME = new RegExp(String.raw`\b(bearer|basic)\s+${TOKEN_RUN}`, 'gi')

/** Provider key shapes that appear without any header or scheme around them. */
const KEY_PREFIX = new RegExp(
  String.raw`\b(?:sk|pa|pk|gsk|pplx|ghp|gho|ghu|ghs|ghr)-` + `${NOT_REDACTED}${CRED_CHARS}{8,}`,
  'g'
)

/**
 * The last-resort net: an opaque run of 24+ chars that carries a digit and
 * either a separator or an uppercase letter — the shape of every current
 * provider key (AIza…, gsk_…), JWT segment and signed id. Pure-word
 * lookalikes and lowercase hex request ids (diagnostics, not secrets)
 * survive untouched.
 */
const LONG_OPAQUE = new RegExp(
  String.raw`(?<![A-Za-z0-9_-])` +
    NOT_REDACTED +
    String.raw`(?=[A-Za-z0-9_-]*\d)` +
    String.raw`(?=(?:[A-Za-z0-9_-]*[-_]|[A-Za-z0-9_-]*[A-Z]))` +
    String.raw`[A-Za-z0-9_-]{24,}`,
  'g'
)

/**
 * Collapse every secret-shaped substring in `text` to `[key]`. Idempotent:
 * already-redacted output passes through unchanged.
 */
export function redactSecrets(text: string): string {
  return text
    .replace(HEADER_PAIR, (_m, name: string, sep: string) => `${name}${sep}${REDACTED}`)
    .replace(BARE_SCHEME, (_m, scheme: string) => `${scheme} ${REDACTED}`)
    .replace(KEY_PREFIX, REDACTED)
    .replace(LONG_OPAQUE, REDACTED)
}
