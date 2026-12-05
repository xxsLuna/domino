import { expect, test } from '@playwright/test'
import { dismissConsent, seedMockLlm, stats, waitForQuietStats } from './helpers'

const PERF_APP = 'http://localhost:8790/perf.domino'
const SYNC_CELL = /sync (\d+)/

/**
 * The field-write contract on a screen with a 200-row table (perf.domino:
 * a baked 200-row Table + a state-keyed Input + an echo node bound to it).
 * Typing applies the state client-side — bound nodes follow within the
 * keystroke, with no model turn — and the write must survive everything a
 * live screen does around it: a [data] poll landing mid-word, and the submit
 * that carries the form's payload onward.
 */
test.describe('field writes on a 200-row screen', () => {
  test.use({ viewport: { width: 1280, height: 900 } })

  async function openPerfApp(page: import('@playwright/test').Page, url = PERF_APP) {
    await seedMockLlm(page)
    await page.goto('/')
    await page.getByLabel('domino URL').fill(url)
    await page.getByRole('button', { name: '열기' }).click()
    await dismissConsent(page)
    await expect(page.getByRole('heading', { name: 'PerfGrid', exact: true })).toBeVisible({
      timeout: 20_000
    })
    await expect(page.locator('.runtime-body table tbody tr')).toHaveCount(200, {
      timeout: 15_000
    })
  }

  test('typing updates every node bound to the key, with no model turn', async ({
    page,
    request
  }) => {
    await openPerfApp(page)
    await waitForQuietStats(request)
    const before = (await stats(request)).llm
    await page.getByLabel('Note').pressSequentially('hello', { delay: 30 })
    // The echo is bound to the same state key: it follows the field without
    // a turn (the runtime applies the write itself).
    await expect(page.getByText('hello', { exact: true })).toBeVisible({ timeout: 5_000 })
    await expect(page.getByLabel('Note')).toHaveValue('hello')
    expect((await stats(request)).llm).toBe(before)
  })

  test('a poll landing mid-word keeps the typed text and focus', async ({ page }) => {
    await openPerfApp(page, `${PERF_APP}?poll=5`)
    await page.locator('.side-nav .nav-item', { hasText: 'Form' }).click()
    const name = page.getByLabel('Name')
    await name.click()
    await name.pressSequentially('Widget', { delay: 30 })
    // The screen's [data] source refetches on its own: row 1 of the live
    // table carries the fetch count. Read it the moment typing ends, then
    // prove the NEXT refresh lands — while the field is still focused.
    const sync = page.getByText(SYNC_CELL).first()
    const count = async (): Promise<number> =>
      Number((await sync.textContent())?.match(SYNC_CELL)?.[1] ?? 0)
    const n0 = await count()
    expect(n0).toBeGreaterThanOrEqual(1) // the boot fetch already landed
    await expect.poll(count, { timeout: 15_000 }).toBeGreaterThan(n0)
    // The refresh re-resolved the screen's bindings; what the user typed is
    // still there, still focused.
    await expect(name).toHaveValue('Widget')
    await expect(name).toBeFocused()
  })

  test('the form still submits its payload through a model turn', async ({ page }) => {
    await openPerfApp(page)
    await page.locator('.side-nav .nav-item', { hasText: 'Form' }).click()
    await expect(page.getByRole('heading', { name: 'Create' })).toBeVisible({ timeout: 15_000 })
    await page.getByLabel('Name').fill('Widget')
    await page.getByLabel('Memo').fill('costs two apples')
    await page.getByRole('button', { name: 'Save' }).click()
    // The mock echoes the received payload into an Alert: the field-write
    // path must hand submit the exact same FormData it always did.
    await expect(page.getByText(/payload:.*name=Widget/)).toBeVisible({ timeout: 15_000 })
    await expect(page.getByText(/payload:.*memo=costs two apples/)).toBeVisible()
  })
})
