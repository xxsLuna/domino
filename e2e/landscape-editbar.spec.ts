/**
 * Landscape / low-height app bar (0.7.1 field report, web 800x360 and the
 * SM-G981N 2400x1080): the centered `.app-bar-edit` used to ride over the
 * title (measured 4200px² over it) and UNDER the action cluster, where the
 * icons owned every tap on the input's right half. The bar now stacks
 * there: back pair + title + actions on row 1, the composer full-width on
 * row 2 — zero intersections, the whole input answers as the input, and
 * Enter submits exactly as before, failure banner up or not. Wide screens
 * keep the single-row bar untouched (pinned here too, from the other side).
 */
import { expect, test, type Page } from '@playwright/test'
import { login, mockPost, openExample, seedMockLlm, stats, submitEdit, waitForQuietStats } from './helpers'

interface Rect {
  x: number
  y: number
  w: number
  h: number
}

const rects = (page: Page): Promise<Record<'bar' | 'edit' | 'title' | 'pageName' | 'actions', Rect | null>> =>
  page.evaluate(() => {
    const box = (sel: string): Rect | null => {
      const el = document.querySelector(sel)
      if (!el) return null
      const r = el.getBoundingClientRect()
      return { x: r.x, y: r.y, w: r.width, h: r.height }
    }
    return {
      bar: box('.app-bar'),
      edit: box('.app-bar-edit'),
      title: box('.app-bar-title'),
      pageName: box('.page-name'),
      actions: box('.app-bar-actions')
    }
  })

const overlap = (a: Rect | null, b: Rect | null): number => {
  if (!a || !b) return 0
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)
  const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y)
  return w > 0 && h > 0 ? Math.round(w * h) : 0
}

/** Every 40px across the input must hit-test to the input itself: on the
 *  0.7.0 bar the right half returned buttons instead (the covered zone). */
const inputBlockers = (page: Page): Promise<string[]> =>
  page.evaluate(() => {
    const el = document.querySelector('.app-bar-edit input')
    if (!(el instanceof HTMLInputElement)) return ['no-input']
    const r = el.getBoundingClientRect()
    const out: string[] = []
    for (let x = r.x + 8; x < r.right - 8; x += 40) {
      const hit = document.elementFromPoint(x, r.y + r.height / 2)
      if (hit !== el) out.push(`${Math.round(x)} -> ${String((hit as HTMLElement)?.className ?? hit?.tagName)}`)
    }
    return out
  })

const focusByTappingRightHalf = async (page: Page): Promise<boolean> => {
  const box = await page.locator('.app-bar-edit input').boundingBox()
  expect(box).not.toBeNull()
  await page.mouse.click(box!.x + box!.width * 0.75, box!.y + box!.height / 2)
  return page.evaluate(() => document.activeElement === document.querySelector('.app-bar-edit input'))
}

