/**
 * Failure-recovery contract: a pressed button always gets its answer, and
 * background pregen never leaks its problems to the user.
 *
 *   FAIL-1  a press against a failing provider re-runs ONCE by itself, the
 *           exhausted banner explains the Retry control, and Retry lands.
 *   FAIL-2  background build failures are invisible (no banner) and counted.
 *   FAIL-3  a stalled build an press adopted falls back at the BUILD's tight
 *           deadline (~12 s idle), not the user turn's 90 s window.
 *   FAIL-4  superseding an adoption releases the build instead of aborting it
 *           (lane separation): the counters see failures, never cancellations.
 *   FAIL-5  the turn a CONFIRMED REBUILD starts is user-started too: it gets
 *           the same one automatic retry (the Galaxy S23 stall case) before
 *           the exhausted banner.
 *   FAIL-6  the retry's backoff keeps the phone status pill mounted with the
 *           counted line, whole at 360px (issue #33).
 */
import { expect, test, type APIRequestContext, type Page } from '@playwright/test'
import { login, mockPost, openExample, seedMockLlm, stats, waitForQuietStats } from './helpers'

interface MetricsSnapshot {
  pregenStarted: number
  pregenSucceeded: number
  pregenFailed: number
  pregenCancelled: number
  userTurns: number
  userTurnsCancelled: number
  pressRetries: number
  pressAnsweredCache: number
  pressAdoptions: number
  pressAnsweredAdoption: number
  pressAnsweredLive: number
}

declare global {
  interface Window {
    __dominoMetrics?: (() => MetricsSnapshot) & { reset: () => void }
  }
}

const metrics = (page: Page): Promise<MetricsSnapshot> =>
  page.evaluate(() => window.__dominoMetrics!())
const resetMetrics = (page: Page): Promise<void> =>
  page.evaluate(() => window.__dominoMetrics?.reset())
const alert = (page: Page) => page.locator('[role="alert"]')

/** The real screen, not the pending-nav skeleton: a heading in a grid that is
 *  not the skeleton placeholder (the skeleton renders the destination too). */
const settledOn = (page: Page, title: string) =>
  expect
    .poll(
      async () =>
        page.evaluate((t) => {
          const grids = [...document.querySelectorAll('.runtime-body .card-grid')]
          const real = grids.find((g) => !g.hasAttribute('data-skeleton'))
          return real?.querySelector('h1')?.textContent?.trim() === t
        }, title),
      { timeout: 30_000 }
    )
    .toBe(true)

/**
 * Arm the fault BEFORE boot (pregen may already schedule builds on the boot
 * screen, and post-login builds always run — arming before openExample plus a
 * budget past every possible target makes the injection timing-proof), then
 * land on the dashboard.
 */
async function loginWithPregenFault(
  page: Page,
  request: APIRequestContext,
  inject: 'fail' | 'hang'
): Promise<void> {
  await seedMockLlm(page)
  await mockPost(request, 'mock-reset')
  await mockPost(
    request,
    inject === 'fail' ? 'mock-fail' : 'mock-hang',
    inject === 'fail'
      ? { status: 400, calls: 40, scope: 'pregen' }
      : { calls: 40, scope: 'pregen' }
  )
  await openExample(page)
  await login(page)
}

