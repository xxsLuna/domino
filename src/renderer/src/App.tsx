import { useCallback, useEffect, useRef, useState } from 'react'
import { Spinner } from '@heroui/react'
import { App as CapacitorApp } from '@capacitor/app'
import type { PluginListenerHandle } from '@capacitor/core'
import {
  defaultLlmConfig,
  loadDominoLlmConfig,
  loadLlmConfig,
  pushRecent,
  type DominoSource
} from '@core/session/prefs'
import { OpenCancelledError, recordConsent } from '@core/session/openConsent'
import { Alert } from '@core/ui/components'
import { Icon } from '@core/ui/icons'
import type { LLMConfig } from '@core/llm'
import { DominoLoadError, UnopenableDominoError, loadAndParse, type LoadedDomino } from './loadDomino'
import type { BannerError } from './llmError'
import { useBackHandler } from './backStack'
import {
  consumeWebKeyMigrationNotice,
  getStorage,
  isNativeMobile,
  onWebKeyLocked,
  syncSystemBars
} from './platform'
import { CannotOpenDialog } from './cannotOpenDialog'
import { sweepExports } from './nativeExport'
import { OpenConsentGate } from './openConsentUi'
import { useFileDrop } from './useFileDrop'
import { useSystemTheme } from './useSystemTheme'
import { t, useI18n } from './i18n'
import { Maker } from './screens/Maker'
import { Settings } from './screens/Settings'
import { Toast } from '@heroui/react'
import { UpdateDialog, type UpdateCheckOutcome, type UpdateDialogHandle } from './screens/UpdateDialog'
import { WebUpdateNotice } from './screens/WebUpdateNotice'
import { Welcome } from './screens/Welcome'
import { Runtime } from './screens/Runtime'

// StrictMode runs effects twice in dev; register the IPC listener only once.
let openFileRegistered = false

