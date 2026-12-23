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

export function createWebUpdateMonitor(env: WebUpdateEnv): WebUpdateMonitor {
  const listeners = new Set<() => void>()
  const watched = new Set<SwWorkerLike>()
  let reg: SwRegistrationLike | null = null
  let visible = false
  let dismissed = false
  let reloadArmed = false
  let reloaded = false

  const notify = (): void => {
    for (const listener of [...listeners]) listener()
  }

  const skipWaiting = (worker: SwWorkerLike): void => {
    try {
      worker.postMessage({ type: 'SKIP_WAITING' })
    } catch {
      /* a worker already gone cannot be skipped; the next load retries */
    }
  }

  /** React to a worker that has finished installing (= is waiting). */
  const onInstalled = (worker: SwWorkerLike): void => {
    if (env.mode === 'auto') {
      skipWaiting(worker)
      return
    }
    // The banner claims "you are running an older build", and that is only
    // true of a page the old worker is CONTROLLING: an uncontrolled page got
    // its shell straight from the network and is already fresh (this is also
    // the first-visit case, where no notice would mean anything).
    if (env.container()?.controller && !dismissed) {
      visible = true
      notify()
    }
  }

  const watch = (worker: SwWorkerLike | null): void => {
    if (!worker || watched.has(worker)) return
    watched.add(worker)
    const onChange = (): void => {
      // 'installed' covers the waiting phase too: a worker in `installed`
      // state with an existing active worker never activates on its own.
      if (worker.state === 'installed') onInstalled(worker)
    }
    worker.addEventListener('statechange', onChange)
    onChange()
  }

  return {
    async start(): Promise<void> {
      if (!env.container()) return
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
      // Re-check when the user comes back to the tab: a long-lived session
      // learns about a deploy at the next focus, not at the next restart.
      env.onVisible(() => {
        void reg?.update().catch(() => undefined)
      })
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
      visible = false
      dismissed = true
      notify()
    }
  }
}

/* --------------------------- page-level singleton --------------------------- */

let monitor: WebUpdateMonitor | null = null

/**
 * Wire the notice to the real container (main.tsx, production web builds
 * only). The registration is passed in rather than done here so the shell
 * keeps ownership of where `sw.js` lives.
 */
export function watchWebUpdate(env: WebUpdateEnv): void {
  monitor = createWebUpdateMonitor(env)
  void monitor.start().catch(() => undefined)
}

export function subscribeWebUpdateNotice(listener: () => void): () => void {
  if (!monitor) return () => undefined
  return monitor.subscribe(listener)
}

export function webUpdateNoticeVisible(): boolean {
  return monitor?.isVisible() ?? false
}

export function applyWebUpdateNotice(): void {
  monitor?.apply()
}

export function dismissWebUpdateNotice(): void {
  monitor?.dismiss()
}
