import type { TargetChecker } from './external'

/**
 * The fetch that validates every hop.
 *
 * Checking a URL before `fetch` is not enough on its own: the default redirect
 * mode follows `Location` silently, so a public https target that answers
 * `302 Location: https://169.254.169.254/…` walks straight past a guard that
 * only saw the first URL. So a guarded fetch asks for `redirect: 'manual'` and
 * re-runs the policy on each hop itself — the same few lines whether the
 * transport underneath is the platform fetch, the Electron main process
 * (`net.fetch`) or the dev relay.
 *
 * Callers that own the chain themselves (they got `redirect: 'manual'` from
 * here and will loop) get the 3xx back after ONE validated request; callers
 * that let this loop follow get the final response after at most
 * `MAX_TARGET_HOPS` redirects. Response bodies are left untouched — each
 * caller already caps its own read.
 */

/** Redirect hops one guarded fetch may take — the same cap the dev relay uses. */
export const MAX_TARGET_HOPS = 5

/** A target (or one of its redirects) the policy refuses. */
export class TargetBlockedError extends Error {
  constructor(
    /** The exact URL that was refused — the one the message should name. */
    public readonly target: string,
    /** The policy's own words, ready to interpolate into a translated sentence. */
    public readonly why: string
  ) {
    super(`${why} (${target})`)
    this.name = 'TargetBlockedError'
  }
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])

/**
 * Just enough of `fetch` for one guarded request: a URL string in, a response
 * out. `globalThis.fetch`, the renderer's swapped-in transport and Electron's
 * `net.fetch` all satisfy it, which is why the hop loop lives once.
 */
export type TargetFetch = (input: string, init: RequestInit) => Promise<Response>

/**
 * Fetch `raw` under `assert`, re-validating every hop. Throws
 * `TargetBlockedError` for the first URL the policy refuses (including a
 * redirect target) or when the chain runs past `MAX_TARGET_HOPS`.
 */
export async function fetchGuarded(
  fetchImpl: TargetFetch,
  raw: string,
  init: RequestInit,
  assert: TargetChecker
): Promise<Response> {
  let current: URL
  try {
    current = new URL(raw)
  } catch {
    throw new TargetBlockedError(raw, 'target is not a valid absolute URL')
  }
  // A caller that asked for manual redirects loops here itself; this loop only
  // ever makes the one validated request it was asked for.
  const callerOwnsRedirects = init.redirect === 'manual'
  let method = (init.method ?? 'GET').toUpperCase()
  let body = init.body

  for (let hop = 0; ; hop++) {
    const why = assert(current)
    if (why) throw new TargetBlockedError(current.href, why)
    if (hop > MAX_TARGET_HOPS) {
      throw new TargetBlockedError(current.href, `too many redirects (max ${MAX_TARGET_HOPS})`)
    }
    const res = await fetchImpl(current.href, {
      ...init,
      method,
      // Explicit: a redirect that turns this into a GET must not carry the
      // body the caller started with.
      body: body ?? undefined,
      redirect: 'manual'
    })
    if (callerOwnsRedirects || !REDIRECT_STATUSES.has(res.status)) return res
    const location = res.headers.get('location')
    if (!location) return res // a redirect with nowhere to go: let the caller see it
    void res.body?.cancel().catch(() => {})
    try {
      current = new URL(location, current)
    } catch {
      throw new TargetBlockedError(location, 'redirect target is not a valid URL')
    }
    // Same shape as a browser: a 303, and a 301/302 answer to a POST, continue
    // with GET and no body.
    if (res.status === 303 || (res.status !== 307 && res.status !== 308 && method === 'POST')) {
      method = 'GET'
      body = undefined
    }
  }
}