test.describe('landscape 800x360: the stacked bar gives the composer its own row', () => {
  test.use({ viewport: { width: 800, height: 360 } })
  test.afterEach(async ({ request }) => {
    await mockPost(request, 'mock-reset')
  })

  test('zero intersections, the whole input clickable, Enter submits', async ({ page, request }) => {
    await seedMockLlm(page)
    await openExample(page)
    await login(page)
    await waitForQuietStats(request)

    const geo = await rects(page)
    expect(geo.edit).not.toBeNull()
    // The composer shares no pixel with the title, the page crumb or the
    // actions, and sits BELOW the action row — the two-row bar's contract.
    expect(overlap(geo.edit, geo.title)).toBe(0)
    expect(overlap(geo.edit, geo.pageName)).toBe(0)
    expect(overlap(geo.edit, geo.actions)).toBe(0)
    expect(geo.edit!.y).toBeGreaterThanOrEqual(geo.actions!.y + geo.actions!.h - 1)
    // The bar still draws at most two honest rows.
    expect(geo.bar!.h).toBeLessThanOrEqual(96)

    // No element covers any band of the input — left, middle and the right
    // half that the icons used to own.
    expect(await inputBlockers(page), 'action icons do not cover the input').toEqual([])
    expect(await focusByTappingRightHalf(page), 'a right-half tap places the caret').toBe(true)

    // And the composer still works end to end.
    await submitEdit(page, request, 'make the cards greener')
  })

  test('with the failure banner up the composer still focuses, types and submits', async ({
    page,
    request
  }) => {
    await seedMockLlm(page)
    await openExample(page)
    await login(page)
    await waitForQuietStats(request)

    // Spend the press budget against a failing provider: the exhausted
    // banner stands while the next draft is written (the reported state).
    await mockPost(request, 'mock-fail', { status: 400, calls: 20, scope: 'live' })
    const before = (await stats(request)).edits
    await page.getByLabel('현재 화면 수정 요청').fill('wider cards')
    await page.getByLabel('현재 화면 수정 요청').press('Enter')
    await expect(page.locator('[role="alert"]')).toContainText('화면을 만들지 못했습니다', {
      timeout: 25_000
    })
    await mockPost(request, 'mock-reset')

    // Banner up: the same tap that works without one focuses the field, the
    // IME path (focus + text insertion) takes text, and Enter submits — the
    // new turn itself clears the banner.
    expect(await focusByTappingRightHalf(page), 'the banner does not steal the tap').toBe(true)
    await page.keyboard.insertText('narrower cards')
    await expect(page.locator('.app-bar-edit input')).toHaveValue('narrower cards')
    await page.keyboard.press('Enter')
    await expect
      .poll(async () => (await stats(request)).edits, { timeout: 20_000 })
      .toBeGreaterThan(before)
    await expect(page.locator('.render-gauge')).toHaveCount(0, { timeout: 20_000 })
    await expect(page.locator('[role="alert"]')).toHaveCount(0, { timeout: 20_000 })
  })
})

test.describe('android 2400x1080 (css 1200x540): stacked bar survives an IME resize', () => {
  const ANDROID_UA =
    'Mozilla/5.0 (Linux; Android 13; SM-G981N) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36'
  test.use({ viewport: { width: 1200, height: 540 }, userAgent: ANDROID_UA, hasTouch: true })

  test('no overlap at rest, and none with the keyboard-height viewport either', async ({ page, request }) => {
    await seedMockLlm(page)
    await openExample(page)
    await login(page)
    await waitForQuietStats(request)

    const check = async (label: string): Promise<void> => {
      const geo = await rects(page)
      expect(geo.edit, label).not.toBeNull()
      expect(overlap(geo.edit, geo.title), label).toBe(0)
      expect(overlap(geo.edit, geo.pageName), label).toBe(0)
      expect(overlap(geo.edit, geo.actions), label).toBe(0)
      expect(await inputBlockers(page), label).toEqual([])
    }
    await check('at rest')
    expect(await focusByTappingRightHalf(page)).toBe(true)

    // IME up: the webview resizes short — still the stacked bar, the field
    // keeps focus for typing, no reflow into the covered single-row layout.
    await page.setViewportSize({ width: 1200, height: 300 })
    await check('keyboard up')
    expect(
      await page.evaluate(() => document.activeElement === document.querySelector('.app-bar-edit input'))
    ).toBe(true)
    await page.keyboard.insertText('ime text')
    await expect(page.locator('.app-bar-edit input')).toHaveValue('ime text')

    // IME back: everything holds as before.
    await page.setViewportSize({ width: 1200, height: 540 })
    await check('keyboard down')
  })
})

test.describe('wide desktop: the bar stays the single-row bar it was', () => {
  test.use({ viewport: { width: 1440, height: 900 } })

  test('one row, the composer centered over the title as designed', async ({ page, request }) => {
    await seedMockLlm(page)
    await openExample(page)
    await login(page)
    await waitForQuietStats(request)
    const geo = await rects(page)
    // The low-viewport stacking does not reach a tall window: the bar keeps
    // its 48px line and the composer keeps riding (absolutely positioned,
    // centered) — the wide-screen look is untouched.
    expect(geo.bar!.h).toBeLessThanOrEqual(49)
    expect(await page.locator('.app-bar-edit').evaluate((el) => getComputedStyle(el).position)).toBe(
      'absolute'
    )
    expect(Math.abs(geo.edit!.x + geo.edit!.w / 2 - 1440 / 2)).toBeLessThanOrEqual(1)
    // Same row as the actions, as always.
    expect(geo.edit!.y).toBeLessThan(geo.actions!.y + geo.actions!.h)
  })
})
