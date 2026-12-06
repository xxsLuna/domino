import { AlertDialog, Modal } from '@heroui/react'
import type { ComponentProps, Ref } from 'react'
import { useAriaModal } from './useAriaModal'

// HeroUI types these slot components without `ref` even though they forward
// it (React 19 passes refs as plain props through the slot spread).
type WithRef<P> = (props: P & { ref?: Ref<HTMLElement> }) => React.JSX.Element

/**
 * `Modal.Dialog` / `AlertDialog.Dialog` that actually render `aria-modal`.
 * react-aria's DOM filter drops the attribute from JSX (see useAriaModal),
 * so the dialogs that ship a backdrop and a focus trap get the attribute
 * stamped on their element instead — every one of these IS modal. Use them
 * instead of the raw HeroUI components for every runtime dialog.
 */
export function ModalDialog({
  children,
  ...rest
}: ComponentProps<typeof Modal.Dialog>): React.JSX.Element {
  const ref = useAriaModal<HTMLElement>()
  const Dialog: WithRef<ComponentProps<typeof Modal.Dialog>> = Modal.Dialog
  return (
    <Dialog ref={ref} {...rest}>
      {children}
    </Dialog>
  )
}

export function AlertDialogModal({
  children,
  ...rest
}: ComponentProps<typeof AlertDialog.Dialog>): React.JSX.Element {
  const ref = useAriaModal<HTMLElement>()
  const Dialog: WithRef<ComponentProps<typeof AlertDialog.Dialog>> = AlertDialog.Dialog
  return (
    <Dialog ref={ref} {...rest}>
      {children}
    </Dialog>
  )
}
