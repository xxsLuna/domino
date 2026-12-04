import { remoteTargetError } from '@core/net/external'
import { fetchGuarded, type TargetFetch } from '@core/net/targets'

/**
 * The `domino://` scheme handler as one plain function, so the fence behind a
 * `domino://` link can be tested without Electron: `main.ts` does too much at
 * import time (scheme registration, single-instance lock) to be imported from
 * a unit test, and a mocked `electron` module would test the mock, not the
 * policy. This module imports only @core — the handler is exactly the mapping
 * below, and the window around it in main.ts is `protocol.handle`.
 *
 * `domino://<name>?c=<urlencoded>` serves the inline text; anything else is a
 * remote definition file, and a domino:// link is a third party's URL: it may
 * name a public host only (the same fence that reads a downloaded `.domino`),
 * and every hop it redirects through is re-validated before it is requested —
 * a public file that answers `302 Location: https://169.254.169.254/…` must
 * not be read either. A refused target answers 502, never a fetch.
 */
export async function dominoProtocolResponse(
  requestUrl: string,
  fetchImpl: TargetFetch
): Promise<Response> {
  try {
    const url = new URL(requestUrl)
    const inline = url.searchParams.get('c')
    if (inline) {
      const text = decodeURIComponent(inline)
      return new Response(text, {
        headers: { 'content-type': 'text/plain; charset=utf-8' }
      })
    }
    const httpUrl = `https://${url.host}${url.pathname}${url.search}`
    return await fetchGuarded(fetchImpl, httpUrl, {}, remoteTargetError)
  } catch (err) {
    return new Response(`domino protocol error: ${(err as Error).message}`, {
      status: 502,
      headers: { 'content-type': 'text/plain; charset=utf-8' }
    })
  }
}
