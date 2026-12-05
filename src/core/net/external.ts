/**
 * The fence for every address a `.domino` file can name.
 *
 * A file's author picks the hosts the app talks to, and a hostile file can
 * name any of them: `[api] external = https` targets and `[data]` sources
 * (`call_api` too), `[api] base_url`, and the URL a remote definition file is
 * read from. A model steered by hostile response text must not be able to turn
 * the app into a probe for cloud metadata (169.254) or a LAN service, nor have
 * that data posted back out. So there is ONE module holding the rules, and
 * every fetch point — renderer, Electron main process, the dev relay — asks it.
 *
 * Two policies, because the two cases want opposite things:
 *
 *  - `assertPublicTarget` — for anything that arrives from the public internet:
 *    a remote `.domino` definition file, an `[api] external` target. https
 *    only, public address only: no loopback, no RFC1918/ULA, no link-local or
 *    cloud-metadata range, no `*.internal` / `.local`, no `0.0.0.0/8`, no
 *    carrier-grade NAT, no `user:pass@` userinfo.
 *  - `assertBackendTarget` — for the file's OWN backend, `[api] base_url`. A
 *    local or LAN backend is the primary use of this app (the dev mock, Ollama
 *    on the laptop, the NAS at 192.168.x.y), so loopback, RFC1918/ULA and
 *    `.local` are allowed. What stays refused is what a backend is never: a
 *    cloud-metadata or link-local address, `*.internal`, `0.0.0.0/8`, CGNAT,
 *    credentials, anything but http(s).
 *
 * `remoteTargetError` is the public policy with the ONE carve-out the
 * transports can actually honour: plain http on this machine (Electron's main
 * process opens http solely on loopback, and so does the dev relay) — that is
 * what `[api] external` and a locally-served definition file ride on.
 *
 * Both return null when the fetch may proceed, or the reason it may not — the
 * reason doubles as the repair hint (same philosophy as the binding-gap notes)
 * and reaches the user inside a translated sentence (see `net.blockedTarget`).
 *
 * Hostname checks are best-effort (DNS can rebalance to a private address);
 * the web build layers the deploy-side relay rules on top — the dev relay
 * imports these same predicates (see vite.web.config.ts), and every redirect
 * hop is re-validated by the shared loop in @core/net/targets.
 */

/** Where a host lives — one label per range a policy has an opinion about. */
export type HostClass =
  'public' | 'loopback' | 'rfc1918' | 'local' | 'internal' | 'link-local' | 'cgnat' | 'unspecified'

/** The two policies; `public` is the strict one, `backend` the relaxed one. */
export type TargetPolicy = 'public' | 'backend'

/** A policy check as a value: null when the fetch may proceed, the reason why not. */
export type TargetChecker = (url: URL) => string | null

/** What a non-public class is, in the words a model (and the user) reads. */
const HOST_NOTE: Record<Exclude<HostClass, 'public'>, string> = {
  loopback: 'private loopback address (this machine)',
  rfc1918: 'private LAN address',
  local: 'private .local (mDNS) name',
  internal: 'private internal-service name',
  'link-local': 'private link-local / cloud-metadata address',
  cgnat: 'private carrier-grade-NAT address',
  unspecified: 'private 0.0.0.0/8 (this-network) address'
}

/** The classes a `[api] base_url` backend may live in. */
const BACKEND_CLASSES: ReadonlySet<HostClass> = new Set<HostClass>([
  'public',
  'loopback',
  'rfc1918',
  'local'
])

/** This machine's own hosts — the only place plain http is fetchable. */
export function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (h === 'localhost' || h.endsWith('.localhost')) return true
  if (h === '::1') return true
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)
}

/** LAN / metadata / unique-local ranges that must never be a fetch target. */
export function isPrivateHost(hostname: string): boolean {
  return classifyHost(hostname) !== 'public'
}

/**
 * The device-log form of a host: anything the fence reads as private —
 * loopback, RFC1918 (10./172.16–31./192.168.), link-local, CGNAT, ULA,
 * `.local`/`.internal` names — collapses to `lan-host`, because a phone log
 * must not disclose where on the user's network the provider lives. A public
 * provider host (api.openai.com…) passes through; the port is dropped, as it
 * adds nothing a log needs. The Java plugin's `maskHost` mirrors this rule.
 */
export function logSafeHost(hostWithPort: string): string {
  const host = hostWithPort.replace(/:\d+$/, '')
  return isPrivateHost(host) ? 'lan-host' : host
}

/** RFC1918 (v4) and unique-local (fc00::/7): a LAN backend — allowed for `base_url`. */
export function isRfc1918Host(hostname: string): boolean {
  return classifyHost(hostname) === 'rfc1918'
}

/** 169.254/16 and fe80::/10: the cloud-metadata relay hop — never a target. */
export function isLinkLocalHost(hostname: string): boolean {
  return classifyHost(hostname) === 'link-local'
}

/** CGNAT (100.64.0.0/10): carrier-internal space, never a public site. */
export function isCgnatHost(hostname: string): boolean {
  return classifyHost(hostname) === 'cgnat'
}

/** `internal` / `*.internal`: service names that resolve inside a cloud network. */
export function isInternalHost(hostname: string): boolean {
  return classifyHost(hostname) === 'internal'
}

