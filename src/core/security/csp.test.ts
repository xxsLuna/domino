import { describe, expect, it } from 'vitest'
import { DESKTOP_CSP, WEB_CSP } from './csp'

/**
 * The one policy string both builds share. The web meta tag and the packaged
 * desktop header are built here, so this is where a loosening has to be
 * argued, not where it quietly happens: one test pins the exact web policy
 * (byte-for-byte the string that predates the shared module), another pins
 * what may differ between the two builds, and one guards the floor the whole
 * policy exists for.
 */

const EXPECTED_WEB = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' https: data: blob:",
  "media-src 'self' https: blob:",
  "font-src 'self' data:",
  "connect-src 'self' https: http://127.0.0.1:* http://localhost:*",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'"
].join('; ')

describe('shared CSP source', () => {
  it('the web policy is the exact string that always shipped', () => {
    expect(WEB_CSP).toBe(EXPECTED_WEB)
  })

  it('the desktop policy is the web policy with only a tighter connect-src', () => {
    const web = new Map(WEB_CSP.split('; ').map((d) => [d.slice(0, d.indexOf(' ')), d]))
    const desktop = new Map(DESKTOP_CSP.split('; ').map((d) => [d.slice(0, d.indexOf(' ')), d]))
    expect([...desktop.keys()]).toEqual([...web.keys()])
    for (const directive of web.keys()) {
      if (directive === 'connect-src') continue
      expect(desktop.get(directive)).toBe(web.get(directive))
    }
    // 'self' plus the app's own domino: scheme — nothing else. (The renderer's
    // http(s) calls ride the IPC bridge, not the page; see csp.ts.)
    expect(desktop.get('connect-src')).toBe("connect-src 'self' domino:")
  })

  it('neither build ever buys script execution with inline or eval', () => {
    for (const policy of [WEB_CSP, DESKTOP_CSP]) {
      const scriptSrc = policy.split('; ').find((d) => d.startsWith('script-src'))!
      expect(scriptSrc).toBe("script-src 'self'")
      expect(policy).not.toContain('unsafe-eval')
    }
  })
})
