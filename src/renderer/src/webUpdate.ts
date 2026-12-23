/**
 * Web/PWA update notice: a deployed service-worker update becomes a
 * dismissable "new version" banner, not a silent stale shell.
 *
 * The service worker (`public/sw.js`) no longer calls `skipWaiting()` on
 * install, so a freshly installed worker goes into WAITING behind the running
 * app instead of swapping the cache under it. This module notices the waiting
 * worker — at start, on `updatefound`, and on re-checks when the tab becomes
 * visible (`registration.update()`) — and drives the banner state. Pressing
 * reload posts `SKIP_WAITING` to the waiting worker and reloads once the new
 * worker takes control (`controllerchange`).
 *
 * Deliberately offline-safe: the notice is a fact about the waiting worker,
 * never a download attempt. Nothing here fetches beyond `update()`, and a
 * rejected check (offline, an unreachable host) is swallowed — the SW install
 * that produced the waiting worker already cached what it could.
 *
 * Surfaces with their own updater (Electron's dialog, the phone shell's
 * install flow) pass `mode: 'auto'`: no banner is shown and a waiting worker
 * is skipped immediately, which is exactly the old `skipWaiting`-in-install
 * behavior the shells had before this notice existed.
 *
 * The SW API is used through the minimal shapes below so the state machine is
 * unit-testable with mocks (vitest runs in a plain node environment).
 */

/** The part of ServiceWorker this module touches. */
export interface SwWorkerLike {
  postMessage(message: unknown): void
  state?: string
  addEventListener(type: string, cb: () => void): void
}

/** The part of ServiceWorkerRegistration this module touches. */
export interface SwRegistrationLike {
  readonly waiting: SwWorkerLike | null
  readonly installing: SwWorkerLike | null
  update(): Promise<unknown>
  addEventListener(type: string, cb: () => void): void
}

/** The part of ServiceWorkerContainer this module touches. */
export interface SwContainerLike {
  readonly controller: SwWorkerLike | null
  addEventListener(type: string, cb: () => void): void
}

export type WebUpdateMode = 'notice' | 'auto'

export interface WebUpdateEnv {
  /** The container, or null where the platform has no SW support at all. */
  container(): SwContainerLike | null
  /** Register `sw.js` (also triggers the browser's update check); null on failure. */
  register(): Promise<SwRegistrationLike | null>
  /** Reload the page; injected so the state machine can be tested. */
  reload(): void
  /** Run `cb` whenever the page becomes visible again (re-check hook). */
  onVisible(cb: () => void): () => void
  /** 'notice' = web/PWA banner; 'auto' = skip silently (owning-updater shells). */
  mode: WebUpdateMode
}

export interface WebUpdateMonitor {
  /** Register + discover any worker already waiting. Never rejects. */
  start(): Promise<void>
  subscribe(listener: () => void): () => void
  isVisible(): boolean
  /** Accept the update: activate the waiting worker, reload when it takes over. */
  apply(): void
  /** Hide the notice for the rest of this session only. */
  dismiss(): void
}

/**
 * The notice is DERIVED, not latched: visible = a worker currently waits on
 * the registration, this page is controlled by the old one, nobody dismissed
 * it, and this surface shows notices at all. Every event that can change
 * those facts (a watched worker's `statechange` — installed, activating,
 * redundant — and a `controllerchange`) recomputes it, so a worker that
 * another tab already skipped leaves the banner by itself and the reload
 * button can never sit dead on a notice nobody can act on.
 *
 * `onNotify` (optional) lets the page-level singleton route changes into its
 * own subscriber set — the component may subscribe BEFORE the monitor exists
 * (it mounts while the page still loads), so the set lives in the module and
 * the monitor only reports "something changed" here.
 */
