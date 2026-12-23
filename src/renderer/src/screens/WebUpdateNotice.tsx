import { useSyncExternalStore } from 'react'
import { Alert } from '@core/ui/components'
import { t } from '../i18n'
import {
  applyWebUpdateNotice,
  dismissWebUpdateNotice,
  subscribeWebUpdateNotice,
  webUpdateNoticeVisible
} from '../webUpdate'

/**
 * The web/PWA "a new version is ready" notice: a floating strip at the top
 * that rides over whatever screen is open — it never steals layout, the rule
 * the desktop update dialog follows and this keeps. Reload activates the
 * waiting service worker (webUpdate.ts); the close button hides the notice
 * for this session only. Where no service worker is registered (dev, the
 * desktop/phone shells, a failed registration) the snapshot is false forever
 * and this renders nothing.
 */
export function WebUpdateNotice(): React.JSX.Element | null {
  const visible = useSyncExternalStore(
    subscribeWebUpdateNotice,
    webUpdateNoticeVisible,
    webUpdateNoticeVisible
  )
  if (!visible) return null
  return (
    <div className="web-update-notice" role="status">
      <Alert
        variant="success"
        title={t('up.webReady')}
        action={{ label: t('up.webReload'), onPress: applyWebUpdateNotice }}
        onClose={dismissWebUpdateNotice}
      />
    </div>
  )
}