test.describe('failure recovery', () => {
  // Injections are process-global on the mock: never leave one armed for the
  // next spec (a leaked fault costs another spec an extra live turn).
  test.afterEach(async ({ request }) => {
    await mockPost(request, 'mock-reset')
  })

  test('a failed press retries once on its own; the exhausted banner offers a working Retry', async ({
    page,
    request
  }) => {
    await seedMockLlm(page)
    await openExample(page)
    await login(page)
    await page.getByRole('button', { name: /^Leads/ }).click()
    await settledOn(page, 'Leads')
    await waitForQuietStats(request)
    await resetMetrics(page)

    // 'live': only user-facing turns may fail — background build noise can
    // never inflate the call count.
    await mockPost(request, 'mock-fail', { status: 400, calls: 20, scope: 'live' })
    const before = (await stats(request)).llm
    await page.getByPlaceholder('Search by name or company…').fill('acme-recovery')
    await page.keyboard.press('Enter')

    // Banner after exactly the budget: engine attempt + one automatic retry.
    await expect(alert(page)).toContainText('화면을 만들지 못했습니다', { timeout: 25_000 })
    await expect(alert(page)).toContainText('자동 재시도도 실패했습니다')
    expect((await stats(request)).llm - before).toBe(2)
    const snapshot = await metrics(page)
    expect(snapshot.pressRetries).toBe(1)

    // The provider recovers; Retry re-runs the very same press and lands.
    await mockPost(request, 'mock-reset')
    await alert(page).getByRole('button', { name: '다시 시도' }).click()
    await expect(alert(page)).toHaveCount(0, { timeout: 20_000 })
    await expect(page.locator('.render-gauge')).toHaveCount(0, { timeout: 20_000 })
    expect((await metrics(page)).pressAnsweredLive).toBeGreaterThanOrEqual(1)
  })

  test('a one-request provider blip self-heals with no banner at all', async ({ page, request }) => {
    await seedMockLlm(page)
    await openExample(page)
    await login(page)
    await page.getByRole('button', { name: /^Leads/ }).click()
    await settledOn(page, 'Leads')
    await waitForQuietStats(request)
    await resetMetrics(page)

    // Exactly one live request fails — the automatic retry answers the press
    // and the first attempt's failure never becomes a banner. Wait on the
    // counters themselves: the retry runs a second after the injected 400.
    await mockPost(request, 'mock-fail', { status: 400, calls: 1, scope: 'live' })
    await page.getByPlaceholder('Search by name or company…').fill('acme-blip')
    await page.keyboard.press('Enter')
    await expect
      .poll(async () => (await metrics(page)).pressRetries, { timeout: 20_000 })
      .toBe(1)
    await expect
      .poll(async () => (await metrics(page)).pressAnsweredLive, { timeout: 20_000 })
      .toBe(1)
    await expect(alert(page)).toHaveCount(0)
  })

  test('the turn a confirmed rebuild starts retries once on its own', async ({
    page,
    request
  }) => {
    // FAIL-5, the Galaxy S23 case: the user confirmed a rebuild and the
    // provider stalled mid-stream (60 s payload window, proxy kept the
    // socket warm). That turn is USER-STARTED — it must spend the same one
    // automatic retry as a press, not fall straight to the exhausted banner
    // with only the manual button. A 400 stands in for the stall: the
    // policy reads the FAILED outcome, never the error class.
    await seedMockLlm(page)
    await openExample(page)
    await login(page)
    await settledOn(page, 'Dashboard')
    await waitForQuietStats(request)
    await resetMetrics(page)

    await mockPost(request, 'mock-fail', { status: 400, calls: 20, scope: 'live' })
    const before = (await stats(request)).llm
    await page.getByRole('button', { name: '처음부터 다시 만들기' }).click()
    const dialog = page.getByRole('alertdialog')
    await dialog.getByRole('button', { name: '다시 만들기' }).click()

    // The first attempt's 400 stays invisible (the retry is about to answer);
    // the banner paints after exactly attempt + one automatic retry, with
    // the spent-budget note and the manual control.
    await expect(alert(page)).toContainText('화면을 만들지 못했습니다', { timeout: 25_000 })
    await expect(alert(page)).toContainText('자동 재시도도 실패했습니다')
    expect((await stats(request)).llm - before).toBe(2)
    const snapshot = await metrics(page)
    expect(snapshot.pressRetries).toBe(1)

    // The provider recovers: the banner's Retry re-runs the very same
    // rebuild turn and the app comes back.
    await mockPost(request, 'mock-reset')
    await alert(page).getByRole('button', { name: '다시 시도' }).click()
    await settledOn(page, 'Dashboard')
  })

  test('background build failures never surface to the user', async ({ page, request }) => {
    const failsAt = (await stats(request)).fails
    await loginWithPregenFault(page, request, 'fail')

    // Post-login pregen starts against the failing provider and dies quietly —
    // server-side counters are process-global, so watch the DELTA (and they
    // are race-free where a client-side metrics reset could miss early builds).
    await expect
      .poll(async () => (await stats(request)).fails, { timeout: 15_000 })
      .toBeGreaterThan(failsAt)
    await expect(alert(page)).toHaveCount(0)
    await resetMetrics(page)

    // The press behind a failed build is answered, with no hint of it —
    // wait on the routing counters, not the first paint of a preview.
    await page.getByRole('button', { name: /^Leads/ }).click()
    await expect
      .poll(
        async () => {
          const m = await metrics(page)
          return m.pressAnsweredLive + m.pressAnsweredCache + m.pressAnsweredAdoption
        },
        { timeout: 20_000 }
      )
      .toBeGreaterThanOrEqual(1)
    await expect(alert(page)).toHaveCount(0)
    await settledOn(page, 'Leads')
    const snapshot = await metrics(page)
    expect(snapshot.pressRetries).toBe(0) // whatever answered it, the answer needed no retry
  })

  test('a press adopts a stalled build only until the build deadline', async ({
    page,
    request
  }) => {
    const hangsAt = (await stats(request)).hangs
    await loginWithPregenFault(page, request, 'hang')
    await resetMetrics(page)
    // The mock's counters are process-global: watch the DELTA. The first two
    // background builds (leads, deals) are the ones that stall.
    await expect
      .poll(async () => (await stats(request)).hangs, { timeout: 15_000 })
      .toBeGreaterThan(hangsAt)

    const pressedAt = Date.now()
    await page.getByRole('button', { name: /^Leads/ }).click()
    // Whether the press adopts a stalled build (which then decides at the
    // PREGEN idle window, not the 90 s user-turn stall timeout) or finds no
    // build and goes live, the answer lands far under half a minute and the
    // background failure stays invisible.
    await settledOn(page, 'Leads')
    expect(Date.now() - pressedAt).toBeLessThan(30_000)
    await expect(alert(page)).toHaveCount(0)
    expect((await metrics(page)).pregenFailed).toBeGreaterThanOrEqual(1)
  })

  test('a superseded adoption releases its build instead of aborting it', async ({
    page,
    request
  }) => {
    const hangsAt = (await stats(request)).hangs
    await loginWithPregenFault(page, request, 'hang')
    await resetMetrics(page)
    await expect
      .poll(async () => (await stats(request)).hangs, { timeout: 15_000 })
      .toBeGreaterThan(hangsAt)

    // Adopt the stalled leads build… then move on: the leads press's lane
    // dies, the build itself must not.
    await page.getByRole('button', { name: /^Leads/ }).click()
    await page.waitForTimeout(1_500)
    await page.getByRole('button', { name: /^Deals/ }).click()

    await settledOn(page, 'Deals')
    await expect(alert(page)).toHaveCount(0)
    // Both stalled builds ended by their own stall/deadline (failures) — a
    // user turn ending an adoption never cancels a background build. (The
    // harness output and the pregenBuilds unit test cover adoption routing;
    // this test owns the never-cancel invariant, which holds either way.)
    await expect
      .poll(async () => (await metrics(page)).pregenFailed, { timeout: 30_000 })
      .toBeGreaterThanOrEqual(2)
    expect((await metrics(page)).pregenCancelled).toBe(0)
  })
})

