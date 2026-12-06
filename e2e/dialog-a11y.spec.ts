import { expect, test, type Page } from '@playwright/test'
import { login, openExample, seedMockLlm, APP_DOMINO } from './helpers'

/**
 * The 0.5.5 review's dialog matrix. Every surface that dims the page and
 * owns the caret must SAY it is modal: role + aria-modal over a real
 * backdrop. react-aria drops a JSX aria-modal from its dialogs (it renders
 * no such attribute — see useAriaModal.ts), so each HeroUI dialog here is
 * asserted from the live DOM. The history drawer is the second half of the
 * item: the review read it as "aria-modal with no backdrop" — the scrim has
 * existed since PR A — so its dim is pinned here by computed style, at the
 * desktop width the review checked, and the drawer stays option (b): a real
 * modal with a real backdrop.
 */
const facts = (el: Element): Record<string, string | boolean | null> => ({
  role: el.getAttribute('role'),
  ariaModal: el.getAttribute('aria-modal'),
  named: el.hasAttribute('aria-label') || el.hasAttribute('aria-labelledby')
})

const inDrawerFocus = (page: Page): Promise<string> =>
  page.evaluate(() => {
    const a = document.activeElement
    if (!a) return 'none'
    return a.closest('.history-panel') ? 'in-drawer' : 'out'
  })

test.describe('dialog semantics matrix (desktop)', () => {
  test.use({ viewport: { width: 1280, height: 900 } })

  test('open-confirmation is a labelled modal over the backdrop', async ({ page }) => {
    await seedMockLlm(page)
    await page.goto('/')
    await page.getByLabel('domino URL').fill(APP_DOMINO)
    await page.getByRole('button', { name: '열기' }).click()
    const consent = page.getByRole('dialog', { name: '이 앱을 열까요?' })
    await consent.waitFor({ state: 'visible', timeout: 10_000 })
    expect(await consent.evaluate(facts)).toEqual({ role: 'dialog', ariaModal: 'true', named: true })
    await expect(page.locator('.modal__backdrop')).toBeVisible()
    await consent.getByRole('button', { name: '열기' }).click()
    await page.getByRole('heading', { name: /Sign in to ExampleCRM/ }).waitFor({ timeout: 20_000 })
  })

  test('export, the sheet, the page map, settings and the rebuild ask all declare aria-modal', async ({
    page
  }) => {
    await seedMockLlm(page)
    await openExample(page)
    await login(page)

    // Export chooser.
    await page.getByRole('button', { name: 'domino 내보내기' }).first().click()
    const exportDlg = page.getByRole('dialog', { name: 'domino 내보내기' })
    await expect(exportDlg).toBeVisible()
    expect(await exportDlg.evaluate(facts)).toEqual({
      role: 'dialog',
      ariaModal: 'true',
      named: true
    })
    await expect(page.locator('.modal__backdrop')).toBeVisible()
    // Escape closes it and the caret goes back to the button it came from.
    await page.keyboard.press('Escape')
    await expect(exportDlg).toHaveCount(0)
    await expect
      .poll(() => page.evaluate(() => document.activeElement?.getAttribute('aria-label')))
      .toBe('domino 내보내기')

    // The settings dialog — the same ModalDialog path, so the same claim.
    await page.getByRole('button', { name: '설정', exact: true }).click()
    const settings = page.getByRole('dialog', { name: '설정', exact: true })
    await expect(settings).toBeVisible()
    expect(await settings.evaluate(facts)).toEqual({
      role: 'dialog',
      ariaModal: 'true',
      named: true
    })
    await expect(page.locator('.modal__backdrop')).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(settings).toHaveCount(0)
    await expect
      .poll(() => page.evaluate(() => document.activeElement?.getAttribute('aria-label')))
      .toBe('설정')

    // A short-form sheet (a modal by definition: X/Escape/back closes it).
    await page.getByRole('button', { name: /^Leads/ }).click()
    await expect(page.getByRole('heading', { name: 'Leads', exact: true })).toBeVisible()
    await page.getByRole('button', { name: 'Quick contact' }).click()
    const sheet = page.locator('[role="dialog"]')
    await expect(sheet).toBeVisible()
    expect(await sheet.first().evaluate(facts)).toMatchObject({ ariaModal: 'true' })
    await expect(page.locator('.modal__backdrop')).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(sheet).toHaveCount(0)

    // The developer page map.
    await page.getByRole('button', { name: '페이지 관계도' }).click()
    const graph = page.getByRole('dialog', { name: '페이지 관계도' })
    await expect(graph).toBeVisible()
    expect(await graph.evaluate(facts)).toEqual({ role: 'dialog', ariaModal: 'true', named: true })
    await page.keyboard.press('Escape')
    await expect(graph).toHaveCount(0)

    // The rebuild confirmation (role=alertdialog, named by its heading).
    await page.getByRole('button', { name: '처음부터 다시 만들기' }).click()
    const ask = page.locator('[role="alertdialog"]')
    await expect(ask).toBeVisible()
    expect(await ask.evaluate(facts)).toEqual({
      role: 'alertdialog',
      ariaModal: 'true',
      named: true
    })
    await page.keyboard.press('Escape')
  })

  test('the history drawer is a modal with a REAL backdrop (dim, lock, focus)', async ({
    page
  }) => {
    await seedMockLlm(page)
    await openExample(page)
    await login(page)

    await page.getByRole('button', { name: '화면 히스토리' }).first().click()
    const panel = page.locator('.history-panel')
    await expect(panel).toBeVisible()
    expect(await panel.evaluate(facts)).toEqual({ role: 'dialog', ariaModal: 'true', named: true })

    // The backdrop: translucent dim, the whole viewport, page scroll locked.
    const scrim = await page.locator('.history-scrim').evaluate((el) => {
      const cs = getComputedStyle(el)
      const r = el.getBoundingClientRect()
      return {
        bg: cs.backgroundColor,
        covers: r.width >= window.innerWidth && r.height >= window.innerHeight
      }
    })
    expect(scrim.covers, 'the scrim spans the viewport').toBe(true)
    expect(scrim.bg).toMatch(/^rgba\(0,\s*0,\s*0,\s*0?\.\d+\)$/)
    await expect
      .poll(() => page.evaluate(() => document.body.style.overflow))
      .toBe('hidden')

    // Focus owns the caret while the drawer is up, Escape hands it back.
    await expect.poll(() => inDrawerFocus(page)).toBe('in-drawer')
    for (let i = 0; i < 6; i++) {
      await page.keyboard.press('Tab')
      expect(await inDrawerFocus(page)).toBe('in-drawer')
    }
    await page.keyboard.press('Escape')
    await expect(panel).toBeHidden()
    await expect
      .poll(() => page.evaluate(() => document.activeElement?.getAttribute('aria-label')))
      .toBe('화면 히스토리')
  })
})
