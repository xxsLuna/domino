import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  contrastRatio,
  mixOklab,
  oklchToRgb,
  parseHex,
  relativeLuminance,
  type Rgb
} from './contrast'

/**
 * Guards the dark soft-chip AA fix (styles.css, "dark soft tints").
 *
 * The CSS is written in `color-mix`, so the test recomposes each chip's real
 * fg/bg pair with the same oklab math (contrast.ts) and asserts the WCAG
 * floor. The mix percentages are READ FROM styles.css itself — a token edit
 * re-runs the math instead of silently drifting from this file.
 */

const css = readFileSync(new URL('./styles.css', import.meta.url), 'utf8')

/** `[pA, pB]` of `--<name>: color-mix(in oklab, var(--<v>) P%, <second>)`.
 *  A second color without its own percentage takes the remainder of 100. */
function mix(name: string): [number, number] {
  const m = new RegExp(
    `--${name}: color-mix\\(in oklab, var\\(--[a-z]+\\) (\\d+)%, var\\(--[a-z]+\\)(?: (\\d+)%)?\\)`
  ).exec(css)
  expect(m, `styles.css must declare --${name} as a two-stop oklab color-mix`).toBeTruthy()
  const pA = Number(m![1])
  const pB = m![2] === undefined ? 100 - pA : Number(m![2])
  return [pA, pB]
}

const TONES = ['accent', 'success', 'warning', 'danger'] as const

// The theme palette, mirroring @heroui/styles/dist/themes/default/variables.css.
const SNOW: Rgb = oklchToRgb(0.9911, 0, 0)
const ECLIPSE: Rgb = oklchToRgb(0.2103, 0.0059, 285.89)
const DARK = {
  background: oklchToRgb(0.12, 0.005, 285.823),
  // The dark theme re-declares warning/danger; accent/success stay shared.
  warning: oklchToRgb(0.8203, 0.1388, 76.34),
  danger: oklchToRgb(0.594, 0.1967, 24.63),
  accent: oklchToRgb(0.6204, 0.195, 253.83),
  success: oklchToRgb(0.7329, 0.1935, 150.81)
}
const LIGHT = {
  background: oklchToRgb(0.9702, 0, 0),
  surface: oklchToRgb(1, 0, 0),
  warning: oklchToRgb(0.7819, 0.1585, 72.33),
  danger: oklchToRgb(0.6532, 0.2328, 25.74),
  accent: DARK.accent,
  success: DARK.success
}
// The sample app ships `[ui] primary = #4f46e5`: a darker custom accent than
// the theme default, which is the worst contrast case for the accent chips.
const INDIGO = parseHex('#4f46e5')

describe('wcag contrast math', () => {
  it('matches the reference pairs', () => {
    expect(contrastRatio(parseHex('#000000'), parseHex('#ffffff'))).toBeCloseTo(21, 1)
    expect(contrastRatio(parseHex('#ffffff'), parseHex('#ffffff'))).toBeCloseTo(1, 5)
    // The two sides of the AA line for small text: 4.48 fails, 4.54 passes.
    expect(contrastRatio(parseHex('#777777'), parseHex('#ffffff'))).toBeLessThan(4.5)
    expect(contrastRatio(parseHex('#767676'), parseHex('#ffffff'))).toBeGreaterThanOrEqual(4.5)
    expect(relativeLuminance(parseHex('#ffffff'))).toBeCloseTo(1, 4)
  })

  it('round-trips black and white through oklab', () => {
    expect(relativeLuminance(oklchToRgb(0, 0, 0))).toBeLessThan(0.005)
    expect(relativeLuminance(oklchToRgb(1, 0, 0))).toBeGreaterThan(0.995)
    // oklab's mid grey sits near sRGB 50% (perceptual lightness is the point).
    const mid = oklchToRgb(0.5, 0, 0)
    expect(Math.abs(mid.r - mid.g)).toBeLessThan(2)
    expect(mid.r).toBeGreaterThan(70)
    expect(mid.r).toBeLessThan(170)
  })
})

describe('dark soft chips clear AA', () => {
  const [softP, softRest] = mix('accent-soft')
  const [fgP, fgRest] = mix('accent-soft-foreground')
  const [hoverP, hoverRest] = mix('accent-soft-hover')
  it.each(TONES)('%s chip label passes 4.5:1 (default and custom primary)', (tone) => {
    const toneColor = tone === 'accent' ? INDIGO : DARK[tone]
    const fg = mixOklab(toneColor, SNOW, fgP, fgRest)
    const bg = mixOklab(toneColor, DARK.background, softP, softRest)
    const hover = mixOklab(toneColor, DARK.background, hoverP, hoverRest)
    expect(contrastRatio(fg, bg), `${tone} fg/bg`).toBeGreaterThanOrEqual(4.5)
    // The opaque background keeps its own value over any row — but a tint
    // brightened on hover must stay AA too.
    expect(contrastRatio(fg, hover), `${tone} fg/hover-bg`).toBeGreaterThanOrEqual(4.5)
    if (tone === 'accent') {
      const fgTheme = mixOklab(DARK.accent, SNOW, fgP, fgRest)
      const bgTheme = mixOklab(DARK.accent, DARK.background, softP, softRest)
      expect(contrastRatio(fgTheme, bgTheme), 'accent fg/bg (theme default)').toBeGreaterThanOrEqual(
        4.5
      )
    }
  })
})

describe('light soft chips keep passing AA', () => {
  // HeroUI's own light tokens (unchanged by this fix) — recomputed here so a
  // future dependency bump that drops them below the floor fails visibly.
  const lightPairs: Array<[string, keyof typeof LIGHT, [number, number], [number, number]]> = [
    ['accent', 'accent', [15, 85], [70, 30]],
    ['success', 'success', [15, 85], [80, 60]],
    ['warning', 'warning', [15, 85], [80, 70]],
    ['danger', 'danger', [15, 85], [70, 40]]
  ]
  it.each(lightPairs)('%s chip label passes 4.5:1 on surface and background', (_n, key, bgMix, fgMix) => {
    const tone = LIGHT[key]
    const fg = mixOklab(tone, ECLIPSE, fgMix[0], fgMix[1])
    for (const under of [LIGHT.surface, LIGHT.background]) {
      const bg = mixOklab(tone, under, bgMix[0], bgMix[1])
      expect(contrastRatio(fg, bg), `${key} on ${JSON.stringify(under)}`).toBeGreaterThanOrEqual(4.5)
    }
  })
})
