import { describe, expect, it } from 'vitest'
import {
  applyViewport,
  preferredViewportSize,
  viewportLayout,
  VIEWPORT_SHORT_MAX,
  VIEWPORT_WIDE_MIN
} from './viewport'

/**
 * The rotation/height fix is keyed off one measurement. These pin the
 * source priority (visualViewport first: it is the size on screen and the
 * value that follows a rotation/keyboard earliest), the rounding, and the
 * breakpoints the CSS mirror reads.
 */
describe('preferredViewportSize', () => {
  it('prefers the visual viewport over a lagging layout viewport', () => {
    // An Android WebView keeping the previous rotation: innerWidth/Height
    // still report portrait while visualViewport already reports landscape.
    expect(
      preferredViewportSize({
        visualViewport: { width: 717, height: 360 },
        innerWidth: 360,
        innerHeight: 717
      })
    ).toEqual({ width: 717, height: 360 })
  })

  it('falls back to innerWidth/innerHeight when visualViewport is missing', () => {
    expect(
      preferredViewportSize({ visualViewport: null, innerWidth: 390, innerHeight: 844 })
    ).toEqual({ width: 390, height: 844 })
  })

  it('ignores a pinch-zoomed visual viewport (fixed overlays still cover the screen)', () => {
    expect(
      preferredViewportSize({
        visualViewport: { width: 195, height: 422, scale: 2 },
        innerWidth: 390,
        innerHeight: 844
      })
    ).toEqual({ width: 390, height: 844 })
  })

  it('rounds fractional CSS pixels and never reports a negative size', () => {
    expect(
      preferredViewportSize({
        visualViewport: { width: 390.4, height: 843.6 },
        innerWidth: 0,
        innerHeight: 0
      })
    ).toEqual({ width: 390, height: 844 })
    expect(
      preferredViewportSize({
        visualViewport: { width: -1, height: -1 },
        innerWidth: 0,
        innerHeight: 0
      })
    ).toEqual({ width: 0, height: 0 })
  })
})

describe('viewportLayout', () => {
  it('mirrors the CSS breakpoints the overlays use', () => {
    expect(viewportLayout({ width: VIEWPORT_WIDE_MIN - 1, height: 844 })).toEqual({
      wide: false,
      short: false
    })
    expect(viewportLayout({ width: VIEWPORT_WIDE_MIN, height: 844 })).toEqual({
      wide: true,
      short: false
    })
    expect(viewportLayout({ width: 1200, height: VIEWPORT_SHORT_MAX + 1 })).toEqual({
      wide: true,
      short: false
    })
    expect(viewportLayout({ width: 1200, height: VIEWPORT_SHORT_MAX })).toEqual({
      wide: true,
      short: true
    })
  })

  it('marks every low landscape viewport as short', () => {
    for (const [width, height] of [
      [844, 390],
      [800, 360],
      [1200, 540]
    ]) {
      expect(viewportLayout({ width, height }).short).toBe(height <= 480)
    }
  })
})

describe('applyViewport', () => {
  it('writes px custom properties and the breakpoint attributes', () => {
    const values = new Map<string, string>()
    const root = {
      style: { setProperty: (name: string, value: string) => values.set(name, value) },
      dataset: {} as DOMStringMap
    }
    applyViewport(root, { width: 717, height: 360 })
    expect(values.get('--visual-viewport-width')).toBe('717px')
    expect(values.get('--visual-viewport-height')).toBe('360px')
    expect(root.dataset.vpWide).toBe('true')
    expect(root.dataset.vpShort).toBe('true')
  })
})
