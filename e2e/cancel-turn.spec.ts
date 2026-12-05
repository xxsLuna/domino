/**
 * The cancel contract: a running turn can be STOPPED, from the same place
 * its state is already shown.
 *
 *   CANCEL-1  pressing Cancel on a live turn ends it promptly (the stream was
 *             stalled — only the cancel can end the turn), leaves no failure
 *             banner and no half-drawn screen, says the user stopped it, and
 *             the metrics count it as cancelled with the retry budget intact.
 *   CANCEL-2  leaving the page mid-turn closes the turn the same quiet way:
 *             no banner, no retry, no spinner left behind.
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
/** The Stop control rides the turn status area: the app bar (desktop). */
const stopButton = (page: Page) => page.getByRole('button', { name: '취소' })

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
  // One stalled stream, and only for requests a real press sends — the
  // search press is the sole live caller from here, so the injection cannot
  // be spent by background noise.
  await mockPost(request, 'mock-hang', { calls: 1, scope: 'all' })
  await page.getByPlaceholder('Search by name or company…').fill('acme-cancel')
  await page.keyboard.press('Enter')
  await expect(stopButton(page)).toBeVisible({ timeout: 10_000 })
}

test.describe('turn cancel', () => {
  test.afterEach(async ({ request }) => {
    await mockPost(request, 'mock-reset')
  })

  test('cancel stops a running turn at once: no banner, no retry, counted as cancelled', async ({
    page,
    request
  }) => {
    const failsAt = (await stats(request)).fails
    await startStalledTurn(page, request)
    // The stalled request is the press's only call: watch from here on
    // (a moment of grace so the mock has counted it, and any engine-level
    // transient retry would already be visible).
    await page.waitForTimeout(500)
    const llmAt = (await stats(request)).llm

    const stoppedAt = Date.now()
    await stopButton(page).click()
    // The turn UI leaves NOW: the stream is stalled, so anything still
    // waiting on a provider chunk would sit past the test's whole horizon.
    await expect(stopButton(page)).toHaveCount(0, { timeout: 3_000 })
    await expect(page.locator('.render-gauge')).toHaveCount(0, { timeout: 3_000 })
    expect(Date.now() - stoppedAt).toBeLessThan(3_000)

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
    expect((await stats(request)).llm - llmAt).toBe(0)
  })

  test('leaving the page mid-turn closes it quietly: no banner, no spinner, no retry', async ({
    page,
    request
  }) => {
    await startStalledTurn(page, request)

    // Walk away to another built page while the turn is still streaming.
    await page.getByRole('button', { name: /^Deals/ }).click()
    await expect(stopButton(page)).toHaveCount(0, { timeout: 3_000 })
    await expect(page.getByRole('heading', { name: 'Deals', exact: true })).toBeVisible({
      timeout: 20_000
    })
    // The closed turn never gets to blame the provider later either.
    await page.waitForTimeout(1_000)
    await expect(alert(page)).toHaveCount(0)
    expect((await metrics(page)).pressRetries).toBe(0)
  })
})
