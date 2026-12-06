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
import {
  APP_DOMINO,
  dismissConsent,
  login,
  mockPost,
  openExample,
  seedMockLlm,
  stats,
  submitEdit,
  waitForQuietStats
} from './helpers'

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

/** `inputBlockers` that also accepts the composer's OWN wrapper answering a
 *  probe band: in the empty state the composer is legitimately disabled
 *  (there is no page to change yet) and a disabled input is transparent to
 *  hit-testing, so its field wrapper takes the hit in its place. What may
 *  never answer from inside the input's band is anything else — above all
 *  row 1's action icons, the 0.7.0 overlap. */
const composerBlockers = (page: Page): Promise<string[]> =>
  page.evaluate(() => {
    const el = document.querySelector('.app-bar-edit input')
    if (!(el instanceof HTMLInputElement)) return ['no-input']
    const r = el.getBoundingClientRect()
    const out: string[] = []
    for (let x = r.x + 8; x < r.right - 8; x += 40) {
      const hit = document.elementFromPoint(x, r.y + r.height / 2)
      if (hit !== el && !el.closest('.app-bar-edit')?.contains(hit))
        out.push(`${Math.round(x)} -> ${String((hit as HTMLElement)?.className ?? hit?.tagName)}`)
    }
    return out
  })

/** The two-row bar's contract, measured the same way in every screen state:
 *  the composer shares no pixel with the title, the crumb or the actions,
 *  sits below the action row, and the bar draws at most two honest rows. */
const expectStackedBarClear = async (page: Page, label: string): Promise<void> => {
  const geo = await rects(page)
  expect(geo.edit, label).not.toBeNull()
  expect(overlap(geo.edit, geo.title), `${label}: composer over the title`).toBe(0)
  expect(overlap(geo.edit, geo.pageName), `${label}: composer over the page crumb`).toBe(0)
  expect(overlap(geo.edit, geo.actions), `${label}: composer over the actions`).toBe(0)
  expect(geo.edit!.y).toBeGreaterThanOrEqual(geo.actions!.y + geo.actions!.h - 1)
  expect(geo.bar!.h).toBeLessThanOrEqual(96)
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

/* The 0.7.1 field report saw the overlap FIRST on a page that had not
 * rendered yet — and the tests above only ever measured the finished
 * dashboard. Stacking is a viewport contract, so it must hold in every
 * screen state: the blank first render (nothing but the LoadingScreen
 * under a stalled boot render), a turn mid-stream with the gauge up, and
 * the failure banner standing. Measured 800x360 and 1200x540: every pair
 * of rects intersects at 0 px² and the input's band answers only to the
 * composer, empty, loading or failing. */
for (const [width, height] of [
  [800, 360],
  [1200, 540]
] as const) {
  test.describe(`empty / loading / error ${width}x${height}: the stacked bar does not care what is on screen`, () => {
    test.use({ viewport: { width, height } })
    test.afterEach(async ({ request }) => {
      await mockPost(request, 'mock-reset')
    })

    test('empty: a stalled first render leaves the bar stacked, and the composer wakes with the first page', async ({
      page,
      request
    }) => {
      await seedMockLlm(page)
      // The boot render stalls (mock-hang): the app sits exactly as the
      // report saw it — bar up, body blank (LoadingScreen), no page ever
      // drawn, the action row at its widest (spinner + status + stop).
      await mockPost(request, 'mock-hang', { calls: 1, scope: 'all' })
      await page.goto('/')
      await page.getByLabel('domino URL').fill(APP_DOMINO)
      await page.getByRole('button', { name: '열기' }).click()
      await dismissConsent(page)
      await expect(page.locator('.app-bar')).toBeVisible()
      await expect(page.locator('.render-gauge')).toBeVisible()
      await expect(page.locator('[aria-busy="true"]')).toBeVisible()

      await expectStackedBarClear(page, 'blank first render')
      const geo = await rects(page)
      expect(geo.pageName, 'a blank bar carries no page crumb').toBeNull()
      expect(await composerBlockers(page), 'nothing covers the input in the blank state').toEqual([])
      // With no page there is nothing to change: the composer is disabled,
      // and a right-half tap must still be inert-to-the-composer — it may
      // not fire an action (a tap that opened an icon was half of 0.7.0).
      expect(await page.locator('.app-bar-edit input').isDisabled()).toBe(true)
      const box = await page.locator('.app-bar-edit input').boundingBox()
      expect(box).not.toBeNull()
      await page.mouse.click(box!.x + box!.width * 0.75, box!.y + box!.height / 2)
      expect(await page.getByRole('dialog').count(), 'the tap opened no dialog').toBe(0)
      expect(await page.locator('[role="alert"]').count(), 'the tap raised no error').toBe(0)
      expect(await page.locator('.card-grid').count(), 'the tap rendered no page').toBe(0)

      // Let the first page through (the stalled call dies with the reload):
      // once a page exists the same right-half tap places the caret.
      await openExample(page)
      expect(await focusByTappingRightHalf(page), 'the live composer focuses on a right-half tap').toBe(
        true
      )
      expect(await composerBlockers(page)).toEqual([])
      await expectStackedBarClear(page, 'first page up')
    })

    test('loading: mid-stream, with the gauge up and the stop button wide, the rows stay clear', async ({
      page,
      request
    }) => {
      await seedMockLlm(page)
      await openExample(page)
      await login(page)
      await waitForQuietStats(request)
      // A real edit turn stretched to a few seconds of visible streaming.
      await mockPost(request, 'mock-sparse', { calls: 1, chunks: 40, gapMs: 150, rows: 8, pad: 0 })
      await page.getByLabel('현재 화면 수정 요청').fill('wider cards')
      await page.getByLabel('현재 화면 수정 요청').press('Enter')
      await expect(page.locator('.render-gauge')).toBeVisible()
      // The streaming state itself: spinner + status + stop make row 1 as
      // wide as it ever gets — the exact row the centered box used to hit.
      await expect(page.locator('.app-bar-actions .turn-cancel')).toBeVisible()

      await expectStackedBarClear(page, 'mid-stream')
      expect(await composerBlockers(page), 'the status line and stop never reach row 2').toEqual([])
      expect(await focusByTappingRightHalf(page), 'a streaming bar does not steal the tap').toBe(true)
      await expect(page.locator('.render-gauge')).toHaveCount(0, { timeout: 30_000 })
    })

    test('error: the failure banner changes nothing about the rows', async ({ page, request }) => {
      await seedMockLlm(page)
      await openExample(page)
      await login(page)
      await waitForQuietStats(request)
      await mockPost(request, 'mock-fail', { status: 400, calls: 20, scope: 'live' })
      await page.getByLabel('현재 화면 수정 요청').fill('wider cards')
      await page.getByLabel('현재 화면 수정 요청').press('Enter')
      await expect(page.locator('[role="alert"]')).toContainText('화면을 만들지 못했습니다', {
        timeout: 25_000
      })

      await expectStackedBarClear(page, 'failure banner up')
      expect(await composerBlockers(page), 'the banner leaves the input alone').toEqual([])
      expect(await focusByTappingRightHalf(page), 'the banner does not steal the tap').toBe(true)
    })
  })
}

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
