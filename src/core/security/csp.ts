/**
 * The Content-Security-Policy shipped to every Domino renderer, defined once
 * and imported by each build (the web/Capacitor page injects it as a meta tag
 * in vite.web.config.ts; the packaged Electron app serves it as a response
 * header from src/shell-electron/main.ts). One string for both, because two
 * copies drift and a silent hole opens in whichever one nobody remembers to
 * update.
 *
 * script-src 'self' is the point: app screens are DATA rendered through a
 * component whitelist, so no domino or feed payload ever earns the right to
 * execute. An injected <script>, inline handler or javascript: URL dies here
 * even if some render path ever lets markup slip through. style-src needs
 * 'unsafe-inline' because React/CSS-variable styling writes style attributes;
 * images/media allow remote because feed thumbnails are remote by design.
 * frame-ancestors 'none': a domino app is never a clickjacking surface.
 */

/** Everything the renderer may fetch cross-scheme; see the desktop note for
 * why http(s) is NOT in the desktop list. */
const WEB_CONNECT_SRC = "'self' https: http://127.0.0.1:* http://localhost:*"

/**
 * Desktop connect-src: 'self' plus the app's own domino: scheme.
 *
 * The renderer never fetches a provider or [api] backend itself in Electron:
 * every outbound http(s) call rides the net:fetch IPC bridge into the main
 * process (src/core/net.ts bridgedFetch — all call sites pass string bodies,
 * so none falls back to the in-page fetch; verified across @core/net,
 * @core/llm/sse, @core/agent/api, @core/feeds/store and Runtime), and there
 * are no WebSockets, EventSources or XHR. The one fetch the page does make
 * directly is the remote-`.domino` read over the privileged domino: scheme
 * (src/renderer/src/loadDomino.ts), so that is all 'self' does not already
 * cover. Keeping https: out here is deliberate: the main process re-checks
 * every URL and hop, and a policy that allowed it would tempt a future
 * in-page fetch around that fence.
 */
const DESKTOP_CONNECT_SRC = "'self' domino:"

/** Assembled in directive order; identical for both builds except connect-src. */
function policy(connectSrc: string): string {
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' https: data: blob:",
    "media-src 'self' https: blob:",
    "font-src 'self' data:",
    `connect-src ${connectSrc}`,
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'"
  ].join('; ')
}

/** Browser + Capacitor/Android webview: the built page's meta-tag policy. */
export const WEB_CSP = policy(WEB_CONNECT_SRC)

/** Packaged Electron renderer: the same policy, delivered as a header. */
export const DESKTOP_CSP = policy(DESKTOP_CONNECT_SRC)
