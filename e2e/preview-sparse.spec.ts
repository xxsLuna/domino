import { expect, test } from '@playwright/test'
import { mockPost, openExample, seedMockLlm, waitForQuietStats } from './helpers'

/**
 * The Galaxy S23 defect, reproduced in the browser: a real provider streamed
 * the render_ui arguments as ~11 large chunks over ~34 s, and the model wrote
 * the spec in its own key order (pages before `page`, layout before the
 * page's id, props before grid) with a table big enough to reach tens of KB.
 * Every prefix until nearly the last byte was rejected as an invalid spec,
 * so the user watched a status pill for half a minute and then the finished
 * page in one swap. The mock replays that exact shape (/mock-sparse); the
 * check is what a person sees mid-turn: the page's text and cells must grow
 * WHILE it streams, not arrive in one piece at the end.
 */

interface Sample {
  t: number
  len: number
  nodes: number
  gauge: boolean
}

test.describe('sparse-chunk streaming preview', () => {
  test.beforeEach(async ({ page }) => {
    seedMockLlm(page)
  })

  test.afterEach(async ({ request }) => {
    await mockPost(request, 'mock-reset')
  })

  test('a render_ui streamed in 11 large bursts assembles on screen while it arrives', async ({
    page,
    request
  }) => {
    test.setTimeout(120_000)
    await openExample(page) // the login screen itself streams the usual way

    // Arm the provider emulation: one live render_ui, 11 bursts of a ~20 KB
    // model-ordered spec, 1.5 s apart (the phone's 3 s cadence halved so the
    // suite still fits its budget).
    await mockPost(request, 'mock-sparse', { calls: 1, chunks: 11, gapMs: 1500, rows: 220 })
    await page.getByLabel('Email').fill('user@mail.com')
    await page.getByLabel('Password').fill('wrongpw1')
    await page.getByRole('button', { name: 'Sign in' }).click()

    const samples: Sample[] = await page.evaluate(async () => {
      const rows: Sample[] = []
      const t0 = performance.now()
      await new Promise<void>((resolve) => {
        let sawGauge = false
        const id = setInterval(() => {
          const gaugeEl = document.querySelector('.render-gauge')
          // The bar keeps showing for 400 ms after the final spec (the fade):
          // a done bar is no longer a turn that is streaming.
          const gauge = Boolean(gaugeEl) && gaugeEl.getAttribute('data-done') !== 'true'
          if (gauge) sawGauge = true
          rows.push({
            t: Math.round(performance.now() - t0),
            len: document.body.innerText.length,
            // Cells that are real content, not skeleton placeholders.
            nodes: document.querySelectorAll('[data-node]:not([data-skeleton] [data-node])')
              .length,
            gauge
          })
          if ((sawGauge && !gauge) || performance.now() - t0 > 55_000) {
            clearInterval(id)
            resolve()
          }
        }, 150)
      })
      return rows
    })

    const during = samples.filter((s) => s.gauge)
    expect(during.length).toBeGreaterThan(10)
    // (1) Content appeared while the screen was still building — the phone
    // showed the login text plus a status line (~250 chars) for 31 s.
    const base = during[0].len
    const peak = Math.max(...during.map((s) => s.len))
    expect(peak - base).toBeGreaterThanOrEqual(300)
    // (2) It grew in steps — an assembling page, not a single swap. (A
    // props-first node only lands when its grid closes, so a big table is
    // one large step; the step floor is two + the growth peak above.)
    let steps = 0
    for (let i = 1; i < during.length; i++) {
      if (during[i].len > during[i - 1].len + 100) steps++
    }
    expect(steps).toBeGreaterThanOrEqual(2)
    // (3) And real cells landed (not only text), well before the end.
    expect(Math.max(...during.map((s) => s.nodes))).toBeGreaterThanOrEqual(3)

    // The finished page is the whole thing: the inflated table landed.
    await expect(page.getByRole('heading', { name: 'Dashboard', exact: true })).toBeVisible({
      timeout: 60_000
    })
    await expect(page.getByText('Lead 199')).toBeVisible({ timeout: 20_000 })
    await expect(page.locator('.render-gauge')).toHaveCount(0, { timeout: 20_000 })
    // Background page builds settle before the test ends.
    await waitForQuietStats(request)
  })
})
