import { useEffect, useState } from 'react'
import { subscribeViewport } from './viewport'

/**
 * A live CSS media query — the runtime's one window-width sense. The sheet
 * uses it to pick its shape (a centered card in a wide window, a bottom
 * sheet on a phone). Updates when the window is resized or rotated.
 *
 * The query itself is re-read on every viewport measurement, not only on the
 * query's own `change` event: an Android WebView that keeps the previous
 * rotation briefly can miss or delay that event, and a sheet opened across
 * the rotation must still pick the shape of the screen now on display.
 */
export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(
    () => typeof window !== 'undefined' && window.matchMedia(query).matches
  )

  useEffect(() => {
    if (typeof window === 'undefined') return
    const read = (): void => setMatches(window.matchMedia(query).matches)
    const mq = window.matchMedia(query)
    read()
    mq.addEventListener('change', read)
    const unsubscribe = subscribeViewport(read)
    return () => {
      mq.removeEventListener('change', read)
      unsubscribe()
    }
  }, [query])

  return matches
}