export function createWebUpdateMonitor(
  env: WebUpdateEnv,
  onNotify?: () => void
): WebUpdateMonitor {
  const listeners = new Set<() => void>()
  const watched = new Set<SwWorkerLike>()
  let reg: SwRegistrationLike | null = null
  let visible = false
  let dismissed = false
  let reloadArmed = false
  let reloaded = false
  let starting: Promise<void> | null = null

  const emit = (): void => {
    for (const listener of [...listeners]) listener()
    onNotify?.()
  }

  const skipWaiting = (worker: SwWorkerLike): void => {
    try {
      worker.postMessage({ type: 'SKIP_WAITING' })
    } catch {
      /* a worker already gone cannot be skipped; the next load retries */
    }
  }

  const derive = (): void => {
    // The banner claims "you are running an older build", and that is only
    // true while a worker waits behind this page AND the old worker still
    // CONTROLS it: an uncontrolled page got its shell straight from the
    // network and is already fresh (the first-visit case).
    const next =
      env.mode === 'notice' &&
      !dismissed &&
      reg?.waiting != null &&
      env.container()?.controller != null
    if (next !== visible) {
      visible = next
      emit()
    }
  }

  const watch = (worker: SwWorkerLike | null): void => {
    if (!worker || watched.has(worker)) return
    watched.add(worker)
    const onChange = (): void => {
      // 'installed' covers the waiting phase: a worker installed behind an
      // active one never activates on its own. Auto mode keeps the shells'
      // old skipWaiting-on-install behavior by skipping it on sight.
      if (worker.state === 'installed' && env.mode === 'auto') skipWaiting(worker)
      // installed → the notice may appear; activating/redundant → it must
      // disappear, whoever caused the takeover (this tab or another one).
      derive()
    }
    worker.addEventListener('statechange', onChange)
    onChange()
  }

  const doStart = async (): Promise<void> => {
    const container = env.container()
    if (!container) return
    try {
      reg = await env.register()
    } catch {
      reg = null
    }
    if (!reg) return
    // A worker may already be installed/waiting from an earlier check, and
    // one may be mid-install from a previous page load.
    watch(reg.installing)
    watch(reg.waiting)
    reg.addEventListener('updatefound', () => watch(reg?.installing ?? null))
    // A takeover seen from this tab (our skip landing, or another tab's)
    // changes the facts the notice derives from.
    container.addEventListener('controllerchange', derive)
    // Re-check when the user comes back to the tab: a long-lived session
    // learns about a deploy at the next focus, not at the next restart.
    env.onVisible(() => {
      void reg?.update().catch(() => undefined)
    })
  }

  return {
    start() {
      starting ??= doStart()
      return starting
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    isVisible() {
      return visible
    },
    apply() {
      const container = env.container()
      const waiting = reg?.waiting ?? null
      if (!visible || !waiting || !container) return
      if (!reloadArmed) {
        // Armed once: the reload must fire on exactly one controllerchange,
        // including the first claim after a reload of a not-yet-controlled page.
        reloadArmed = true
        container.addEventListener('controllerchange', () => {
          if (reloaded) return
          reloaded = true
          env.reload()
        })
      }
      skipWaiting(waiting)
    },
    dismiss() {
      dismissed = true
      derive()
    }
  }
}

/* --------------------------- page-level singleton --------------------------- */

let monitor: WebUpdateMonitor | null = null

/**
 * The subscriber set lives in the module, not in the monitor: the notice
 * component mounts (and subscribes through `useSyncExternalStore`) while the
 * page is still loading, and the monitor is only built on the `load` event.
 * A listener registered before the monitor must still hear the first
 * notify, so the set outlives the monitor's absence and the monitor forwards
 * its changes into it through `onNotify`.
 */
const listeners = new Set<() => void>()

/**
 * Wire the notice to the real container (main.tsx, production web builds
 * only). The registration is passed in rather than done here so the shell
 * keeps ownership of where `sw.js` lives. Idempotent per env (the monitor's
 * start runs once); returns the monitor so callers/tests can await it.
 */
export function watchWebUpdate(env: WebUpdateEnv): WebUpdateMonitor {
  monitor = createWebUpdateMonitor(env, () => {
    for (const listener of [...listeners]) listener()
  })
  void monitor.start().catch(() => undefined)
  return monitor
}

export function subscribeWebUpdateNotice(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** Stable snapshot without a monitor (dev, no SW support, failed wiring). */
export function webUpdateNoticeVisible(): boolean {
  return monitor?.isVisible() ?? false
}

export function applyWebUpdateNotice(): void {
  monitor?.apply()
}

export function dismissWebUpdateNotice(): void {
  monitor?.dismiss()
}
