/**
 * The one live viewport sense.
 *
 * `100dvh` is the modern answer to "how tall is the screen right now?" — it
 * follows the soft keyboard and, in a current Chromium, a rotation. But the
 * phone shell is an Android WebView, and that WebView has been seen to keep
 * evaluating the OLD orientation for a moment (or, on some Samsung builds,
 * until something forces a layout pass): the page still reports the previous
 * width/height and `@media` blocks still match the previous rotation, so a
 * settings dialog laid out for landscape hangs off a portrait screen (and the
 * reverse). Restarting the page kept the stale geometry, which rules out a
 * React state cache — the viewport itself was sticky.
 *
 * This module writes the *measured* viewport onto the root as two px custom
 * properties and two data attributes, and re-measures on every signal the
 * platform offers (resize, orientationchange, visualViewport resize, screen
 * orientation change, app resume, pageshow). The CSS then sizes the overlay
 * and mirrors its two breakpoints (`640px` wide, `480px` short) from the data
 * attributes, so the dialog follows the screen even while the WebView's media
 * queries are still catching up. `visualViewport` is preferred because it is
 * the size the user actually sees — it shrinks with the keyboard and is the
 * value that tracks a rotation first.
 */

/** A viewport size in CSS pixels, rounded for stable comparisons. */
export interface ViewportSize {
  width: number
  height: number
}

/** The parts of `window` the measurement reads (a plain object in tests). */
export interface ViewportSource {
  visualViewport?: { width: number; height: number; scale?: number } | null
  innerWidth: number
  innerHeight: number
  clientWidth?: number
  clientHeight?: number
}

/**
 * The viewport width/height the user is looking at right now. A pinch-zoomed
 * `visualViewport` is smaller than the layout viewport and fixed overlays
 * should still cover the screen, so zoom falls back to inner dimensions.
 */
export function preferredViewportSize(src: ViewportSource): ViewportSize {
  const vv = src.visualViewport
  const zoomed = typeof vv?.scale === 'number' && Math.abs(vv.scale - 1) > 0.01
  const usable = zoomed ? null : vv
  const width = usable?.width ?? src.innerWidth ?? src.clientWidth ?? 0
  const height = usable?.height ?? src.innerHeight ?? src.clientHeight ?? 0
  return {
    width: Math.max(0, Math.round(width)),
    height: Math.max(0, Math.round(height))
  }
}

/** The two CSS breakpoints the overlays mirror from the measured viewport. */
export const VIEWPORT_WIDE_MIN = 640
export const VIEWPORT_SHORT_MAX = 480

export interface ViewportLayout {
  /** `min-width: 640px` — a wide window (desktop card, landscape tablet). */
  wide: boolean
  /** `max-height: 480px` — a low window (landscape phone, open keyboard). */
  short: boolean
}

export function viewportLayout({ width, height }: ViewportSize): ViewportLayout {
  return { wide: width >= VIEWPORT_WIDE_MIN, short: height <= VIEWPORT_SHORT_MAX }
}

const listeners = new Set<() => void>()

/**
 * Re-run `listener` after every viewport measurement (the hook that answers
 * `matchMedia` uses this to re-read a query after a rotation even when the
 * WebView never fired the query's own `change` event).
 */
export function subscribeViewport(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/**
 * Apply one measurement to the document root. Pure enough to unit test: the
 * caller hands in the element, the size and the setter.
 */
export function applyViewport(
  root: { style: { setProperty(name: string, value: string): void }; dataset: DOMStringMap },
  size: ViewportSize
): void {
  if (size.width > 0) root.style.setProperty('--visual-viewport-width', `${size.width}px`)
  if (size.height > 0) root.style.setProperty('--visual-viewport-height', `${size.height}px`)
  const { wide, short } = viewportLayout(size)
  root.dataset.vpWide = wide ? 'true' : 'false'
  root.dataset.vpShort = short ? 'true' : 'false'
}

let installed = false

/**
 * Start tracking the live viewport. Idempotent, app-lifetime (the listeners
 * live as long as the page), and safe to call before the first render.
 */
export function installViewportSync(): void {
  if (installed || typeof window === 'undefined' || typeof document === 'undefined') return
  installed = true

  const root = document.documentElement
  const measure = (): ViewportSize =>
    preferredViewportSize({
      visualViewport: window.visualViewport,
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      clientWidth: document.documentElement.clientWidth,
      clientHeight: document.documentElement.clientHeight
    })

  const notify = (): void => {
    for (const listener of listeners) {
      try {
        listener()
      } catch {
        /* one broken subscriber must not stop the rest (or the measurement) */
      }
    }
  }

  let pending: number[] = []
  const clearPending = (): void => {
    for (const id of pending) window.clearTimeout(id)
    pending = []
  }

  /**
   * Measure now, again on the next frame, and once more after the native
   * layout settles. A WebView rotation can deliver its new size tens or
   * hundreds of milliseconds after the event; the delayed passes catch that
   * without polling forever.
   */
  const sync = (): void => {
    const size = measure()
    applyViewport(root, size)
    notify()
    clearPending()
    requestAnimationFrame(() => {
      const next = measure()
      applyViewport(root, next)
      notify()
    })
    for (const ms of [80, 200, 450]) {
      pending.push(
        window.setTimeout(() => {
          const next = measure()
          applyViewport(root, next)
          notify()
        }, ms)
      )
    }
  }

  window.addEventListener('resize', sync)
  window.addEventListener('orientationchange', sync)
  window.addEventListener('pageshow', sync)
  window.addEventListener('focus', sync)
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) sync()
  })
  window.visualViewport?.addEventListener('resize', sync)
  window.screen.orientation?.addEventListener?.('change', sync)

  // The initial measurement runs before the first paint of the app.
  sync()
}
