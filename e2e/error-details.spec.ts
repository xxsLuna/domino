import { expect, test, type Page } from '@playwright/test'
import { login, mockPost, openExample, seedMockLlm } from './helpers'

/**
 * Error surfaces say one sentence in the interface language, and the raw
 * technical words (provider prose, HTTP status) wait behind an explicit
 * disclosure — collapsed by default, controlled through aria-expanded, and
 * a screen reader meets only the phrase first.
 *
 * Before this spec: `요청 실패: LLM request failed: 503 …` — a Korean frame
 * around untranslated English, always in the user's face.
 */
const alert = (page: Page) => page.locator('[role="alert"]').first()

test.describe('error phrase vs technical detail', () => {
  test.use({ viewport: { width: 1280, height: 900 } })

  test.afterEach(async ({ request }) => {
    await mockPost(request, 'mock-reset')
  })

  test('a failed turn keeps the provider words behind the details toggle', async ({
    page,
    request
  }) => {
    await seedMockLlm(page)
    await openExample(page)
    await login(page)
    await page.getByRole('button', { name: /^Leads/ }).click()
    await expect(page.getByRole('heading', { name: 'Leads', exact: true })).toBeVisible()

    await mockPost(request, 'mock-fail', { status: 503, calls: 20, scope: 'live' })
    await page.getByPlaceholder('Search by name or company…').fill('acme-details')
    await page.getByPlaceholder('Search by name or company…').press('Enter')

    // The banner: the user sentence is in the open…
    await expect(alert(page)).toBeVisible({ timeout: 25_000 })
    await expect(alert(page)).toContainText('화면을 만들지 못했습니다')
    await expect(alert(page)).toContainText('LLM 서버에 일시적인 문제가 있습니다')
    // …the raw provider paragraph is NOT visible text (hidden subtree)…
    await expect(alert(page).getByText(/LLM request failed/)).toBeHidden()
    // …and it sits behind an aria-expanded disclosure, collapsed.
    // Bound by class: the toggle's NAME flips to “상세 닫기” when opened.
    const toggle = alert(page).locator('.error-details-toggle')
    await expect(toggle).toHaveAttribute('aria-expanded', 'false')
    const detailId = (await toggle.getAttribute('aria-controls'))!
    const detail = page.locator(`[id="${detailId}"]`)
    await expect(detail).toBeHidden()
    await expect(detail).toContainText('LLM request failed')
    await expect(detail).toContainText('503')

    // Opening it shows the raw words and the status, and says so.
    await toggle.click()
    await expect(toggle).toHaveAttribute('aria-expanded', 'true')
    await expect(alert(page)).toContainText('LLM request failed')
    await expect(alert(page)).toContainText('503')
    // The phrase survives next to the detail (the split, not a replacement).
    await expect(alert(page)).toContainText('LLM 서버에 일시적인 문제가 있습니다')
  })

  test('the status code lives in the detail, not in the sentence', async ({ page, request }) => {
    await seedMockLlm(page)
    await openExample(page)
    await login(page)
    await page.getByRole('button', { name: /^Leads/ }).click()
    await expect(page.getByRole('heading', { name: 'Leads', exact: true })).toBeVisible()

    // The message frame must not carry the code even while the detail does —
    // assert the two live in different elements.
    await mockPost(request, 'mock-fail', { status: 502, calls: 20, scope: 'live' })
    await page.getByPlaceholder('Search by name or company…').fill('acme-code')
    await page.getByPlaceholder('Search by name or company…').press('Enter')
    await expect(alert(page)).toBeVisible({ timeout: 25_000 })
    const toggle = alert(page).getByRole('button', { name: '상세 보기' })
    const detailId = (await toggle.getAttribute('aria-controls'))!
    const detail = page.locator(`[id="${detailId}"]`)
    await toggle.click()
    await expect(detail).toContainText('502')
    // The visible description (aria-describedby text) holds no digits of it.
    const descHasCode = await page.evaluate((id) => {
      const desc = document.getElementById(id)
      const box = desc?.closest('[role="alert"]')?.querySelector('.alert__description')
      return /\d{3}/.test(box?.textContent ?? '')
    }, detailId)
    expect(descHasCode).toBe(false)
  })

  test('an unreachable .domino URL folds the raw failure into the detail', async ({ page }) => {
    await seedMockLlm(page)
    await page.route('**/relay*', (route) => route.abort('failed'))
    await page.goto('/')
    await page.getByLabel('domino URL').fill('http://127.0.0.1:8790/app.domino')
    await page.getByRole('button', { name: '열기' }).click()
    const banner = page.locator('[role="alert"]').first()
    await expect(banner).toContainText('서버에 연결할 수 없습니다', { timeout: 10_000 })
    const toggle = banner.getByRole('button', { name: '상세 보기' })
    await expect(toggle).toHaveAttribute('aria-expanded', 'false')
    const detail = page.locator(`[id="${(await toggle.getAttribute('aria-controls'))!}"]`)
    await expect(detail).toBeHidden()
    await toggle.click()
    // The engine's own words (a bare transport message) are now reachable —
    // and only here.
    await expect(detail).toContainText(/Failed to fetch|Load failed|NetworkError/i)
  })
})
