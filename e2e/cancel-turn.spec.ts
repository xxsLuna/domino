/**
 * The cancel contract: a running turn can be STOPPED, from the same place
 * its state is already shown, and the request really dies on the wire.
 *
 *   CANCEL-1  pressing Cancel on a live turn ends it promptly — proven not
 *             only by the UI leaving the generating state but by the MOCK
 *             SERVER seeing the connection close within a second of the
 *             press (the device run's late `cancelled=0` summaries are the
 *             failure mode this pins). No failure banner, no half-drawn
 *             screen, the notice says the user stopped it, and the metrics
 *             count it as cancelled with the retry budget intact. Pressing
 *             the same request again after the stop runs normally.
 *   CANCEL-2  leaving the page mid-turn closes the request the same quiet
 *             way — again proven by the server-side close, not just by a
 *             flag: no banner, no retry, no spinner left behind.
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
/** The Stop control rides the turn status area: the app bar (desktop).
 *  Located by its specific aria-label, not the generic "취소" text. */
const stopButton = (page: Page) => page.getByRole('button', { name: '생성을 취소합니다' })

/**
 * Wait until the mock reports one more chat connection closed by the client
 * than `since`. This is the wire-side proof the request ENDED at the stop —
 * the device summary arriving seconds late is exactly what must not happen.
 */
async function waitServerClose(
  request: APIRequestContext,
  since: number,
  timeoutMs = 2_000
): Promise<void> {
  await expect
    .poll(async () => (await stats(request)).closed, { timeout: timeoutMs, intervals: [100] })
    .toBeGreaterThan(since)
}

/**
 * Land on the built Leads page with a stalled LIVE turn in flight: the mock
 * answers the press's request with headers + one delta, then goes silent, so
 * the turn stays streaming (its own 60–90 s windows are far past the test).
 */
async function startStalledTurn(page: Page, request: APIRequestContext): Promise<void> {
  await seedMockLlm(page)
  await openExample(page)
  await login(page)
  await page.getByRole('button', { name: /^Leads/ }).click()
  await expect
    .poll(
      async () =>
        page.evaluate(() => {
          const grids = [...document.querySelectorAll('.runtime-body .card-grid')]
          const real = grids.find((g) => !g.hasAttribute('data-skeleton'))
          return real?.querySelector('h1')?.textContent?.trim() === 'Leads'
        }),
      { timeout: 30_000 }
    )
    .toBe(true)
  await waitForQuietStats(request)
  await resetMetrics(page)
  // One stalled stream: the search press is the sole live caller from here,
  // so the injection cannot be spent by background noise.
  await mockPost(request, 'mock-hang', { calls: 1, scope: 'all' })
  await page.getByPlaceholder('Search by name or company…').fill('acme-cancel')
  await page.keyboard.press('Enter')
  await expect(stopButton(page)).toBeVisible({ timeout: 10_000 })
}

test.describe('turn cancel', () => {
  test.afterEach(async ({ request }) => {
    await mockPost(request, 'mock-reset')
  })

  test('cancel stops a running turn at once: no banner, no retry, counted as cancelled, and the same press works again', async ({
    page,
    request
  }) => {
    const failsAt = (await stats(request)).fails
    await startStalledTurn(page, request)
    // Exactly one stop control is on screen while the turn runs.
    await expect(stopButton(page)).toHaveCount(1)
    // The stalled request is the press's only call: watch from here on
    // (a moment of grace so the mock has counted it, and any engine-level
    // transient retry would already be visible).
    await page.waitForTimeout(500)
    const llmAt = (await stats(request)).llm
    const closedAt = (await stats(request)).closed

    const stoppedAt = Date.now()
    await stopButton(page).click()
    // The turn UI leaves NOW: the stream is stalled, so anything still
    // waiting on a provider chunk would sit past the test's whole horizon.
    await expect(stopButton(page)).toHaveCount(0, { timeout: 3_000 })
    await expect(page.locator('.render-gauge')).toHaveCount(0, { timeout: 3_000 })
    expect(Date.now() - stoppedAt).toBeLessThan(3_000)

    // Wire-side: the mock sees the connection die within a second of the
    // press — the abort closed the request, not a timeout, not the provider.
    await waitServerClose(request, closedAt, 1_500)
    const closeMs = Date.now() - stoppedAt
    console.log(`[cancel-turn] press → server-side close: ${closeMs}ms`)
    expect(closeMs).toBeLessThan(1_500)

    // A stop is not a failure: no error banner, and the page stands as it
    // was — the half-streamed screen was discarded, not left on stage.
    await page.waitForTimeout(1_000)
    await expect(alert(page)).toHaveCount(0)
    await expect(page.getByRole('heading', { name: 'Leads', exact: true })).toBeVisible()
    // The user is told who ended the turn.
    await expect(page.locator('.result-toast')).toContainText('생성을 취소했습니다.')

    // Cancelled, not failed: its own counter, and the press-retry budget
    // never fired (a retry would re-hit the mock and re-own the lane).
    const snapshot = await metrics(page)
    expect(snapshot.userTurns).toBe(1)
    expect(snapshot.userTurnsCancelled).toBe(1)
    expect(snapshot.pressRetries).toBe(0)
    expect(snapshot.pressAnsweredLive).toBe(0)
    expect((await stats(request)).fails).toBe(failsAt) // no failure was ever served
    // The stalled request was the only call the press made — and after the
    // cancel nothing new went out (a press-retry would re-hit the mock).
    expect((await stats(request)).llm).toBe(llmAt)

    // Re-run: the same request after the stop must work normally — the lane,
    // the in-flight guard and the caches all came back clean from the stop.
    // (Press on the field itself: focus sits on the removed Cancel button.)
    await page.getByPlaceholder('Search by name or company…').press('Enter')
    await expect
      .poll(async () => (await metrics(page)).pressAnsweredLive, { timeout: 20_000 })
      .toBeGreaterThanOrEqual(1)
    await expect(page.locator('.render-gauge')).toHaveCount(0, { timeout: 20_000 })
    await expect(alert(page)).toHaveCount(0)
    const after = await metrics(page)
    expect(after.userTurns).toBe(2) // the re-run is one more live turn…
    expect(after.userTurnsCancelled).toBe(1) // …the stop stays its one outcome
    expect(after.pressRetries).toBe(0) // …and still nothing was retried
  })

  test('leaving the page mid-turn closes it quietly: no banner, no spinner, no retry', async ({
    page,
    request
  }) => {
    await startStalledTurn(page, request)
    const closedAt = (await stats(request)).closed

    // Walk away to another built page while the turn is still streaming.
    const leftAt = Date.now()
    await page.getByRole('button', { name: /^Deals/ }).click()
    await expect(stopButton(page)).toHaveCount(0, { timeout: 3_000 })
    await expect(page.getByRole('heading', { name: 'Deals', exact: true })).toBeVisible({
      timeout: 20_000
    })

    // The request itself died with the turn, at the switch: the mock saw the
    // connection close NOW, not seconds later when a stalled stream ends.
    await waitServerClose(request, closedAt, 1_500)
    const closeMs = Date.now() - leftAt
    console.log(`[cancel-turn] page switch → server-side close: ${closeMs}ms`)
    expect(closeMs).toBeLessThan(1_500)

    // The closed turn never gets to blame the provider later either.
    await page.waitForTimeout(1_000)
    await expect(alert(page)).toHaveCount(0)
    expect((await metrics(page)).pressRetries).toBe(0)
  })
})
