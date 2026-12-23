import { expect, test, type Page } from '@playwright/test'
import { seedMockLlm } from './helpers'

/**
 * The web/PWA waiting-worker notice against the PRODUCTION web build.
 *
 * Layer 1 (real stack, no stubs): the first visit of a fresh browser context
 * really registers `sw.js` and must show no notice — the freshly served page
 * runs the fresh shell, there is nothing to announce.
 *
 * Layer 2 (stubbed container, real app code): the notice's UI and wiring are
 * driven through the real `webUpdate` monitor with a fake SW object — the
 * same transition unit tests cover, rendered for real. A "waiting worker" is
 * forced at register() time, so the banner, its dismiss button, and the
 * SKIP_WAITING → reload path are all exercised end to end.
 *
 * Why not a fully real "deploy simulation"? The transition a deploy causes
 * (the browser re-fetches sw.js, bytes differ, the new worker waits) cannot
 * be observed from Playwright: service-worker SCRIPT update fetches are not
 * routed by page/context routing, and Chromium additionally throttles the
 * navigation- and update()-initiated checks — an experiment saw the sw.js
 * route hit exactly once (the initial registration) and never again after a
 * reload, a 31s wait, or an explicit registration.update(). The state
 * machine therefore lives in the unit tests (webUpdate.test.ts, mocked SW
 * objects), and the manual procedure stands as the deploy-time proof:
 * build v1 → load → rebuild with a sw.js byte change → the running page's
 * next visible-tab re-check raises this banner.
 */

const banner = (page: Page) => page.getByRole('status').filter({ hasText: '새 버전이 있습니다' })

async function activeWorkerInstalled(page: Page): Promise<void> {
  await page.waitForFunction(() =>
    navigator.serviceWorker
      .getRegistration()
      .then((r) => Boolean(r?.active || r?.installing || r?.waiting))
  )
}

/**
 * Replace navigator.serviceWorker with a tiny fake BEFORE app code runs:
 * the app registers against it, sees a worker already WAITING behind a
 * controlling worker, and must raise the notice. The fake records the
 * SKIP_WAITING post in sessionStorage so it survives the reload it causes.
 */
async function stubWaitingWorker(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const listeners: Record<string, Array<() => void>> = {}
    const registration: Record<string, unknown> = {
      installing: null,
      waiting: {
        state: 'installed',
        postMessage: (msg: unknown) => {
          if ((msg as { type?: string }).type === 'SKIP_WAITING') {
            sessionStorage.setItem('e2e:skip-waiting', JSON.stringify(msg))
            // What the platform does next: the waiting worker takes over,
            // and every controllerchange listener fires.
            setTimeout(() => {
              for (const cb of listeners['controllerchange'] ?? []) cb()
            }, 0)
          }
        },
        addEventListener: (_t: string, _cb: () => void) => undefined
      },
      update: async () => registration,
      addEventListener: (_t: string, _cb: () => void) => undefined
    }
    Object.defineProperty(window.navigator, 'serviceWorker', {
      configurable: true,
      get: () => ({
        // An old worker CONTROLS this page: the running app is the stale one.
        controller: { state: 'activated', postMessage: () => undefined, addEventListener: () => undefined },
        addEventListener: (t: string, cb: () => void) => {
          ;(listeners[t] ??= []).push(cb)
        },
        register: async () => registration,
        getRegistration: async () => registration
      })
    })
  })
}

test.describe('web update notice', () => {
  test('a first visit installs quietly: no notice (real service worker)', async ({ page }) => {
    await seedMockLlm(page)
    await page.goto('/')
    await activeWorkerInstalled(page) // the shell really registered on the real stack
    await expect(banner(page)).toHaveCount(0)
  })

  test('a waiting worker behind the running app raises the notice', async ({ page }) => {
    await seedMockLlm(page)
    await stubWaitingWorker(page)
    await page.goto('/')
    await expect(banner(page)).toBeVisible()
    await page.screenshot({ path: 'docs/evidence/083-web-update-notice/banner.png' })

    // Dismissable, and the session's answer stands even as the app re-renders.
    await banner(page).getByRole('button', { name: '닫기' }).click()
    await expect(banner(page)).toHaveCount(0)
    await page.reload()
    await expect(banner(page)).toBeVisible() // a new session asks again
  })

  test('reload: posts SKIP_WAITING and reloads the page when the worker takes over', async ({
    page
  }) => {
    await seedMockLlm(page)
    await stubWaitingWorker(page)
    await page.goto('/')
    await expect(banner(page)).toBeVisible()

    await page.evaluate(() => {
      ;(window as unknown as { __beforeSkip: boolean }).__beforeSkip = true
    })
    await banner(page).getByRole('button', { name: '새로고침' }).click()

    // The fake records the post in sessionStorage (survives the reload it
    // causes) and fires controllerchange, exactly as the platform would.
    await page.waitForFunction(
      () => (window as unknown as { __beforeSkip?: boolean }).__beforeSkip === undefined
    )
    expect(await page.evaluate(() => sessionStorage.getItem('e2e:skip-waiting'))).toBe(
      JSON.stringify({ type: 'SKIP_WAITING' })
    )
  })
})
