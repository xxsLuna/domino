import { expect, test, type Locator } from '@playwright/test'
import { login, openExample, seedMockLlm } from './helpers'

/**
 * WCAG 2.2 AAA touch targets and localized dialogs, measured the way a finger
 * experiences them: what does elementFromPoint return 21px around the control
 * (inside the 44×44 square the .hit-44 pseudo-element paints)? Visual boxes
 * stay HeroUI-sized on purpose — only the hit area grows.
 */

/** Every one of the eight points 21px off-center (corners + edge midpoints of
 *  a 44×44 square) must resolve to the button. 21, not 22: inside the square,
 *  off its boundary pixel. */
async function hitsAt44(el: Locator): Promise<boolean> {
  return el.evaluate((node) => {
    const r = node.getBoundingClientRect()
    const cx = r.x + r.width / 2
    const cy = r.y + r.height / 2
    const points = [
      [-21, -21],
      [21, -21],
      [-21, 21],
      [21, 21],
      [0, -21],
      [0, 21],
      [-21, 0],
      [21, 0]
    ]
    return points.every(([dx, dy]) => {
      const q = document.elementFromPoint(cx + dx, cy + dy)
      return !!q && (q === node || node.contains(q))
    })
  })
}

test.describe('44px targets, localized closes, a save you can hear', () => {
  test.use({ viewport: { width: 1280, height: 900 }, colorScheme: 'dark' })

  test('the state stepper taps as a 44×44 target without changing its look', async ({
    page
  }) => {
    await seedMockLlm(page)
    await openExample(page)
    await login(page)
    const steps = page.locator('.state-step')
    expect(await steps.count()).toBeGreaterThanOrEqual(2)
    for (const step of await steps.all()) {
      await step.scrollIntoViewIfNeeded()
      const box = await step.boundingBox()
      expect(box!.height, 'the button still draws small').toBeLessThan(44)
      expect(await hitsAt44(step)).toBe(true)
    }
  })

  test('the drawer close and the pager numbers answer taps 22px out', async ({ page }) => {
    await seedMockLlm(page)
    await openExample(page)
    await login(page)

    await page.getByRole('button', { name: '화면 히스토리' }).first().click()
    const close = page.getByRole('button', { name: '히스토리 닫기' })
    await expect(close).toBeVisible()
    // The drawer slides in: measure once it has settled, not mid-flight.
    await page.waitForTimeout(450)
    expect(await hitsAt44(close)).toBe(true)
    await page.keyboard.press('Escape')

    await page.getByRole('button', { name: /^Leads/ }).click()
    await expect(page.getByRole('heading', { name: 'Leads', exact: true })).toBeVisible()
    await expect(page.locator('.render-gauge')).toHaveCount(0, { timeout: 20_000 })
    const links = page.locator('.pager-strip .pagination__link')
    expect(await links.count()).toBeGreaterThanOrEqual(3)
    for (const link of await links.all()) {
      if (await link.isDisabled()) continue // a disabled end-arrow is not a target
      await link.scrollIntoViewIfNeeded()
      expect(await hitsAt44(link)).toBe(true)
    }
  })

  test('a dialog close control wears the interface language, not HeroUI English', async ({
    page
  }) => {
    await seedMockLlm(page)
    await openExample(page)
    await login(page)
    await page.getByRole('button', { name: /^Leads/ }).click()
    await expect(page.getByRole('heading', { name: 'Leads', exact: true })).toBeVisible()
    await page.getByRole('button', { name: 'Quick contact' }).click()
    const sheet = page.locator('[role="dialog"]')
    await expect(sheet.getByRole('button', { name: '닫기' })).toBeVisible()
    await expect(sheet.locator('button[aria-label="Close"]')).toHaveCount(0)
  })

  test('a finished save announces itself through a polite live region', async ({ page }) => {
    await seedMockLlm(page)
    await openExample(page)
    await login(page)
    await page.getByRole('button', { name: /^Leads/ }).click()
    await expect(page.getByRole('heading', { name: 'Leads', exact: true })).toBeVisible()

    await page.getByRole('button', { name: 'New lead' }).first().click()
    await page.getByLabel('Full name').fill('A11y Spec Lead')
    await page.getByRole('button', { name: 'Create lead' }).click()
    await expect(page.getByRole('heading', { name: 'Leads', exact: true })).toBeVisible()

    const toast = page.locator('.result-toast')
    await expect(toast).toBeVisible({ timeout: 8_000 })
    await expect(toast).toHaveAttribute('role', 'status')
    await expect(toast).toHaveAttribute('aria-live', 'polite')
    await expect(toast).toContainText('저장했습니다')
    // It is a toast, not a fixture: it gets out of the way by itself.
    await expect(toast).toBeHidden({ timeout: 8_000 })
  })

  test('an unreachable .domino URL reads as a sentence, not "Failed to fetch"', async ({
    page
  }) => {
    await seedMockLlm(page)
    // The web build relays cross-origin fetches; refuse the relay and the
    // file fetch dies with a bare TypeError — the mapping's trigger.
    await page.route('**/relay*', (route) => route.abort('failed'))
    await page.goto('/')
    await page.getByLabel('domino URL').fill('http://127.0.0.1:8790/app.domino')
    await page.getByRole('button', { name: '열기' }).click()
    await expect(page.getByText('서버에 연결할 수 없습니다')).toBeVisible({ timeout: 10_000 })
    await expect(page.locator('body')).not.toContainText('Failed to fetch')
  })
})
