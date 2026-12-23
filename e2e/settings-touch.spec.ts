import { expect, test, type Locator, type Page } from '@playwright/test'
import { login, openExample, seedMockLlm } from './helpers'

/**
 * Issue #116: the Settings dialog's selects and the temperature slider on a
 * phone. The dialog is app chrome, so its fields take the 44px touch height
 * FOR REAL (.modal__dialog .select__trigger, input.range-44) — a slider
 * cannot grow its hit area with a pseudo-element (the tap would land on the
 * overlay, not the input), and the same real-height rule makes the hybrid
 * fine-pointer case behave like the touch one. The drawn track stays an 8px
 * bar; only the box around it grew.
 */

/** Same probe as a11y-targets: the eight points 21px off-center must resolve
 *  to the control — inside the 44px square, off its boundary pixel. */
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

async function openSettings(page: Page): Promise<Locator> {
  // Phones: Settings lives behind the docked Domino UI menu handle.
  await page.getByRole('button', { name: 'Domino UI 메뉴' }).click()
  await page.getByRole('menuitem', { name: '설정' }).click()
  const dialog = page.getByRole('dialog', { name: '설정' })
  await expect(dialog).toBeVisible({ timeout: 15_000 })
  await expect(dialog.locator('.select__trigger').first()).toBeVisible()
  return dialog
}

test.describe('Settings on a 360x800 touch screen', () => {
  test.use({
    viewport: { width: 360, height: 800 },
    hasTouch: true,
    isMobile: true,
    colorScheme: 'dark'
  })

  test('every settings select opens from a 44px trigger', async ({ page }) => {
    await seedMockLlm(page)
    await openExample(page)
    await login(page)
    const dialog = await openSettings(page)
    const triggers = dialog.locator('.select__trigger')
    expect(await triggers.count()).toBe(3)
    for (const trigger of await triggers.all()) {
      await trigger.scrollIntoViewIfNeeded()
      const box = await trigger.boundingBox()
      expect(box!.height, 'the trigger box IS the hit area').toBeGreaterThanOrEqual(44)
      expect(await hitsAt44(trigger), 'taps 21px off-center open it').toBe(true)
    }
  })

  test('the temperature slider drags from a 44px strip', async ({ page }) => {
    await seedMockLlm(page)
    await openExample(page)
    await login(page)
    const dialog = await openSettings(page)
    const slider = dialog.locator('input[type=range]')
    await slider.scrollIntoViewIfNeeded()
    const box = await slider.boundingBox()
    expect(box!.height, 'the input itself is 44 tall (no pseudo can cover a slider)').toBeGreaterThanOrEqual(
      44
    )
    expect(await hitsAt44(slider), 'taps 21px off-center land on the slider').toBe(true)
    const style = await slider.evaluate((el) => {
      const cs = getComputedStyle(el)
      return { appearance: cs.appearance, touchAction: cs.touchAction }
    })
    // The custom skin is what keeps the DRAWN track an 8px bar inside the
    // 44px box (its -webkit-slider-runnable-track rule); appearance:none
    // proves that skin, not the stretched native widget, is painting.
    expect(style.appearance).toBe('none')
    // And the taller strip must not eat the dialog's vertical scroll.
    expect(style.touchAction).toContain('pan-y')

    // Value still travels with the tap: near the left end drops it, near the
    // right end lifts it. (Thumb inset ~10px of a ~280px run.)
    const value = (): Promise<string> => slider.evaluate((el) => (el as HTMLInputElement).value)
    expect(await value()).toBe('0.7')
    await page.touchscreen.tap(box!.x + box!.width * 0.1, box!.y + box!.height / 2)
    expect(Number(await value())).toBeLessThanOrEqual(0.4)
    await page.touchscreen.tap(box!.x + box!.width * 0.9, box!.y + box!.height / 2)
    expect(Number(await value())).toBeGreaterThanOrEqual(1.6)
    // The readout beside the label follows the value.
    await expect(dialog.locator('span', { hasText: /\((1\.[6-9]|2\.0)\)/ }).first()).toBeVisible()
  })

  test('changing the provider and saving still works', async ({ page }) => {
    await seedMockLlm(page)
    await openExample(page)
    await login(page)
    const dialog = await openSettings(page)
    const provider = dialog.locator('.select__trigger').first()
    await expect(provider).toContainText('Chat Completions')
    await provider.scrollIntoViewIfNeeded()
    await provider.tap()
    await page.getByRole('option', { name: 'Anthropic Messages' }).click()
    await expect(provider).toContainText('Anthropic Messages')
    // Saving writes it: the footer's own confirmation, then the same answer
    // after closing and reopening the dialog.
    await dialog.getByRole('button', { name: '저장', exact: true }).tap()
    await expect(dialog.getByText('저장됨')).toBeVisible()
    await dialog.locator('.modal__close-trigger').tap()
    await expect(dialog).toBeHidden()
    await openSettings(page)
    await expect(dialog.locator('.select__trigger').first()).toContainText('Anthropic Messages')
  })
})

test.describe('the same dialog on a fine pointer (hybrid window)', () => {
  test.use({ viewport: { width: 360, height: 800 }, colorScheme: 'dark' })

  test('the fields keep the 44px height whatever the pointer says', async ({ page }) => {
    await seedMockLlm(page)
    await openExample(page)
    await login(page)
    const dialog = await openSettings(page)
    for (const trigger of await dialog.locator('.select__trigger').all()) {
      await trigger.scrollIntoViewIfNeeded()
      const box = await trigger.boundingBox()
      expect(box!.height).toBeGreaterThanOrEqual(44)
    }
    const slider = dialog.locator('input[type=range]')
    await slider.scrollIntoViewIfNeeded()
    expect((await slider.boundingBox())!.height).toBeGreaterThanOrEqual(44)
  })
})
