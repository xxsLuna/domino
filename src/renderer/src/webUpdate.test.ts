import { describe, expect, it } from 'vitest'
import {
  createWebUpdateMonitor,
  subscribeWebUpdateNotice,
  watchWebUpdate,
  webUpdateNoticeVisible,
  type SwRegistrationLike,
  type WebUpdateEnv,
  type WebUpdateMode
} from './webUpdate'

/**
 * The waiting-worker state machine, verified against faked SW objects (the
 * node test environment has no service workers). The transitions that matter
 * to the user: no waiting worker → no notice; a waiting worker behind a
 * running app → notice; SKIP_WAITING then controllerchange → one reload;
 * dismiss → quiet for this session; and the desktop/phone ('auto') mode that
 * must show nothing and simply keep the old auto-activation behavior.
 */

class FakeWorker {
  state = 'installed'
  messages: unknown[] = []
  private listeners: Array<() => void> = []

  /** Owner registration: fireState mirrors what the platform does to it. */
  constructor(private owner?: FakeRegistration) {}

  postMessage(message: unknown): void {
    this.messages.push(message)
  }
  addEventListener(_type: string, cb: () => void): void {
    this.listeners.push(cb)
  }
  /** Move to a state and notify statechange listeners, like the platform does. */
  fireState(next: string): void {
    this.state = next
    if (this.owner) {
      if (next === 'installed') {
        // An installed worker behind an active one BECOMES registration.waiting.
        this.owner.installing = null
        this.owner.waiting = this
      } else if (this.owner.waiting === this) {
        // activated/activating/redundant: it is no longer the waiting worker.
        this.owner.waiting = null
      }
    }
    for (const cb of [...this.listeners]) cb()
  }
}

class FakeRegistration implements SwRegistrationLike {
  waiting: FakeWorker | null = null
  installing: FakeWorker | null = null
  updateCalls = 0
  updateResult: Promise<unknown> = Promise.resolve(undefined)
  private events: Record<string, Array<() => void>> = {}

  addEventListener(type: string, cb: () => void): void {
    ;(this.events[type] ??= []).push(cb)
  }
  emit(type: string): void {
    for (const cb of this.events[type] ?? []) cb()
  }
  update(): Promise<unknown> {
    this.updateCalls++
    return this.updateResult
  }
}

class FakeContainer {
  constructor(public controller: FakeWorker | null = null) {}
  private listeners: Array<() => void> = []

  addEventListener(_type: string, cb: () => void): void {
    this.listeners.push(cb)
  }
  fireControllerChange(): void {
    for (const cb of [...this.listeners]) cb()
  }
}

interface Harness {
  env: WebUpdateEnv
  reloads: number
  /** Fire every captured visibilitychange hook (tab shown again). */
  showTab(): void
}

function makeEnv(opts: {
  container: FakeContainer | null
  registration: FakeRegistration | null
  mode?: WebUpdateMode
}): Harness {
  let reloads = 0
  const visibleHooks: Array<() => void> = []
  const env: WebUpdateEnv = {
    container: () => opts.container,
    register: async () => opts.registration,
    reload: () => {
      reloads++
    },
    onVisible: (cb) => {
      visibleHooks.push(cb)
      return () => undefined
    },
    mode: opts.mode ?? 'notice'
  }
  return {
    env,
    get reloads() {
      return reloads
    },
    showTab: () => {
      for (const cb of [...visibleHooks]) cb()
    }
  }
}

const SKIP = { type: 'SKIP_WAITING' }