test.describe('the retry stays visible through the backoff (phone width)', () => {
  test.use({ viewport: { width: 360, height: 780 } })

  test.afterEach(async ({ request }) => {
    await mockPost(request, 'mock-reset')
  })

  test('the phone pill survives the wait, counts the retry, and never clips', async ({
    page,
    request
  }) => {
    // FAIL-6 (issue #33): the automatic retry used to UNMOUNT the status for
    // its whole 1s backoff — the press looked dead exactly when it was being
    // answered. The pill must stand through the wait with the counted line,
    // and that line must survive a 360px viewport whole.
    await seedMockLlm(page)
    await openExample(page)
    await login(page)
    await page.getByRole('button', { name: /^Leads/ }).click()
    await settledOn(page, 'Leads')
    await waitForQuietStats(request)
    await resetMetrics(page)

    await mockPost(request, 'mock-fail', { status: 400, calls: 20, scope: 'live' })
    await page.getByPlaceholder('Search by name or company…').fill('acme-gap')
    await page.keyboard.press('Enter')

    // One sample of the backoff window must carry all three guarantees at
    // once: the counted retry line, the pill inside the viewport, and no
    // ellipsis clipping. (Any single rAF that sees them ends the watch.)
    await expect
      .poll(
        async () =>
          page.evaluate(() => {
            const pill = document.querySelector('.turn-status')
            if (!pill) return 'unmounted'
            const b = pill.getBoundingClientRect()
            if (b.left < 0 || b.right > window.innerWidth) return 'outside'
            if (pill.scrollWidth > pill.clientWidth + 1) return 'clipped'
            return (pill.textContent ?? '').includes('다시 시도 중… (1/1)') ? 'ok' : 'wrong-text'
          }),
        { timeout: 20_000 }
      )
      .toBe('ok')

    // The rest of the contract is untouched: after attempt + the one retry
    // the exhausted banner paints, and the counter saw exactly one retry.
    await expect(alert(page)).toContainText('화면을 만들지 못했습니다', { timeout: 25_000 })
    await expect(alert(page)).toContainText('자동 재시도도 실패했습니다')
    expect((await metrics(page)).pressRetries).toBe(1)
  })
})
