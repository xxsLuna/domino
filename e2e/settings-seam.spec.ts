import { expect, test, type Locator, type Page } from '@playwright/test'
import { login, openExample, seedMockLlm } from './helpers'

/**
 * Issue #113: the settings sheet's header/scroll-body seam on a phone.
 * The body is the scroll container (scroll="inside") and the header never
 * scrolls, but with no boundary at the seam a row half-cut there read as the
 * header's own text (S20 report). The header is now a fixed band closed by a
 * hairline, the body fades its first 12px (both mask prefixes, for the
 * Android WebView), and fields carry a matching scroll-margin so focus and
 * anchor scrolls stop below the line, never under it.
 *
 * The IME itself cannot be driven in headless Chromium — the soft keyboard is
 * a native window inset, not a web input — so the docs/evidence/113-seam
 * README carries the manual device procedure; the seam geometry fixed here is
 * what makes the keyboard-open focus scroll behave.
 */

async function openSettings(page: Page): Promise<Locator> {
  if ((page.viewportSize()?.width ?? 0) >= 1024) {
    // Desktop sidebar: Settings is a plain button.
    await page.getByRole('button', { name: '설정', exact: true }).click()
  } else {
    // Phones: Settings lives behind the docked Domino UI menu handle.
    await page.getByRole('button', { name: 'Domino UI 메뉴' }).click()
    await page.getByRole('menuitem', { name: '설정' }).click()
  }
  const dialog = page.getByRole('dialog', { name: '설정' })
  await expect(dialog).toBeVisible({ timeout: 15_000 })
  await expect(dialog.locator('.select__trigger').first()).toBeVisible()
  return dialog
}

interface SeamProbe {
  scrollTop: number
  headerBottom: number
  bodyTop: number
  /** Raw rect top of the first row visible in the scrollport (no clipping). */
  rowRawTop: number
  /** What the eye can actually see of that row's top edge. */
  rowVisibleTop: number
  maskImage: string
  webkitMaskImage: string
  headerBorderBottomPx: number
}

/** Scroll the body so one row is definitely half-cut at the seam, and read
 *  the seam's geometry and the styles that draw the boundary. */
async function probeSeam(dialog: Locator): Promise<SeamProbe> {
  return dialog.evaluate((root) => {
    const body = root.querySelector('.modal__body') as HTMLElement
    const header = root.querySelector('.modal__header') as HTMLElement
    const kids = Array.from(body.children) as HTMLElement[]
    const br = body.getBoundingClientRect()
    // A row far enough below the seam that halfing it still scrolls the body.
    const tall = kids.find((k) => k.offsetHeight > 44 && k.getBoundingClientRect().top > br.top)
    if (!tall) throw new Error('no tall row below the settings seam')
    // Land mid-row: the row's top half ends up ABOVE the scrollport top.
    const r = tall.getBoundingClientRect()
    body.scrollTop += r.top - br.top + r.height / 2
    const bodyTop = body.getBoundingClientRect().top
    const headerBottom = header.getBoundingClientRect().bottom
    let row: HTMLElement | null = null
    for (const el of kids) {
      if (el.getBoundingClientRect().bottom > bodyTop + 0.5) {
        row = el
        break
      }
    }
    if (!row) throw new Error('no row visible in the settings body after scrolling')
    const raw = row.getBoundingClientRect()
    const cs = getComputedStyle(body)
    return {
      scrollTop: body.scrollTop,
      headerBottom,
      bodyTop,
      rowRawTop: raw.top,
      rowVisibleTop: Math.max(raw.top, bodyTop),
      maskImage: cs.maskImage,
      webkitMaskImage: (cs as CSSStyleDeclaration & { webkitMaskImage: string }).webkitMaskImage,
      headerBorderBottomPx: parseFloat(getComputedStyle(header).borderBottomWidth)
    }
  })
}

async function seamAssertions(dialog: Locator): Promise<void> {
  const p = await probeSeam(dialog)
  // The scroll really moved and the probe row really is half-cut — a
  // vacuous pass over an unscrolled dialog proves nothing.
  expect(p.scrollTop).toBeGreaterThan(0)
  expect(p.rowRawTop, 'the topmost row is clipped above the scrollport').toBeLessThan(
    p.bodyTop + 0.5
  )
  // ① the half-cut row's visible top never crosses into the header band
  expect(p.rowVisibleTop).toBeGreaterThanOrEqual(p.headerBottom - 0.5)
  // ② the seam is drawn: hairline under the header, fade at the body's edge
  expect(p.headerBorderBottomPx, 'header carries a separator hairline').toBeGreaterThanOrEqual(1)
  expect(p.maskImage, 'body top fade (mask-image)').toContain('linear-gradient')
  expect(p.webkitMaskImage, '…and the Android WebView alias').toContain('linear-gradient')
}

async function keyFieldStaysBelowHeader(dialog: Locator): Promise<void> {
  // ③ focusing the API-key field must land it below the header, not under it.
  const key = dialog.locator('input[type="password"]')
  await expect(
    parseFloat(await key.evaluate((el) => getComputedStyle(el).scrollMarginTop)),
    'the field reserves the seam for focus/anchor scrolls'
  ).toBeGreaterThanOrEqual(8)
  await key.focus()
  const box = await key.boundingBox()
  const header = await dialog.locator('.modal__header').boundingBox()
  expect(box!.y, 'the focused field sits below the header band').toBeGreaterThanOrEqual(
    header!.y + header!.height - 0.5
  )
}

test.describe('the settings sheet seam on a 360x800 touch screen', () => {
  test.use({ viewport: { width: 360, height: 800 }, hasTouch: true, isMobile: true })

  test('a half-cut row stays under the header behind the seam', async ({ page }) => {
    await seedMockLlm(page)
    await openExample(page)
    await login(page)
    const dialog = await openSettings(page)
    await seamAssertions(dialog)
    await keyFieldStaysBelowHeader(dialog)
  })
})

test.describe('the same dialog on a 1024x768 desktop window', () => {
  test.use({ viewport: { width: 1024, height: 768 } })

  test('the dialog keeps the same seam contract', async ({ page }) => {
    await seedMockLlm(page)
    await openExample(page)
    await login(page)
    const dialog = await openSettings(page)
    await seamAssertions(dialog)
    await keyFieldStaysBelowHeader(dialog)
  })
})
