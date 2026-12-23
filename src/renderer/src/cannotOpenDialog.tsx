import { useRef } from 'react'
import { Button, Modal } from '@heroui/react'
import { Icon } from '@core/ui/icons'
import { t } from './i18n'
import { ModalDialog } from './dialogModal'

/**
 * The in-app answer to an unopenable hand-off (issue #33). When the OS hands
 * a file to the shell — an Android "Open with" intent, a double-click, a
 * drop — and the file's screens cannot be drawn here, the system alone was
 * the messenger: the app just sat on Welcome. This dialog says the one thing
 * the user needs in their own language, shows the concrete reason under it,
 * and offers the way out: pick another file (through the very loader a drop
 * uses) or close and stay put. The technical banner (the existing error
 * path) keeps carrying the details once this is dismissed.
 */
export function CannotOpenDialog({
  reason,
  onPickFile,
  onClose
}: {
  /** The concrete refusal (the load error's own user-facing sentence). */
  reason: string
  onPickFile: (file: File) => void
  onClose: () => void
}): React.JSX.Element {
  const fileInput = useRef<HTMLInputElement>(null)
  return (
    <Modal.Backdrop isOpen onOpenChange={(open) => !open && onClose()} variant="blur">
      <Modal.Container size="sm" placement="auto">
        <ModalDialog aria-label={t('app.cannotOpen')}>
          <Modal.Header>
            <Modal.Heading>{t('app.cannotOpen')}</Modal.Heading>
          </Modal.Header>
          <Modal.Body>
            <p className="text-sm text-muted">{reason}</p>
          </Modal.Body>
          <Modal.Footer className="flex items-center justify-end gap-2">
            <Button variant="secondary" onPress={onClose}>
              {t('common.close')}
            </Button>
            <Button onPress={() => fileInput.current?.click()}>
              <Icon name="file" />
              {t('welcome.pickFile')}
            </Button>
          </Modal.Footer>
          {/* The dialog's own picker: the Welcome one behind the backdrop is
              unreachable while this is up, and picking is the whole point. */}
          <input
            ref={fileInput}
            type="file"
            accept=".domino,text/plain"
            hidden
            onChange={(e) => {
              const f = e.target.files?.[0]
              e.target.value = ''
              if (!f) return
              onPickFile(f)
              onClose()
            }}
          />
        </ModalDialog>
      </Modal.Container>
    </Modal.Backdrop>
  )
}
