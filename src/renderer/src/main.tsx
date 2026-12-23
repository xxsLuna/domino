import React from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App'
import { ErrorBoundary } from './ErrorBoundary'
import { I18nProvider } from './i18n'
import { installLinkHandling, installPlatformFetch, installTerminateFlush, isElectron, isNativeMobile } from './platform'
import { watchWebUpdate } from './webUpdate'
import { installViewportSync } from './viewport'
import './styles.css'

installPlatformFetch()
installLinkHandling()
installTerminateFlush()
// Before the first render: the overlay geometry reads these custom properties,
// and a rotation may already have happened while the shell was loading.
installViewportSync()

// Production web build only: cache the shell so the app (and every screen
// already opened) keeps working offline. Dev/preview keeps live reloading.
// The same registration drives the waiting-worker update notice (webUpdate):
// web/PWA asks the user with a banner; the desktop/phone shells, which have
// their own updaters, keep auto-skipping exactly as before.
if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    watchWebUpdate({
      container: () => navigator.serviceWorker,
      register: () =>
        navigator.serviceWorker
          .register(new URL('sw.js', document.baseURI).href, { scope: './' })
          .catch(() => null),
      reload: () => window.location.reload(),
      onVisible: (cb) => {
        const onVisibility = (): void => {
          if (document.visibilityState === 'visible') cb()
        }
        document.addEventListener('visibilitychange', onVisibility)
        return () => document.removeEventListener('visibilitychange', onVisibility)
      },
      mode: isElectron() || isNativeMobile() ? 'auto' : 'notice'
    })
  })
}

const root = document.getElementById('root')
if (!root) throw new Error('#root missing')
createRoot(root).render(
  <React.StrictMode>
    {/* Whole-app backstop: without it one throwing component leaves a blank
        page with nothing left to click (the old behavior, verified). */}
    <ErrorBoundary>
      <I18nProvider>
        <App />
      </I18nProvider>
    </ErrorBoundary>
  </React.StrictMode>
)
