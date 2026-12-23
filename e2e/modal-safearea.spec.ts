import { expect, test, type Page } from '@playwright/test'

/**
 * The shell pads itself for the system bars, but overlays portal onto the
 * page outside it — on edge-to-edge Android that put dialogs under the status
 * bar. The overlay container's margin carries the insets (Capacitor injects
 * --safe-area-inset-* on the root element, exactly as this spec simulates),
 * so a dialog must stay below the top inset and above the bottom one.
 */
test.describe('modals keep clear of the simulated system bars', () => {
  test.use({ viewport: { width: 360, height: 780 } })

  /** Pin the mock endpoint and the suite language (fresh context is empty).
   *  No apiKey: the mock is loopback (keyless turns) and seeding a key would
   *  turn the boot into a migration run with its one-time notice banner
   *  (#118) — webkey.spec.ts owns that path. */
  const seed = (page: Page) =>
    page.evaluate(() => {
      localStorage.setItem(
        'domino:llm-config',
        JSON.stringify({
          provider: 'chat_completions',
          baseUrl: 'http://127.0.0.1:8790/v1',
          model: 'mock'
        })
      )
      localStorage.setItem('domino:lang', 'ko')
    })

  /** The same injection Capacitor's SystemBars plugin performs on Android. */
  const injectInsets = (page: Page) =>
    page.evaluate(() => {
      const s = document.documentElement.style
      s.setProperty('--safe-area-inset-top', '44px')
      s.setProperty('--safe-area-inset-bottom', '24px')
      s.setProperty('--safe-area-inset-left', '0px')
      s.setProperty('--safe-area-inset-right', '0px')
    })

  test('the settings dialog stays below the top inset and caps its height', async ({ page }) => {
    await page.goto('/')
    await seed(page)
    await injectInsets(page)
    await page.reload()
    await injectInsets(page) // custom properties do not survive a reload
    await page.getByRole('button', { name: '설정', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: '설정' })
    await expect(dialog).toBeVisible()
    await page.waitForTimeout(400) // let the enter animation settle

    const box = await dialog.boundingBox()
    expect(box).not.toBeNull()
    // 44px status bar + the container's own margin: the dialog can never sit
    // where the clock and battery icons live.
    expect(box!.y).toBeGreaterThanOrEqual(44)
    // …and the cap leaves the navigation bar clear, so the dialog never
    // fills the screen edge to edge; the body scrolls inside instead.
    expect(box!.y + box!.height).toBeLessThanOrEqual(780 - 24)

    // The save row stays reachable inside the capped, scrollable dialog.
    const save = dialog.getByRole('button', { name: '저장' })
    await save.scrollIntoViewIfNeeded()
    await expect(save).toBeInViewport()
  })

  test('without insets the dialog keeps its plain web margins', async ({ page }) => {
    await page.goto('/')
    await seed(page)
    await page.reload()
    await page.getByRole('button', { name: '설정', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: '설정' })
    await expect(dialog).toBeVisible()
    await page.waitForTimeout(400)
    const box = await dialog.boundingBox()
    expect(box).not.toBeNull()
    // The library's 16px gutter, unchanged: web/desktop look exactly as before.
    expect(box!.y).toBeGreaterThanOrEqual(16)
    expect(box!.y + box!.height).toBeLessThanOrEqual(780)
  })
})