export function App(): React.JSX.Element {
  const storage = getStorage()
  const [config, setConfig] = useState<LLMConfig | null>(null)
  const [loaded, setLoaded] = useState<LoadedDomino | null>(null)
  // Bumped on every open so a newly opened domino gets a fresh runtime.
  const [openSeq, setOpenSeq] = useState(0)
  const [makerOpen, setMakerOpen] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [loadError, setLoadError] = useState<BannerError | null>(null)
  // Web (#118): one-time "your saved key moved to session memory" notice,
  // and the line shown whenever the vault is wiped (idle or manual) until
  // the key is re-entered. Off web both stay false — nothing wipes there.
  const [keyMigrated, setKeyMigrated] = useState(false)
  const [keyLocked, setKeyLocked] = useState(false)
  /**
   * The last loadError was an UNOPENABLE hand-off (issue #33): a file that
   * reached this app but has no screens it can draw. The banner carries the
   * details; this flag also raises the guidance dialog, because a file that
   * arrived from OUTSIDE (intent, double-click, drop) means the user came
   * HERE to open something — silence reads as a broken app.
   */
  const [unopenable, setUnopenable] = useState(false)
  // A domino may run on its own provider/model (kept next to, never inside,
  // the .domino file). The open domino's override wins over the global one.
  const [dominoLlm, setDominoLlm] = useState<LLMConfig | null>(null)
  const refreshDominoLlm = useCallback(() => {
    if (!loaded) {
      setDominoLlm(null)
      return
    }
    void loadDominoLlmConfig(storage, loaded.domino.id)
      .then(setDominoLlm)
      .catch(() => setDominoLlm(null))
  }, [loaded, storage])
  const systemTheme = useSystemTheme()
  useI18n() // re-render everything when the language changes

  // The update dialog lives here so Settings' "check for updates" row can
  // reopen it; the banner it replaces is gone — the modal never steals layout.
  const updateRef = useRef<UpdateDialogHandle>(null)
  const runUpdateCheck = useCallback(async (): Promise<UpdateCheckOutcome> => {
    return (await updateRef.current?.check()) ?? 'latest'
  }, [])
  // The row only means something where an updater exists (desktop bridge,
  // or the phone shell asking the release API).
  const canCheckUpdate = Boolean(window.dominoBridge?.update) || isNativeMobile()

  useEffect(() => {
    refreshDominoLlm()
  }, [refreshDominoLlm])

  // Web (#118): the first boot on this build moved any plaintext key out of
  // storage — tell the user once that a reload now means re-entering it.
  useEffect(() => {
    void consumeWebKeyMigrationNotice().then((seen) => {
      if (seen) setKeyMigrated(true)
    })
  }, [])

  // Android (#118-A): sweep leftover plaintext exports on boot. A share that
  // died before its own cleanup left a .domino sitting in filesDir/exports/;
  // every start now trims the pile to its single newest file (symlinks go
  // unconditionally). Fire-and-forget: a sweep that cannot run today runs
  // again next boot, and it never throws.
  useEffect(() => {
    if (!isNativeMobile()) return
    void sweepExports().catch(() => undefined)
  }, [])

  // A vault wipe (idle timeout or the Settings button) drops the in-memory
  // key: re-read the config (now key-less) so every provider path sees the
  // missing key and refuses the next call until it is entered again.
  useEffect(
    () =>
      onWebKeyLocked(() => {
        setKeyLocked(true)
        void loadLlmConfig(storage)
          .then(setConfig)
          .catch(() => undefined)
        refreshDominoLlm()
      }),
    [storage, refreshDominoLlm]
  )

  // Explicit domino theme wins; theme=auto (and the shell screens) follow the OS.
  const effectiveTheme =
    loaded && loaded.domino.ui.theme !== 'auto' ? loaded.domino.ui.theme : systemTheme
  useEffect(() => {
    document.documentElement.dataset.theme = effectiveTheme
    syncSystemBars(effectiveTheme)
  }, [effectiveTheme])

  // Android back / browser back: settings closes first, then the maker.
  // (The runtime registers its own handler for its screen history.)
  useBackHandler(makerOpen && !loaded, () => setMakerOpen(false))
  useBackHandler(settingsOpen, () => setSettingsOpen(false))

  const show = useCallback((result: LoadedDomino) => {
    setLoaded(result)
    setOpenSeq((n) => n + 1)
    setMakerOpen(false)
    setLoadError(null)
    setUnopenable(false)
  }, [])

  /** One path for every way a domino gets opened (file, drop, OS, maker). */
  const openSource = useCallback(
    async (source: DominoSource): Promise<void> => {
      try {
        const result = await loadAndParse(source)
        // The recents list is a convenience; the opened app is the point: a
        // storage hiccup must not swallow a file that just opened.
        await pushRecent(storage, { source, name: result.name }).catch(() => undefined)
        show(result)
      } catch (err) {
        // A consent Cancel is an answer, not a failure: stay exactly where
        // the user was (the declined file still opens on the next open,
        // with external off — see the gate in loadDomino).
        if (err instanceof OpenCancelledError) return
        setLoaded(null)
        // The banner phrase stays in the UI language; the raw reason rides
        // along only as the collapsed technical detail under it.
        setLoadError(
          err instanceof DominoLoadError
            ? { message: err.message, detail: err.detail }
            : { message: (err as Error).message }
        )
        // A file that got HERE and still has no screens gets the dialog too
        // (a transport failure is not an unopenable file — the banner says
        // why, and there is nothing for the user to re-pick yet).
        setUnopenable(err instanceof UnopenableDominoError)
      }
    },
    [show, storage]
  )

  /** "Allow" from the runtime banner / Settings: remember it, reopen with it. */
  const allowOpenConsent = useCallback(() => {
    const consent = loaded?.openConsent
    const source = loaded?.source
    if (!consent || !source) return
    void (async () => {
      await recordConsent(storage, source, consent.hash, 'allow')
      await openSource(source)
    })()
  }, [loaded, openSource, storage])

  /**
   * One .domino handed over from outside (a drop, the dialog's picker): the
   * same polite name-check first, then the one open path every source shares.
   */
  const openHandedFile = useCallback(
    async (file: File): Promise<void> => {
      if (!/\.domino$/i.test(file.name)) {
        setLoadError({ message: t('app.dropOnly', { name: file.name }) })
        return
      }
      const path = window.dominoBridge?.pathForFile?.(file)
      await openSource(path ? { type: 'file', path } : { type: 'text', text: await file.text() })
    },
    [openSource]
  )

  // Drag a .domino file anywhere onto the window to open it.
  const dragging = useFileDrop((file) => {
    void openHandedFile(file).catch((err) => setLoadError({ message: (err as Error).message }))
  })

  // Boot: BYOK config + OS-level *.domino open requests (double click / open-with).
  useEffect(() => {
    void loadLlmConfig(storage)
      .then(setConfig)
      // Boot must never hang on the spinner: fall back to defaults instead.
      .catch(() => setConfig(defaultLlmConfig()))
    const bridge = window.dominoBridge
    if (!bridge || openFileRegistered) return
    openFileRegistered = true
    bridge.onOpenFile((filePath) => void openSource({ type: 'file', path: filePath }))
  }, [openSource, storage])

  // Android/iOS deep links and document hand-offs: domino://… and the
  // content://… of an "Open with" intent arrive through the intent filters
  // (onNewIntent; the App plugin retains the cold-start one) and open via the
  // same path as files and drops — loadDomino decodes inline ?c= payloads,
  // fetches hosted .domino files, and reads content:// streams natively.
  useEffect(() => {
    if (!isNativeMobile()) return
    let live = true
    let handle: PluginListenerHandle | undefined
    void CapacitorApp.addListener('appUrlOpen', ({ url }) => {
      void openSource({ type: 'url', url })
    }).then((h) => {
      if (live) handle = h
      else void h.remove()
    })
    return () => {
      live = false
      void handle?.remove()
    }
  }, [openSource])

  if (!config) {
    return (
      <div className="boot-state" role="status">
        <Spinner />
        <p>{t('app.loading')}</p>
      </div>
    )
  }

  const errorBanner = loadError ? (
    <div className="mx-auto w-full max-w-[760px] px-4 pt-4">
      <Alert
        variant="danger"
        title={t('app.openFailTitle')}
        message={loadError.message}
        details={loadError.detail}
        onClose={() => setLoadError(null)}
      />
    </div>
  ) : null

  return (
    <div className="app">
      {keyMigrated || keyLocked ? (
        <div className="mx-auto flex w-full max-w-[760px] flex-col gap-2 px-4 pt-4">
          {keyMigrated ? (
            <Alert
              variant="warning"
              title={t('app.keyMigratedTitle')}
              message={t('app.keyMigrated')}
              onClose={() => setKeyMigrated(false)}
            />
          ) : null}
          {keyLocked ? (
            <Alert
              variant="warning"
              title={t('app.keyLockedTitle')}
              message={t('app.keyLocked')}
              action={{ label: t('common.settings'), onPress: () => setSettingsOpen(true) }}
              onClose={() => setKeyLocked(false)}
            />
          ) : null}
        </div>
      ) : null}
      {/* The web/PWA waiting-worker notice (floating, dismissable): a deployed
          shell update says so instead of running on quietly. The desktop and
          phone shells never show it — the modal below is their updater. */}
      <WebUpdateNotice />
      {loaded ? (
        <Runtime
          key={openSeq}
          loaded={loaded}
          config={dominoLlm ?? config}
          onHome={() => setLoaded(null)}
          onOpenSettings={() => setSettingsOpen(true)}
          onAllowExternal={allowOpenConsent}
        />
      ) : makerOpen ? (
        <Maker
          config={config}
          onBack={() => setMakerOpen(false)}
          onOpenSettings={() => setSettingsOpen(true)}
          onOpenDomino={(text) => void openSource({ type: 'text', text })}
        />
      ) : (
        <>
          {errorBanner}
          <Welcome
            onLoaded={show}
            onOpenSettings={() => setSettingsOpen(true)}
            onOpenMaker={() => setMakerOpen(true)}
          />
        </>
      )}

      {dragging ? (
        <div className="drop-overlay" aria-hidden>
          <div className="drop-overlay-card">
            <Icon name="file" size={28} />
            <p className="text-base font-semibold">{t('app.dropHint')}</p>
          </div>
        </div>
      ) : null}

      {settingsOpen ? (
        <Settings
          config={config}
          dominoId={loaded?.domino.id ?? null}
          openConsent={loaded?.openConsent ?? null}
          consentSource={loaded?.source ?? null}
          updateCheck={canCheckUpdate ? runUpdateCheck : undefined}
          onSaved={(next) => {
            setConfig(next)
            // A fresh save IS the re-entry the lock notice asks for.
            setKeyLocked(false)
          }}
          onDominoChanged={refreshDominoLlm}
          onConsentAllowed={allowOpenConsent}
          onClose={() => setSettingsOpen(false)}
        />
      ) : null}

      {/* An unopenable hand-off gets words, not system silence (issue #33):
          the dialog rides over Welcome with the way out — pick another file
          or close. The banner behind it keeps carrying the full details. */}
      {unopenable && loadError ? (
        <CannotOpenDialog
          reason={loadError.message}
          onPickFile={(file) =>
            void openHandedFile(file).catch((err) =>
              setLoadError({ message: (err as Error).message })
            )
          }
          onClose={() => setUnopenable(false)}
        />
      ) : null}

      {/* The open-confirmation modal: one dialog serving every open path —
          remote URL, domino:// link, inline payload, recents, deep link. */}
      <OpenConsentGate />

      {/* The self-update dialog: checks once at launch, reopened from the
          Settings info section; never blocks startup. */}
      <UpdateDialog ref={updateRef} />

      {/* The app-wide toast region (HeroUI): where a failed update check —
          and future transient notices — surface without stealing layout. */}
      <Toast.Provider placement="bottom" />
    </div>
  )
}
