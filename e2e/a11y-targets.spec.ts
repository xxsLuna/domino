import { expect, test, type Locator } from '@playwright/test'
import { login, openExample, seedMockLlm } from './helpers'

/**
 * WCAG 2.2 AAA touch targets and localized dialogs, measured the way a finger
 * experiences them: what does elementFromPoint return 21px around the control
 * (inside the 44×44 square the .hit-44 pseudo-element paints)? Visual boxes
 * stay HeroUI-sized on purpose — only the hit area grows.
 */

/** The drawn box, asserted present (viewport-visible elements always have one). */
async function boxOf(el: Locator): Promise<{ x: number; y: number; width: number; height: number }> {
  const b = await el.boundingBox()
  if (!b) throw new Error('element has no bounding box (not visible?)')
  return b
}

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
    // The engine's bare words are no longer part of the visible sentence —
    // they wait, collapsed, under the details disclosure (0.5.5 review).
    const toggle = page.locator('[role="alert"]').getByRole('button', { name: '상세 보기' })
    await expect(toggle).toHaveAttribute('aria-expanded', 'false')
    const detail = page.locator(`[id="${await toggle.getAttribute('aria-controls')}"]`)
    await expect(detail).toBeHidden()
    await expect(detail).toContainText('Failed to fetch')
  })

  // 0.5.5 review, item 1: the surfaces still drawing HeroUI-compact.
  test('every app-bar icon answers taps as 44px while drawing 32', async ({ page }) => {
    await seedMockLlm(page)
    await openExample(page)
    await login(page)
    const buttons = page.locator('.app-bar-actions button')
    expect(await buttons.count()).toBeGreaterThanOrEqual(3)
    for (const btn of await buttons.all()) {
      if (!(await btn.isVisible())) continue // the phone-only ⋯ hides on desktop
      const box = await boxOf(btn)
      expect(box.height, 'the bar keeps its compact look').toBeLessThan(44)
      expect(await hitsAt44(btn)).toBe(true)
    }
  })

  test('a dialog close X answers taps as 44px while drawing 24', async ({ page }) => {
    await seedMockLlm(page)
    await openExample(page)
    await login(page)
    await page.getByRole('button', { name: 'domino 내보내기' }).first().click()
    const close = page.locator('[role="dialog"] .modal__close-trigger')
    await expect(close).toBeVisible()
    const box = await boxOf(close)
    expect(box.height, 'the X keeps its drawn size').toBeLessThan(44)
    expect(await hitsAt44(close)).toBe(true)
    // And the square stays inside the dialog: the corner is the dialog's own
    // padding, so the growth steals nothing from any other target.
  })

  test('a checkbox row answers taps across 44px without redrawing', async ({ page }) => {
    await seedMockLlm(page)
    await openExample(page) // the sample app's login screen carries one
    const label = page.locator('.card-grid label.checkbox__content').first()
    await expect(label).toBeVisible()
    const box = await boxOf(label)
    expect(box.height, 'the row keeps its drawn height').toBeLessThan(44)
    expect(await hitsAt44(label)).toBe(true)
  })

  test('a generated form field focuses from a tap at its 44px height', async ({ page }) => {
    await seedMockLlm(page)
    await openExample(page)
    await login(page)
    await page.getByRole('button', { name: /^Leads/ }).click()
    await expect(page.getByRole('heading', { name: 'Leads', exact: true })).toBeVisible()
    await page.getByRole('button', { name: 'New lead' }).first().click()
    const name = page.getByLabel('Full name')
    await expect(name).toBeVisible()
    // The drawn field box IS ≥44 high (a pseudo-element cannot focus a field).
    // Generated fields draw as an affix box, a wrapper, or the input itself.
    const fieldBox = await name.evaluate((n) => {
      const box = n.closest('.input-group, .input__wrapper') ?? n
      const r = box.getBoundingClientRect()
      return { x: r.x, y: r.y, width: r.width, height: r.height }
    })
    expect(fieldBox.height).toBeGreaterThanOrEqual(44)
    // An edge tap focuses it: a point 20px above the center of the field box.
    await page.mouse.click(fieldBox.x + fieldBox.width / 2, fieldBox.y + fieldBox.height / 2 - 20)
    await expect(name).toBeFocused()
  })
})

test.describe('44px targets on the phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, colorScheme: 'dark' })

  test('the overflow button and its menu rows are 44-wide targets', async ({ page }) => {
    await seedMockLlm(page)
    await openExample(page)
    await login(page)
    const overflow = page.getByRole('button', { name: '더보기 메뉴' })
    await expect(overflow).toBeVisible()
    expect(await hitsAt44(overflow)).toBe(true)

    await overflow.click()
    const items = page.locator('.menu-item')
    await expect(items.first()).toBeVisible()
    await page.waitForTimeout(250) // the 140ms flyout briefly reports short boxes
    // Stacked rows take the touch height FOR REAL (a pseudo square would
    // land under the neighbouring row).
    for (const item of await items.all()) {
      const box = await boxOf(item)
      expect(box.height, 'menu row height').toBeGreaterThanOrEqual(44)
      expect(box.width).toBeGreaterThanOrEqual(44)
    }
  })
})