/** `.local` (mDNS) and `.localhost` names, as the policies see them. */
export function isLocalNameHost(hostname: string): boolean {
  return classifyHost(hostname) === 'local'
}

/** Bracket- and trailing-dot-free, lowercase form of a URL hostname. */
function hostForm(hostname: string): string {
  return hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '')
}

/**
 * The IPv4 an IPv6 literal embeds, in dotted form. Both spellings, because the
 * URL parser rewrites one into the other — `::ffff:127.0.0.1` arrives here as
 * its HEX form `::ffff:7f00:1`. The stack routes these to the embedded v4
 * address, so that is the address to judge.
 */
function embeddedV4(h: string): string | null {
  const dotted = /:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(h)
  if (dotted) return dotted[1]
  const mapped = /^::ffff:([0-9a-f]{1,4}(?::[0-9a-f]{1,4})?)$/.exec(h)
  if (!mapped) return null
  const parts = mapped[1].split(':').map((p) => parseInt(p, 16))
  const word32 = parts.length === 2 ? ((parts[0] << 16) | parts[1]) >>> 0 : (parts[0] ?? 0) >>> 0
  return `${(word32 >>> 24) & 255}.${(word32 >>> 16) & 255}.${(word32 >>> 8) & 255}.${word32 & 255}`
}

/**
 * One pass over the ranges, so the policies differ only in which labels they
 * accept — never in how a host is read.
 */
export function classifyHost(hostname: string): HostClass {
  const h = hostForm(hostname)
  if (isLoopbackHost(h)) return 'loopback'
  // `metadata.google.internal` and friends resolve to link-local inside clouds.
  if (h === 'internal' || h.endsWith('.internal')) return 'internal'
  if (h.endsWith('.local')) return 'local'
  const v4 = embeddedV4(h) ?? (/^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h) ? h : null)
  if (v4) {
    const octets = v4.split('.')
    const a = Number(octets[0])
    const b = Number(octets[1])
    if (a === 0) return 'unspecified'
    if (a === 127) return 'loopback'
    if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) return 'rfc1918'
    if (a === 169 && b === 254) return 'link-local'
    if (a === 100 && b >= 64 && b <= 127) return 'cgnat'
    return 'public'
  }
  // IPv6: unspecified, unique-local fc00::/7, link-local fe80::/10 — compared
  // on the first hextet, lowercase.
  const m6 = /^([0-9a-f]{1,4}):/.exec(h)
  if (m6) {
    const head = parseInt(m6[1], 16)
    if (head === 0) return 'unspecified'
    if ((head & 0xfe00) === 0xfc00) return 'rfc1918' // fc00::–fdff::
    if ((head & 0xffc0) === 0xfe80) return 'link-local' // fe80::–febf::
  }
  return 'public'
}

function policyError(url: URL, policy: TargetPolicy): string | null {
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    return `target must be an http(s) URL, not "${url.protocol}"`
  }
  if (url.username || url.password) return 'target must not carry user:pass credentials'
  const cls = classifyHost(url.hostname)
  if (policy === 'public') {
    if (url.protocol !== 'https:') {
      return `plain http is allowed only on localhost for a public target — use https:// for "${url.hostname}"`
    }
    if (cls !== 'public') {
      return `target "${url.hostname}" is a ${hostNote(cls)} — this target must be a public host`
    }
    return null
  }
  if (!BACKEND_CLASSES.has(cls)) {
    return `target "${url.hostname}" is a ${hostNote(cls)} — [api] base_url may name a local or LAN backend only`
  }
  return null
}

/** A non-public class, in the words a model (and the user) reads. */
function hostNote(cls: HostClass): string {
  return cls === 'public' ? 'public address' : HOST_NOTE[cls]
}

/**
 * The strict policy: remote definition files and `[api] external` targets.
 * See the module note for what it refuses and why.
 */
export function assertPublicTarget(url: URL): string | null {
  return policyError(url, 'public')
}

/**
 * The relaxed policy for `[api] base_url`: this app's backends are usually
 * local, so loopback, RFC1918/ULA and `.local` are fine — cloud metadata,
 * link-local, `*.internal`, `0.0.0.0/8` and CGNAT are not.
 */
export function assertBackendTarget(url: URL): string | null {
  return policyError(url, 'backend')
}

/**
 * The public policy with the one carve-out the transports honour: plain http
 * on this machine, which is where the dev mock and a locally-served `.domino`
 * live. This is the fence behind `[api] external = https` and the fence a
 * remote definition file is read behind.
 */
export function remoteTargetError(url: URL): string | null {
  const why = assertPublicTarget(url)
  if (why && url.protocol === 'http:' && isLoopbackHost(url.hostname)) return null
  return why
}

/** `externalTargetError` over a parsed URL — refuses with a model-readable reason. */
export function externalTargetUrlError(url: URL): string | null {
  return remoteTargetError(url)
}

/**
 * Validate one absolute `[api] external` target as written in the file.
 * Returns null when the fetch may proceed, or the reason it may not.
 */
export function externalTargetError(raw: string): string | null {
  const trimmed = raw.trim()
  let u: URL
  try {
    u = new URL(trimmed)
  } catch {
    return `external target "${trimmed.slice(0, 120)}" is not a valid absolute URL`
  }
  return remoteTargetError(u)
}
