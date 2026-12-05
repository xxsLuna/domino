/**
 * WCAG contrast math, and the oklab color math the browser applies to the
 * `color-mix(in oklab, …)` tokens the soft tints are built from.
 *
 * The dark soft-chip fix (styles.css, "dark soft tints") is written in
 * `color-mix` — a unit test cannot ask the browser what it renders, so the
 * same math lives here: the test composes every chip fg/bg pair exactly as
 * CSS does and asserts the WCAG ratio. Percentages that do not sum to 100
 * (HeroUI's own token style: `X 80%, white 30%`) are NORMALIZED by browsers
 * (spec + measured in Chromium: `accent 80% + snow 30%` renders as the 72.7 /
 * 27.3 blend), so `mixOklab` divides the weights by their sum.
 */

export interface Rgb {
  r: number
  g: number
  b: number
}

/** sRGB 0..255 → linear light. */
const lin = (v: number): number => {
  const s = v / 255
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
}

const gamma = (v: number): number => {
  const c = Math.min(1, Math.max(0, v))
  const s = c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055
  return Math.round(s * 255)
}

const clamp255 = (v: number): number => Math.round(Math.min(255, Math.max(0, v)))

/** `#rgb` / `#rrggbb` → Rgb. */
export function parseHex(hex: string): Rgb {
  const h = hex.replace('#', '')
  const f = h.length === 3 ? [...h].map((c) => c + c).join('') : h
  return {
    r: parseInt(f.slice(0, 2), 16),
    g: parseInt(f.slice(2, 4), 16),
    b: parseInt(f.slice(4, 6), 16)
  }
}

export interface Oklab {
  L: number
  a: number
  b: number
}

/** sRGB → oklab (Björn Ottosson's reference matrices). */
export function rgbToOklab(c: Rgb): Oklab {
  const l = Math.cbrt(0.4122214708 * lin(c.r) + 0.5363325363 * lin(c.g) + 0.0514459929 * lin(c.b))
  const m = Math.cbrt(0.2119034982 * lin(c.r) + 0.6806995451 * lin(c.g) + 0.1073969566 * lin(c.b))
  const s = Math.cbrt(0.0883024619 * lin(c.r) + 0.2817188376 * lin(c.g) + 0.6299787005 * lin(c.b))
  return {
    L: 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    a: 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    b: 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s
  }
}

/** oklab → sRGB (out-of-gamut channels clamp, like `color(srgb …)`). */
export function oklabToRgb(c: Oklab): Rgb {
  const l_ = c.L + 0.3963377774 * c.a + 0.2158037573 * c.b
  const m_ = c.L - 0.1055613458 * c.a - 0.0638541728 * c.b
  const s_ = c.L - 0.0894841775 * c.a - 1.291485548 * c.b
  const l = l_ ** 3
  const m = m_ ** 3
  const s = s_ ** 3
  return {
    r: clamp255(gamma(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s)),
    g: clamp255(gamma(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s)),
    b: clamp255(gamma(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s))
  }
}

/** oklch → sRGB. */
export function oklchToRgb(L: number, C: number, Hdeg: number): Rgb {
  const h = (Hdeg * Math.PI) / 180
  return oklabToRgb({ L, a: C * Math.cos(h), b: C * Math.sin(h) })
}

/** `color-mix(in oklab, A pA%, B pB%)`, weights normalized when they overshoot. */
export function mixOklab(a: Rgb, b: Rgb, pA: number, pB: number): Rgb {
  const wa = pA / (pA + pB)
  const wb = pB / (pA + pB)
  const A = rgbToOklab(a)
  const B = rgbToOklab(b)
  return oklabToRgb({
    L: A.L * wa + B.L * wb,
    a: A.a * wa + B.a * wb,
    b: A.b * wa + B.b * wb
  })
}

/** WCAG 2.x relative luminance of an sRGB color. */
export function relativeLuminance(c: Rgb): number {
  return 0.2126 * lin(c.r) + 0.7152 * lin(c.g) + 0.0722 * lin(c.b)
}

/** WCAG 2.x contrast ratio, 1..21. */
export function contrastRatio(a: Rgb, b: Rgb): number {
  const l1 = relativeLuminance(a)
  const l2 = relativeLuminance(b)
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
}
