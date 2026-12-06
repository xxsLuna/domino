import { expect, test, type Page } from '@playwright/test'
import { seedMockLlm } from './helpers'

/**
 * 0.7.2 low-height / rotation layout (items 83 + 85).
 *
 * The field report: on a rotated phone the settings dialog kept the previous
 * orientation's geometry (a wide card hanging off a portrait screen, or a
 * portrait card whose fields sat below a landscape screen), and at 1200×540
 * the body did not scroll, leaving Base URL/model/reasoning/temperature/API key
 * unreachable. These specs pin the two contracts:
 *
 *  - after every rotation the dialog is a real card inside the CURRENT
 *    viewport, and the window/viewport/media-query sense followed the rotation;
 *  - a dialog taller than a low viewport (540/360) scrolls its own body, and
 *    the API-key field and the save row are reachable.
 *
 * They run against real viewport changes (not a CSS mock), so a stale viewport
 * or a missing height cap fails them.
 */
const ANDROID_UA =
  'Mozilla/5.0 (Linux; Android 13; SM-G981N) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36'

interface Geometry {
  width: number
  height: number
  visualWidth: number
  visualHeight: number
  wide: boolean
  dataWide: string | null
  dataShort: string | null
  cssHeight: string
}

const geometry = (page: Page): Promise<Geometry> =>
  page.evaluate(() => {
    const root = document.documentElement
    return {
      width: window.innerWidth,
      height: window.innerHeight,
      visualWidth: Math.round(window.visualViewport?.width ?? window.innerWidth),
      visualHeight: Math.round(window.visualViewport?.height ?? window.innerHeight),
      wide: window.matchMedia('(min-width: 640px)').matches,
      dataWide: root.dataset.vpWide ?? null,
      dataShort: root.dataset.vpShort ?? null,
      cssHeight: getComputedStyle(root).getPropertyValue('--visual-viewport-height').trim()
    }
  })

/**
 * The dialog is visible, non-degenerate and wholly inside the live viewport.
 * Compares against `window.innerWidth/innerHeight` inside the page (not
 * Playwright's `page.viewportSize()`, which can still report the previous
 * emulated size until the next resize event).
 */
async function expectDialogInsideViewport(page: Page): Promise<void> {
  const dialog = page.getByRole('dialog', { name: '설정' })
  await expect(dialog).toBeVisible()
  await page.waitForFunction(() => !document.querySelector('[data-entering="true"]'), undefined, {
    timeout: 5_000
  })

  const inside = (): Promise<boolean> =>
    page.evaluate(() => {
      const el = document.querySelector('.modal__dialog')
      if (!el) return false
      const r = el.getBoundingClientRect()
      const t = 1
      return (
        r.width > 200 &&
        r.height >= 100 &&
        r.x >= -t &&
        r.y >= -t &&
        r.right <= window.innerWidth + t &&
        r.bottom <= window.innerHeight + t
      )
    })
  // The measured viewport (and the delayed re-measure after a rotation)
  // settles a frame or two after setViewportSize; poll like a user waiting
  // for the screen to finish turning.
  await expect.poll(inside, { timeout: 5_000 }).toBe(true)

  const bodyHeight = await page.evaluate(
    () => (document.querySelector('.modal__body') as HTMLElement | null)?.clientHeight ?? 0
  )
  expect(bodyHeight).toBeGreaterThan(0)
}

/** Wait until the measured geometry (and its CSS mirror) matches a rotation. */
async function expectGeometry(
  page: Page,
  want: { width: number; height: number; wide: boolean; short: boolean }
): Promise<void> {
  await expect
    .poll(
      async () => {
        const g = await geometry(page)
        return [g.width, g.height, g.wide, g.dataWide, g.dataShort, g.cssHeight].join('|')
      },
      { timeout: 5_000 }
    )
    .toBe(
      [
        want.width,
        want.height,
        String(want.wide),
        String(want.wide),
        String(want.short),
        `${want.height}px`
      ].join('|')
    )
}

async function openSettings(page: Page): Promise<void> {
  await page.getByRole('button', { name: '설정', exact: true }).click()
  await expect(page.getByRole('dialog', { name: '설정' })).toBeVisible()
}

/** Scroll the dialog's own body until the API-key field is on screen. */
async function scrollToApiKey(page: Page): Promise<void> {
  const dialog = page.getByRole('dialog', { name: '설정' })
  const key = dialog.locator('input[placeholder^="sk-"]')
  await expect(key).toHaveCount(1)
  const before = await page.evaluate(
    () => (document.querySelector('.modal__body') as HTMLElement | null)?.scrollTop ?? 0
  )
  await key.scrollIntoViewIfNeeded()
  await expect(key).toBeInViewport()
  const after = await page.evaluate(
    () => (document.querySelector('.modal__body') as HTMLElement | null)?.scrollTop ?? 0
  )
  expect(after).toBeGreaterThan(before)
}

