import { useEffect, useRef } from 'react'

/**
 * `aria-modal` for HeroUI dialogs, written straight onto the dialog element.
 *
 * react-aria's dialog hook deliberately drops `aria-modal` from its props
 * (a Safari iframe-focus bug; it aria-hides the outside instead), and its
 * DOM filter swallows the attribute before it can render — so a HeroUI
 * `<Modal.Dialog aria-modal>` draws role=dialog with NO aria-modal, and the
 * 0.5.5 review read those dialogs as non-modal. This ref stamps the real
 * attribute on mount: every dialog it backs has a backdrop and a focus
 * trap, so the honest dialog semantics is modal (an assistive tech that
 * reads the tree, not the ARIA live patch, must know the page behind is
 * inert). The history drawer needs none of this — it is hand-written
 * markup that carries aria-modal directly.
 */
export function useAriaModal<T extends Element>(): React.RefObject<T | null> {
  const ref = useRef<T | null>(null)
  useEffect(() => {
    ref.current?.setAttribute('aria-modal', 'true')
  })
  return ref
}
