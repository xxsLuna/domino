import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState
} from 'react'
import { Button, ProgressBar, Spinner, Modal, toast } from '@heroui/react'
import { registerPlugin } from '@capacitor/core'
import { Icon } from '@core/ui/icons'
import { isNewer, RELEASES_REPO, RELEASES_URL } from '@core/version'
import type { UpdateAttempt, UpdateInfo, UpdateSource } from '../platform'
import { createNativeInstallSource, type DominoInstallPlugin } from '../nativeInstall'
import { t } from '../i18n'
import { ModalDialog } from '../dialogModal'
import { parseReleaseNotes, type NoteLine, type ReleaseNotes } from '../releaseNotes'
import { isSkipped, skipVersion } from '../updateSkip'

declare const __APP_VERSION__: string

/**
 * Android without the install plugin (web shell, older build): the browser
 * route, honestly labeled — the constant release page (D7), no feed URL, no
 * verification this side of the OS.
 */
function browserSource(): UpdateSource {
  return {
    mode: 'mobile',
    async check() {
      const res = await fetch(`https://api.github.com/repos/${RELEASES_REPO}/releases/latest`, {
        headers: { accept: 'application/vnd.github+json' }
      })
      // A failed lookup is an error, not "no update": the caller must be able
      // to tell the two apart (B1).
      if (!res.ok) throw new Error(`GitHub API ${res.status}`)
      const rel = (await res.json()) as {
        tag_name: string
        body?: string
        html_url: string
        assets: Array<{ name: string; browser_download_url: string; size: number }>
      }
      const version = rel.tag_name.replace(/^v/i, '')
      const apk = rel.assets.find((a) => a.name.endsWith('-android.apk'))
      if (!apk || !isNewer(version, __APP_VERSION__)) return null
      return {
        current: __APP_VERSION__,
        version,
        notes: rel.body ?? '',
        url: rel.html_url,
        assetName: apk.name,
        size: apk.size
      }
    },
    install(onProgress) {
      // D7: the constant release-page URL — the asset URL is a redirect feed
      // the fallback path does not (and per the design, must not) follow.
      window.open(RELEASES_URL, '_blank', 'noopener')
      onProgress({ phase: 'handedOff' })
    },
    openReleases: () => window.open(RELEASES_URL, '_blank', 'noopener'),
    note: () => t('up.browserNote')
  }
}

/**
 * Android (Capacitor): with the DominoInstall plugin present the update is a
 * real in-app flow (download → verify → installer handoff, design 0.8.0);
 * without it the browser route stays the only honest option.
 */
function mobileSource(): UpdateSource | null {
  const cap = (
    window as {
      Capacitor?: { isNativePlatform?: () => boolean; isPluginAvailable?: (n: string) => boolean }
    }
  ).Capacitor
  if (!cap?.isNativePlatform?.()) return null
  if (cap.isPluginAvailable?.('DominoInstall')) {
    try {
      return createNativeInstallSource(
        registerPlugin<DominoInstallPlugin>('DominoInstall'),
        __APP_VERSION__
      )
    } catch {
      /* plugin proxy unavailable: the browser route below */
    }
  }
  return browserSource()
}

function useUpdateSource(): UpdateSource | null {
  return useMemo(() => {
    const desktop = window.dominoBridge?.update
    if (desktop) return { mode: 'desktop', ...desktop }
    return mobileSource()
  }, [])
}

type State =
  | { kind: 'hidden' }
  | { kind: 'available'; info: UpdateInfo }
  | { kind: 'downloading'; info: UpdateInfo; pct: number }
  | { kind: 'installing'; info: UpdateInfo }
  | { kind: 'handedOff'; info: UpdateInfo }
  | { kind: 'failed'; info: UpdateInfo; message: string }
  /** A leftover install-attempt marker: the last update never completed. */
  | { kind: 'incomplete'; attempt: UpdateAttempt }

const mb = (bytes: number): string =>
  bytes >= 1_048_576 ? `${(bytes / 1_048_576).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`

