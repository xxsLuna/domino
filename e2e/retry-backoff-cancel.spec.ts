/**
 * Item 122: the press-retry's backoff is cancellable.
 *
 * The counted "retrying (1/1)" line stays mounted through the wait (the
 * FAIL-6 contract), but until now the Stop control vanished with the stream:
 * a user watching a retry wait had to sit through it. The waiting re-run is
 * still THIS turn, so the same place its state is shown must also carry the
 * way out — pressing Stop there kills the pending timer, leaves no banner,
 * and hands the lane back quiet and clean.
 *
 *   BACKOFF-CANCEL-1  during the wait the Stop control stands on the counted
 *                     line; clicking it ends the turn at once: NO second
 *                     request reaches the mock (the timer died with the
 *                     click), the exhausted banner never paints, the stop is
 *                     counted as a cancel, and the same press works again.
 *
 * The 1 s backoff is too short a window to catch and click across a browser
 * round-trip, so the spec stretches it through the runtime's test seam
 * (`__dominoPressRetryDelayMs`, see Runtime.tsx) and takes the before/after
 * screenshot of the wait phase from there (E2E_BACKOFF_SHOT names the file).
 */
import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { expect, test, type Page } from '@playwright/test'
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
/** The wait-phase Stop carries its own accessible name (it cancels a
 *  waiting re-run, not a streaming generation) — located by that name. */
const backoffStop = (page: Page) => page.getByRole('button', { name: '대기 중인 재시도를 취소합니다' })

/** Stretched backoff: the horizon past which a surviving timer would fire. */
const BACKOFF_MS = 4_000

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

test.describe('press-retry backoff cancel', () => {
  test.afterEach(async ({ request }) => {
    await mockPost(request, 'mock-reset')
  })

  test('Stop stands during the backoff; clicking it kills the pending retry and returns to idle', async ({
    page,
    request
  }) => {
    const shot = resolve('shots', process.env.E2E_BACKOFF_SHOT ?? '122-after.png')
    await seedMockLlm(page)
    // Stretch the one automatic re-run's backoff so the wait phase can be
    // observed, screenshotted and clicked within a browser round-trip.
    await page.addInitScript(
      ([ms]) => {
        ;(globalThis as { __dominoPressRetryDelayMs?: number }).__dominoPressRetryDelayMs = ms
      },
      [BACKOFF_MS]
    )
    await openExample(page)
    await login(page)
    await page.getByRole('button', { name: /^Leads/ }).click()
    await settledOn(page, 'Leads')
    await waitForQuietStats(request)
    await resetMetrics(page)
    const llmAt = (await stats(request)).llm

    // 400: not a transient to the engine, so the FIRST live request fails
    // the turn and the press-retry policy owns what happens next.
    await mockPost(request, 'mock-fail', { status: 400, calls: 20, scope: 'live' })
    await page.getByPlaceholder('Search by name or company…').fill('acme-backoff-cancel')
    await page.keyboard.press('Enter')

    // The wait phase opens with its counted line (FAIL-6's contract)…
    await expect(page.locator('.status-text')).toContainText('다시 시도 중… (1/1)', {
      timeout: 15_000
    })
    mkdirSync(resolve('shots'), { recursive: true })
    await page.screenshot({ path: shot })
    // …and through item 122 the Stop control stays mounted on it (item 122): the
    // waiting re-run is still this turn, and the user can take it back.
    // (Located by role: both layouts render the control, the inactive one
    // hidden — the accessibility tree sees the live one.)
    await expect(backoffStop(page)).toBeVisible()
    await expect(backoffStop(page)).toHaveCount(1)

    const cancelledAt = Date.now()
    await backoffStop(page).click()
    // The UI leaves the waiting state on the click, not at a timer.
    await expect(page.locator('.status-text')).toHaveCount(0, { timeout: 3_000 })
    await expect(page.locator('button.turn-cancel')).toHaveCount(0)
    await expect(page.locator('.render-gauge')).toHaveCount(0)
    await expect(page.locator('.result-toast')).toContainText('생성을 취소했습니다.')
    const snapshot = await metrics(page)
    expect(snapshot.userTurnsCancelled).toBe(1) // its own bucket, like a live stop
    expect(snapshot.pressRetries).toBe(0) // the retry never fired

    // The wire-side proof the TIMER died, not just the UI: past the whole
    // (stretched) backoff horizon the mock served exactly the one failing
    // request — a surviving wait would have made this two — and no exhausted
    // banner ever painted.
    await page.waitForTimeout(BACKOFF_MS - (Date.now() - cancelledAt) + 1_000)
    expect((await stats(request)).llm - llmAt).toBe(1)
    await expect(alert(page)).toHaveCount(0)

    // The lane came back clean: the same press runs normally again.
    await mockPost(request, 'mock-reset')
    await page.getByPlaceholder('Search by name or company…').press('Enter')
    await expect
      .poll(async () => (await metrics(page)).pressAnsweredLive, { timeout: 20_000 })
      .toBeGreaterThanOrEqual(1)
    await expect(alert(page)).toHaveCount(0)
    const after = await metrics(page)
    expect(after.userTurns).toBe(2) // the re-run is one more live turn…
    expect(after.userTurnsCancelled).toBe(1) // …the stop stays its one outcome
    expect(after.pressRetries).toBe(0) // …and still nothing was retried
  })
})
