import { useEffect, useState } from 'react'
import { Button, Modal } from '@heroui/react'
import type { OpenConfirmInfo, OpenReadFrom, OpenSend } from '@core/session/openConsent'
import { setOpenConsentPrompt } from '@core/session/openConsent'
import { t } from './i18n'
import { ModalDialog } from './dialogModal'

/**
 * The "open this unfamiliar app?" confirmation. One modal, mounted once by
 * App: loadAndParse's consent gate (see @core/session/openConsent) asks
 * through the prompt registered here, so every open path — remote URL,
 * domino:// link, inline `?c=` payload, recent list, Android deep link —
 * passes this one dialog, and local files never see it.
 */

function readLabel(read: OpenReadFrom): string {
  switch (read.kind) {
    case 'inline':
      return t('oc.readsInline')
    case 'host':
      return read.host
    default:
      return t('oc.readsRemote')
  }
}

function sendLabel(send: OpenSend): string {
  switch (send.kind) {
    case 'private-external':
      return t('oc.sendPrivateExternal', { host: send.host })
    case 'external':
      return t('oc.sendExternal')
    case 'base':
      return t('oc.sendBase', { host: send.host })
    case 'none':
      return t('oc.sendNone')
  }
}

export function OpenConsentGate(): React.JSX.Element | null {
  const [ask, setAsk] = useState<{
    info: OpenConfirmInfo
    resolve: (open: boolean) => void
  } | null>(null)

  useEffect(() => {
    setOpenConsentPrompt(
      (info) =>
        new Promise<boolean>((resolve) => {
          setAsk({ info, resolve })
        })
    )
    return () => setOpenConsentPrompt(null)
  }, [])

  if (!ask) return null
  const answer = (open: boolean): void => {
    ask.resolve(open)
    setAsk(null)
  }
  return (
    <Modal.Backdrop isOpen onOpenChange={(open) => !open && answer(false)} variant="blur">
      <Modal.Container size="sm" placement="auto">
        <ModalDialog aria-label={t('oc.title')}>
          <Modal.Header>
            <Modal.Heading>{t('oc.title')}</Modal.Heading>
            <p className="text-sm text-muted">{t('oc.sub', { name: ask.info.name })}</p>
          </Modal.Header>
          <Modal.Body className="flex flex-col gap-2 text-sm">
            <p>{t('oc.reads', { where: readLabel(ask.info.read) })}</p>
            <p>{sendLabel(ask.info.send)}</p>
            <p className="text-xs text-muted">{t('oc.usesKey')}</p>
          </Modal.Body>
          <Modal.Footer className="flex items-center justify-end gap-2">
            <Button variant="secondary" onPress={() => answer(false)}>
              {t('common.cancel')}
            </Button>
            <Button onPress={() => answer(true)}>{t('oc.open')}</Button>
          </Modal.Footer>
        </ModalDialog>
      </Modal.Container>
    </Modal.Backdrop>
  )
}
