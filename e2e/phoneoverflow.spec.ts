import { expect, test, type Page } from '@playwright/test'
import { login, openExample, seedMockLlm, waitForQuietStats } from './helpers'

/**
 * 390px feature access + drawer dialog semantics (the 0.5.5 review):
 * the condensed bar's overflow (⋯) carries exactly the actions it hides —
 * history · export · structure view — and the history drawer behaves as a
 * modal dialog (labelled, focus-managed, Escape-closable, scrim-locked).
 */
const OVERFLOW = { name: '더보기 메뉴' }
const inDrawerFocus = (page: Page): Promise<string> =>
  page.evaluate(() => {
    const a = document.activeElement
    if (!a) return 'none'
    if (a.closest('.history-panel')) return 'in-drawer'
    return `out:${a.tagName}:${a.getAttribute('aria-label') ?? ''}`
  })

test.describe('phone bar overflow + history dialog', () => {
  test.use({ viewport: { width: 390, height: 844 } })

  // Leave the mock as quiet as we found it: the logins' background warm-ups
  // must not bleed into the next spec's arm-and-count assertions.
  test.afterEach(async ({ request }) => {
    await waitForQuietStats(request)
  })

  test('the overflow menu shows exactly the hidden trio and answers the keyboard', async ({
    page
  }) => {
    await seedMockLlm(page)
    await openExample(page)
    await login(page)

    const trigger = page.getByRole('button', OVERFLOW)
    await expect(trigger).toBeVisible()
    await trigger.click()
    // 1:1 with what the condensed bar hides — and nothing else.
    await expect(page.getByRole('menuitem', { name: '화면 히스토리' })).toBeVisible()
    await expect(page.getByRole('menuitem', { name: 'domino 내보내기' })).toBeVisible()
    await expect(page.getByRole('menuitem', { name: /구조 보기/ })).toBeVisible()
    await expect(page.getByRole('menuitem')).toHaveCount(3)

    // Escape closes the menu and the caret is back on the ⋯ button.
    await page.keyboard.press('Escape')
    await expect(page.getByRole('menuitem', { name: '화면 히스토리' }).first()).not.toBeVisible()
    await expect
      .poll(() => page.evaluate(() => document.activeElement?.getAttribute('aria-label')))
      .toBe('더보기 메뉴')

    // Enter reopens: focus lands on the first row; arrows move, Enter runs.
    await page.keyboard.press('Enter')
    await expect(page.getByRole('menuitem', { name: 'domino 내보내기' })).toBeVisible()
    await page.keyboard.press('ArrowDown') // export
    await page.keyboard.press('ArrowDown') // structure view
    await page.keyboard.press('Enter')
    await expect(page.locator('.inspect-card').first()).toBeVisible()
    // (The toggle is a toggle: the same route back keeps working.)
    await trigger.click()
    await page.getByRole('menuitem', { name: /앱처럼 보기/ }).click()
    await expect(page.locator('.inspect-card')).toHaveCount(0)
  })

  test('the history drawer opens as a modal dialog and hands focus home', async ({ page }) => {
    await seedMockLlm(page)
    await openExample(page)
    await login(page)

    const trigger = page.getByRole('button', OVERFLOW)
    await trigger.click()
    await page.getByRole('menuitem', { name: '화면 히스토리' }).click()
    const panel = page.locator('.history-panel')
    await expect(panel).toBeVisible()

    // Dialog semantics live on the real element, named by its own title.
    await expect(panel).toHaveAttribute('role', 'dialog')
    await expect(panel).toHaveAttribute('aria-modal', 'true')
    const labelId = (await panel.getAttribute('aria-labelledby'))!
    expect(labelId).toBeTruthy()
    await expect
      .poll(() =>
        page.evaluate((id) => document.getElementById(id)?.textContent ?? null, labelId)
      )
      .toBe('화면 히스토리')

    // Backdrop: the page behind is dimmed and its scroll is locked, and
    // opening moved the caret inside the drawer (close button, first tab).
    await expect(page.locator('.history-scrim')).toBeVisible()
    await expect
      .poll(() => page.evaluate(() => document.body.style.overflow))
      .toBe('hidden')
    await expect
      .poll(() => inDrawerFocus(page))
      .toBe('in-drawer')

    // Tab/Shift+Tab cycle inside: six hops (more than the panel's own row
    // count) never let the caret escape to the page behind.
    for (let i = 0; i < 6; i++) {
      await page.keyboard.press('Tab')
      expect(await inDrawerFocus(page)).toBe('in-drawer')
    }
    await page.keyboard.press('Shift+Tab')
    expect(await inDrawerFocus(page)).toBe('in-drawer')

    // Escape closes it — and focus returns to the ⋯ button it came from.
    await page.keyboard.press('Escape')
    await expect(panel).toBeHidden()
    await expect
      .poll(() => page.evaluate(() => document.activeElement?.getAttribute('aria-label')))
      .toBe('더보기 메뉴')
    await expect
      .poll(() => page.evaluate(() => document.body.style.overflow))
      .toBe('')

    // A scrim tap closes it too (backdrop dismissal on touch).
    await trigger.click()
    await page.getByRole('menuitem', { name: '화면 히스토리' }).click()
    await expect(panel).toBeVisible()
    await page.mouse.click(20, 400)
    await expect(panel).toBeHidden()
  })

  test('export opens from the overflow on a phone', async ({ page }) => {
    await seedMockLlm(page)
    await openExample(page)
    await login(page)

    await page.getByRole('button', OVERFLOW).click()
    await page.getByRole('menuitem', { name: 'domino 내보내기' }).click()
    await expect(page.getByText('무엇을 포함해서 내보낼지')).toBeVisible()
    await page.keyboard.press('Escape')
  })
})