/**
 * Where the update comes from: the release repository (host + org/repo),
 * not the CDN host an asset happens to redirect through — "where" the user
 * is downloading from, in one honest line.
 */
const releaseSource = (): string => {
  try {
    return `${new URL(RELEASES_URL).hostname}/${RELEASES_REPO}`
  } catch {
    return RELEASES_REPO
  }
}

/** No progress for this long (an OS prompt, a quiet disk) earns a nudge. */
const STALL_MS = (window as { __UPDATE_STALL_MS__?: number }).__UPDATE_STALL_MS__ ?? 60_000

/**
 * The three honest outcomes of one update check: an update was found (the
 * dialog opens), the app is on the newest version, or the check itself
 * failed — failure says so instead of hiding behind "you are up to date".
 */
export type UpdateCheckOutcome = 'update' | 'latest' | 'failed'

export interface UpdateDialogHandle {
  /**
   * Settings › info/update › "check for updates": asks the updater again and
   * opens the dialog even for a version "later" skipped. The dialog opens
   * only on 'update'; 'failed' is reported as a toast + console line (B1),
   * never as a dialog with a retry button (that button is for install runs).
   */
  check(): Promise<UpdateCheckOutcome>
}

function NoteLineView({
  line,
  onOpenReleases
}: {
  line: NoteLine
  onOpenReleases: () => void
}): React.JSX.Element {
  // Plain text only: a markdown link became a label, and pressing it goes to
  // the release page — the response's own URLs are never followed.
  return (
    <>
      {line.segments.map((s, i) =>
        s.link ? (
          <button key={i} type="button" className="link" onClick={onOpenReleases}>
            {s.text}
          </button>
        ) : (
          <span key={i}>{s.text}</span>
        )
      )}
    </>
  )
}

function NoteBlocks({
  notes,
  onOpenReleases
}: {
  notes: ReleaseNotes
  onOpenReleases: () => void
}): React.JSX.Element {
  const blocks: Array<{ kind: 'ul'; items: NoteLine[] } | { kind: 'line'; line: NoteLine }> = []
  for (const line of notes.full) {
    const tail = blocks[blocks.length - 1]
    if (line.kind === 'bullet' && tail?.kind === 'ul') tail.items.push(line)
    else blocks.push({ kind: 'line', line })
  }
  return (
    <>
      {blocks.map((block, i) =>
        block.kind === 'ul' ? (
          <ul key={i} className="flex list-disc flex-col gap-1 ps-5">
            {block.items.map((line, j) => (
              <li key={j}>
                <NoteLineView line={line} onOpenReleases={onOpenReleases} />
              </li>
            ))}
          </ul>
        ) : block.line.kind === 'heading' ? (
          <h5 key={i} className="pt-1 text-sm font-semibold">
            <NoteLineView line={block.line} onOpenReleases={onOpenReleases} />
          </h5>
        ) : (
          <p key={i} className="text-sm text-muted">
            <NoteLineView line={block.line} onOpenReleases={onOpenReleases} />
          </p>
        )
      )}
    </>
  )
}

/**
 * The update dialog (0.7.2): one centered modal over the app — never a bar
 * that steals layout — stating the facts (current → new version, exact
 * asset file, size, source host), what will happen (an installer runs and
 * the app restarts once), and the honest choices: install now, later (skip
 * this version), cancel a download, retry after a failure, or open the
 * GitHub release page in the browser (the fallback that verifies nothing).
 *
 * States: available → downloading(%) → installing, or failed, or handedOff
 * (Android); X / scrim / Esc always mean "later" except while the installer
 * owns the process, where dismissal is blocked and says so.
 */