test.describe('phone rotation: the settings dialog follows the screen', () => {
  test.use({ viewport: { width: 390, height: 844 }, userAgent: ANDROID_UA, hasTouch: true })

  test('portrait → landscape → portrait keeps the dialog inside the live viewport', async ({
    page
  }) => {
    await seedMockLlm(page)
    await page.goto('/')
    await openSettings(page)
    await expectDialogInsideViewport(page)
    // A portrait phone uses the narrow gutter, not the desktop card.
    expect((await geometry(page)).wide).toBe(false)

    await page.setViewportSize({ width: 844, height: 390 })
    await expectGeometry(page, { width: 844, height: 390, wide: true, short: true })
    const landscape = await geometry(page)
    // visualViewport followed too — it is the source the fix measures.
    expect(landscape.visualWidth).toBe(844)
    expect(landscape.visualHeight).toBe(390)
    await expectDialogInsideViewport(page)

    await page.setViewportSize({ width: 390, height: 844 })
    await expectGeometry(page, { width: 390, height: 844, wide: false, short: false })
    const portrait = await geometry(page)
    expect(portrait.visualWidth).toBe(390)
    expect(portrait.visualHeight).toBe(844)
    await expectDialogInsideViewport(page)
  })
})

test.describe('800×360 landscape phone: body scroll reaches the API key', () => {
  test.use({ viewport: { width: 800, height: 360 }, userAgent: ANDROID_UA, hasTouch: true })

  test('dialog stays inside the viewport and the key/save are reachable', async ({ page }) => {
    await seedMockLlm(page)
    await page.goto('/')
    await openSettings(page)
    await expectDialogInsideViewport(page)
    await scrollToApiKey(page)
    const dialog = page.getByRole('dialog', { name: '설정' })
    await expect(dialog.getByRole('button', { name: '저장' })).toBeInViewport()
  })

  test('rotating this landscape window to portrait and back keeps the card in view', async ({
    page
  }) => {
    await seedMockLlm(page)
    await page.goto('/')
    await openSettings(page)
    await expectDialogInsideViewport(page)

    await page.setViewportSize({ width: 360, height: 800 })
    await expectGeometry(page, { width: 360, height: 800, wide: false, short: false })
    await expectDialogInsideViewport(page)

    await page.setViewportSize({ width: 800, height: 360 })
    await expectGeometry(page, { width: 800, height: 360, wide: true, short: true })
    await expectDialogInsideViewport(page)
  })
})

test.describe('1200×540 low landscape: dialog caps at the viewport and scrolls', () => {
  test.use({ viewport: { width: 1200, height: 540 }, userAgent: ANDROID_UA, hasTouch: true })

  test('the dialog is capped and the API key is reachable by scrolling its body', async ({
    page
  }) => {
    await seedMockLlm(page)
    await page.goto('/')
    await openSettings(page)
    await expectDialogInsideViewport(page)
    const g = await geometry(page)
    expect(g.width).toBe(1200)
    expect(g.height).toBe(540)
    expect(g.dataShort).toBe('false')
    expect(g.cssHeight).toBe('540px')

    // Taller content than the dialog, so the BODY is the scroll container —
    // the page behind it does not scroll.
    const body = await page.evaluate(() => {
      const el = document.querySelector('.modal__body') as HTMLElement
      const dialog = document.querySelector('.modal__dialog') as HTMLElement
      return {
        clientHeight: el.clientHeight,
        scrollHeight: el.scrollHeight,
        dialogHeight: dialog.getBoundingClientRect().height,
        maxHeight: parseFloat(getComputedStyle(dialog).maxHeight)
      }
    })
    expect(body.scrollHeight).toBeGreaterThan(body.clientHeight)
    // The cap is viewport − the overlay's own vertical margins (40px each at
    // this wide height), not the page or an unbounded auto height.
    expect(body.maxHeight).toBeCloseTo(540 - 40 - 40, 0)
    expect(body.dialogHeight).toBeLessThanOrEqual(body.maxHeight + 1)
    await scrollToApiKey(page)
    const dialog = page.getByRole('dialog', { name: '설정' })
    await expect(dialog.getByRole('button', { name: '저장' })).toBeInViewport()
  })
})