describe('web update notice', () => {
  it('no waiting worker: the notice never appears', async () => {
    const reg = new FakeRegistration()
    const harness = makeEnv({ container: new FakeContainer(new FakeWorker()), registration: reg })
    const monitor = createWebUpdateMonitor(harness.env)
    await monitor.start()
    expect(monitor.isVisible()).toBe(false)

    // A deploy arrives but is still installing: nothing to announce yet.
    reg.installing = new FakeWorker(reg)
    reg.installing.fireState('installing')
    reg.emit('updatefound')
    expect(monitor.isVisible()).toBe(false)
  })

  it('a worker already waiting at start: the notice shows', async () => {
    const reg = new FakeRegistration()
    reg.waiting = new FakeWorker(reg)
    const monitor = createWebUpdateMonitor(
      makeEnv({ container: new FakeContainer(new FakeWorker()), registration: reg }).env
    )
    await monitor.start()
    expect(monitor.isVisible()).toBe(true)
  })

  it('a worker installed while running: the notice shows', async () => {
    const reg = new FakeRegistration()
    const harness = makeEnv({ container: new FakeContainer(new FakeWorker()), registration: reg })
    const monitor = createWebUpdateMonitor(harness.env)
    await monitor.start()
    expect(monitor.isVisible()).toBe(false)

    // The deploy finishes installing → it waits behind the running app.
    reg.installing = new FakeWorker(reg)
    reg.installing.state = 'installing'
    reg.emit('updatefound')
    expect(monitor.isVisible()).toBe(false)
    reg.installing.fireState('installed')
    expect(monitor.isVisible()).toBe(true)
  })

  it('first visit (page uncontrolled): an installed worker earns no notice', async () => {
    const reg = new FakeRegistration()
    const monitor = createWebUpdateMonitor(
      makeEnv({ container: new FakeContainer(null), registration: reg }).env
    )
    await monitor.start()
    reg.installing = new FakeWorker(reg)
    reg.installing.state = 'installing'
    reg.emit('updatefound')
    reg.installing.fireState('installed')
    // An uncontrolled page runs the shell the network just served: fresh.
    expect(monitor.isVisible()).toBe(false)
  })

  it('reload: SKIP_WAITING to the waiting worker, then exactly one reload on takeover', async () => {
    const reg = new FakeRegistration()
    const waiting = new FakeWorker(reg)
    reg.waiting = waiting
    const container = new FakeContainer(new FakeWorker())
    const harness = makeEnv({ container, registration: reg })
    const monitor = createWebUpdateMonitor(harness.env)
    await monitor.start()
    expect(monitor.isVisible()).toBe(true)

    monitor.apply()
    expect(waiting.messages).toEqual([SKIP])

    container.fireControllerChange()
    expect(harness.reloads).toBe(1)
    // A second controllerchange (any later takeover) must not reload twice.
    container.fireControllerChange()
    expect(harness.reloads).toBe(1)
  })

  it('dismissed: quiet for this session, and a later worker does not re-prompt', async () => {
    const reg = new FakeRegistration()
    reg.waiting = new FakeWorker(reg)
    const monitor = createWebUpdateMonitor(
      makeEnv({ container: new FakeContainer(new FakeWorker()), registration: reg }).env
    )
    await monitor.start()
    monitor.dismiss()
    expect(monitor.isVisible()).toBe(false)

    reg.waiting = new FakeWorker(reg)
    reg.installing = reg.waiting
    reg.emit('updatefound')
    reg.installing.fireState('installed')
    expect(monitor.isVisible()).toBe(false)
    // And the dismissed notice applies nothing when told to: no skip posted.
    monitor.apply()
    expect(reg.waiting.messages).toEqual([])
  })

  it('auto mode (desktop/phone shells): no notice, the waiting worker is skipped on sight', async () => {
    const reg = new FakeRegistration()
    const waiting = new FakeWorker(reg)
    reg.waiting = waiting
    const monitor = createWebUpdateMonitor(
      makeEnv({
        container: new FakeContainer(new FakeWorker()),
        registration: reg,
        mode: 'auto'
      }).env
    )
    await monitor.start()
    // Exactly the pre-notice behavior (skipWaiting on install): the shells'
    // own updaters (desktop dialog, phone install flow) stay the only UI.
    expect(monitor.isVisible()).toBe(false)
    expect(waiting.messages).toEqual([SKIP])
  })

  it('the tab becoming visible re-checks for an update, and an offline failure is silent', async () => {
    const reg = new FakeRegistration()
    const harness = makeEnv({ container: new FakeContainer(new FakeWorker()), registration: reg })
    const monitor = createWebUpdateMonitor(harness.env)
    await monitor.start()

    harness.showTab()
    expect(reg.updateCalls).toBe(1)

    // Offline: update() rejects — the notice stays as it was (no waiting
    // worker was produced), and nothing throws out of the hook.
    reg.updateResult = Promise.reject(new Error('offline'))
    harness.showTab()
    await Promise.resolve()
    await Promise.resolve()
    expect(reg.updateCalls).toBe(2)
    expect(monitor.isVisible()).toBe(false)
  })

  it('without a registration nothing shows, and apply/dismiss are inert', async () => {
    const harness = makeEnv({ container: new FakeContainer(new FakeWorker()), registration: null })
    const monitor = createWebUpdateMonitor(harness.env)
    await monitor.start()
    expect(monitor.isVisible()).toBe(false)
    monitor.apply()
    monitor.dismiss()
    expect(harness.reloads).toBe(0)
  })

  it('a worker that vanished behind our back (another tab skipped it): the notice retires itself', async () => {
    const reg = new FakeRegistration()
    const waiting = new FakeWorker(reg)
    reg.waiting = waiting
    let notifies = 0
    const monitor = createWebUpdateMonitor(
      makeEnv({ container: new FakeContainer(new FakeWorker()), registration: reg }).env,
      () => notifies++
    )
    await monitor.start()
    expect(monitor.isVisible()).toBe(true)
    expect(notifies).toBe(1)

    // Another tab posts SKIP_WAITING: from here the worker goes redundant
    // and registration.waiting clears. The derived notice must follow suit
    // — no banner left whose reload button is a permanent no-op.
    waiting.fireState('redundant')
    expect(reg.waiting).toBeNull()
    expect(monitor.isVisible()).toBe(false)
    expect(notifies).toBe(2)
    monitor.apply()
    expect(waiting.messages).toEqual([])
  })
})

/*
 * The subscription order the page actually has: the component mounts (and
 * subscribes through the module) while the page still loads, and the monitor
 * is only built on the `load` event. The pre-monitor listener must still
 * hear the first notify — otherwise banner display rides on unrelated
 * re-renders instead of the state change itself.
 */
describe('notice subscription before the monitor exists', () => {
  it('a listener subscribed before watchWebUpdate hears the first notify exactly once', async () => {
    const seen: boolean[] = []
    const off = subscribeWebUpdateNotice(() => seen.push(webUpdateNoticeVisible()))

    // A stable snapshot while no monitor exists yet (this is what keeps
    // useSyncExternalStore quiet, not a missing subscription).
    expect(webUpdateNoticeVisible()).toBe(false)

    const reg = new FakeRegistration()
    reg.waiting = new FakeWorker(reg)
    const monitor = watchWebUpdate(
      makeEnv({ container: new FakeContainer(new FakeWorker()), registration: reg }).env
    )
    await monitor.start()

    expect(webUpdateNoticeVisible()).toBe(true)
    // The state change itself woke the subscriber — exactly one notify.
    expect(seen).toEqual([true])
    off()
  })
})