export const UpdateDialog = forwardRef<UpdateDialogHandle>(function UpdateDialog(_props, ref) {
  const source = useUpdateSource()
  const [state, setState] = useState<State>({ kind: 'hidden' })
  const [expanded, setExpanded] = useState(false)
  // The cancel button confirms in place (Settings' DangerConfirm pattern):
  // arming spells out that the partial download is thrown away.
  const [cancelArmed, setCancelArmed] = useState(false)
  useEffect(() => {
    if (!cancelArmed) return
    const timer = window.setTimeout(() => setCancelArmed(false), 4_000)
    return () => window.clearTimeout(timer)
  }, [cancelArmed])

  const openWith = useCallback((info: UpdateInfo): void => {
    setExpanded(false)
    setCancelArmed(false)
    setState({ kind: 'available', info })
  }, [])

  // B1: a check that could not complete says so — a toast and a console line,
  // never a dialog and never the "you are up to date" note in Settings.
  const reportFailure = useCallback((err: unknown): 'failed' => {
    console.error('[update] check failed:', err instanceof Error ? err.message : String(err))
    toast.danger(t('up.checkFailed'))
    return 'failed'
  }, [])

  // The launch sequence: first the answer about the LAST attempt (a marker
  // the installer left behind outranks a fresh offer — that is the news the
  // user needs), then a check for a new one. A failed check gets its one
  // toast and is otherwise left alone.
  useEffect(() => {
    if (!source) return
    let alive = true
    const leftover = source.incomplete
      ? source.incomplete().catch(() => null)
      : Promise.resolve(null)
    void leftover.then((attempt) => {
      if (!alive) return
      if (attempt) {
        setState({ kind: 'incomplete', attempt })
        return
      }
      source
        .check()
        .then((info) => alive && info && !isSkipped(info.version) && openWith(info))
        .catch((err: unknown) => {
          if (alive) reportFailure(err)
        })
    })
    return () => {
      alive = false
    }
  }, [source, openWith, reportFailure])

  useImperativeHandle(
    ref,
    () => ({
      async check(): Promise<UpdateCheckOutcome> {
        if (!source) return 'failed'
        let info: UpdateInfo | null
        try {
          info = await source.check()
        } catch (err) {
          return reportFailure(err)
        }
        if (!info) return 'latest'
        // A deliberate look past "later": the Settings row opens even a
        // skipped version (pressing later again re-skips it).
        openWith(info)
        return 'update'
      }
    }),
    [source, openWith, reportFailure]
  )

  // Stall watch: long silences during download/install (an OS prompt for a
  // password, a slow volume) must not look like a hang — one quiet line says
  // the run is still alive. The window never raises itself over that prompt.
  const lastBeat = useRef(Date.now())
  const [stalled, setStalled] = useState(false)
  useEffect(() => {
    if (state.kind !== 'downloading' && state.kind !== 'installing') {
      setStalled(false)
      return
    }
    const timer = window.setInterval(() => {
      if (Date.now() - lastBeat.current > STALL_MS) setStalled(true)
    }, 1_000)
    return () => window.clearInterval(timer)
  }, [state.kind])

  const notes = useMemo(
    () =>
      parseReleaseNotes(
        state.kind === 'hidden' || state.kind === 'incomplete' ? '' : state.info.notes
      ),
    [state]
  )

  if (!source || state.kind === 'hidden') return null

  // The one honest report of an update that started but never landed.
  if (state.kind === 'incomplete') {
    const dismiss = (): void => {
      skipVersion(state.attempt.version)
      setState({ kind: 'hidden' })
    }
    return (
      <Modal.Backdrop
        isOpen
        onOpenChange={(open) => {
          if (!open) dismiss()
        }}
        variant="blur"
      >
        <Modal.Container size="sm" placement="center" scroll="inside">
          <ModalDialog aria-label={t('up.incompleteTitle')}>
            <Modal.CloseTrigger aria-label={t('up.later')} />
            <Modal.Header>
              <Modal.Heading>{t('up.incompleteTitle')}</Modal.Heading>
            </Modal.Header>
            <Modal.Body className="flex flex-col gap-1.5">
              <div className="flex flex-col gap-0.5" role="alert">
                <p className="flex items-start gap-1 text-sm text-danger">
                  <Icon name="alert" size={14} />
                  <span>{t('up.incompleteNote')}</span>
                </p>
                <p className="ps-5 text-xs break-all text-muted">
                  v{state.attempt.version} · {state.attempt.asset}
                </p>
              </div>
            </Modal.Body>
            <Modal.Footer className="flex items-center justify-between gap-2">
              <Button variant="ghost" onPress={dismiss}>
                {t('up.later')}
              </Button>
              {/* The re-download is manual by design: the automatic route just
                  proved it can fail quietly, so the browser route is honest. */}
              <Button
                onPress={() => {
                  source.openReleases()
                  setState({ kind: 'hidden' })
                }}
              >
                {t('up.redownload')}
              </Button>
            </Modal.Footer>
          </ModalDialog>
        </Modal.Container>
      </Modal.Backdrop>
    )
  }

  const { info } = state
  const installing = state.kind === 'installing'
  const releasePage = (): void => source.openReleases()

  const install = (): void => {
    setCancelArmed(false)
    setStalled(false)
    lastBeat.current = Date.now()
    // Mobile too since 0.8.0: the native source downloads first, so the
    // progress bar and cancel mean something on Android as well — the
    // browser fallback source reports handedOff without downloading.
    setState({ kind: 'downloading', info, pct: 0 })
    source.install(
      (p) => {
        lastBeat.current = Date.now()
        setState(
          p.phase === 'install'
            ? { kind: 'installing', info }
            : p.phase === 'handedOff'
              ? { kind: 'handedOff', info }
              : p.phase === 'cancelled'
                ? { kind: 'available', info }
                : {
                    kind: 'downloading',
                    info,
                    pct: p.total ? Math.round((p.received / p.total) * 100) : 0
                  }
        )
      },
      (message) => setState({ kind: 'failed', info, message })
    )
  }

  /** X / scrim / Esc / later: stop offering this version, cancel any download. */
  const later = (): void => {
    skipVersion(info.version)
    if (state.kind === 'downloading') source.cancel?.()
    setState({ kind: 'hidden' })
  }

  const cancelNow = (): void => {
    setCancelArmed(false)
    source.cancel?.() // the partial file goes with it; a retry starts from zero
  }

  return (
    <Modal.Backdrop
      isOpen
      onOpenChange={(open) => {
        if (!open && !installing) later()
      }}
      isDismissable={!installing}
      isKeyboardDismissDisabled={installing}
      variant="blur"
    >
      <Modal.Container size="sm" placement="center" scroll="inside">
        <ModalDialog aria-label={t('up.dialogTitle', { v: info.version })}>
          {/* X = later too; during install there is nothing left to hand off. */}
          {!installing ? <Modal.CloseTrigger aria-label={t('up.later')} /> : null}
          <Modal.Header>
            <Modal.Heading>{t('up.dialogTitle', { v: info.version })}</Modal.Heading>
            <p className="text-sm text-muted">{t('up.fromTo', { c: info.current, n: info.version })}</p>
          </Modal.Header>
          <Modal.Body className="flex flex-col gap-3">
            {/* The facts block: what this update is and where it comes from. */}
            <dl className="update-facts grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm">
              <dt className="text-xs text-muted">{t('up.asset')}</dt>
              <dd className="min-w-0 text-xs font-mono break-all">{info.assetName}</dd>
              <dt className="text-xs text-muted">{t('up.size')}</dt>
              <dd className="text-xs">{mb(info.size)}</dd>
              <dt className="text-xs text-muted">{t('up.host')}</dt>
              <dd className="text-xs min-w-0">
                {releaseSource()} <span className="text-muted">· {t('up.hostNote')}</span>
              </dd>
            </dl>
            <p className="flex items-start gap-1.5 text-xs text-muted">
              <Icon name="alert" size={12} />
              <span>
                {source.note?.() ??
                  (source.mode === 'mobile' ? t('up.mobileNote') : t('up.restartWarning'))}
              </span>
            </p>

            {state.kind === 'failed' ? (
              <div className="flex flex-col gap-0.5" role="alert">
                <p className="flex items-start gap-1 text-sm text-danger">
                  <Icon name="alert" size={14} />
                  <span>{t('up.failedTitle')}</span>
                </p>
                {/* The updater's own words (host-only, no URLs) as the detail line. */}
                <p className="ps-5 text-xs break-words text-muted">{state.message}</p>
              </div>
            ) : null}

            {state.kind === 'downloading' ? (
              <div className="flex flex-col gap-2">
                <span className="text-sm">{t('up.downloading', { v: info.version, p: state.pct })}</span>
                <ProgressBar
                  aria-label={t('up.downloadAria')}
                  value={state.pct}
                  size="sm"
                  className="update-progress"
                >
                  <ProgressBar.Track>
                    <ProgressBar.Fill />
                  </ProgressBar.Track>
                </ProgressBar>
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    size="sm"
                    variant={cancelArmed ? 'danger' : 'secondary'}
                    onPress={() => (cancelArmed ? cancelNow() : setCancelArmed(true))}
                  >
                    {cancelArmed ? t('common.confirm') : t('up.cancel')}
                  </Button>
                  <span className="text-xs text-muted">
                    {cancelArmed ? t('up.cancelConfirm') : null}
                  </span>
                </div>
              </div>
            ) : null}

            {installing ? (
              <p className="flex items-center gap-2 text-sm" role="status">
                <Spinner size="sm" color="current" /> {t('up.installing')}
              </p>
            ) : null}

            {/* Long silence is usually an OS permission prompt, not a hang:
                say so, and leave the prompt alone. */}
            {(state.kind === 'downloading' || installing) && stalled ? (
              <p className="text-xs text-muted" role="status">
                {t('up.stalled')}
              </p>
            ) : null}

            {state.kind === 'handedOff' ? (
              <p className="text-sm" role="status">
                {source.handoffNote?.(info.version) ?? t('up.apk', { v: info.version })}
              </p>
            ) : null}

            {/* The notes: the curated summary, or the whole body in a scroll
                region whose scrollbars stay inside the body — the footer (and
                its buttons) never scrolls away. */}
            {expanded ? (
              <div
                className="update-notes-scroll flex flex-col gap-1.5"
                tabIndex={0}
                role="region"
                aria-label={t('up.notesFull')}
              >
                <NoteBlocks notes={notes} onOpenReleases={releasePage} />
              </div>
            ) : notes.summary.length > 0 ? (
              <ul className="flex list-disc flex-col gap-1 ps-5 text-sm">
                {notes.summary.map((line, i) => (
                  <li key={i}>
                    <NoteLineView line={line} onOpenReleases={releasePage} />
                  </li>
                ))}
              </ul>
            ) : null}
          </Modal.Body>
          <Modal.Footer className="update-footer flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              {notes.summary.length > 0 ? (
                <Button size="sm" variant="ghost" onPress={() => setExpanded((v) => !v)}>
                  {expanded ? t('up.viewLess') : t('up.viewAll')}
                </Button>
              ) : null}
              {/* No curated summary (or offline, or no body at all): the notes
                  area is just this button. A failure always offers it too —
                  the fallback that verifies nothing, labelled as such. */}
              {state.kind === 'failed' || notes.summary.length === 0 ? (
                <Button size="sm" variant="ghost" onPress={releasePage}>
                  {t('up.openReleases')}
                </Button>
              ) : null}
            </div>
            <div className="flex items-center gap-2">
              {state.kind === 'handedOff' ? (
                <Button
                  onPress={() => {
                    skipVersion(info.version)
                    setState({ kind: 'hidden' })
                  }}
                >
                  {t('common.close')}
                </Button>
              ) : null}
              {state.kind === 'handedOff' ? null : (
                // Text-style on purpose: "later" must not compete with the
                // action; once the installer owns the process it goes inert —
                // visible but disabled, since the run cannot be taken back.
                <Button variant="ghost" isDisabled={installing} onPress={later}>
                  {t('up.later')}
                </Button>
              )}
              {state.kind === 'available' || state.kind === 'failed' ? (
                <Button onPress={install}>
                  {state.kind === 'failed' ? t('up.retryInstall') : t('up.installNow')}
                </Button>
              ) : null}
            </div>
          </Modal.Footer>
        </ModalDialog>
      </Modal.Container>
    </Modal.Backdrop>
  )
})
