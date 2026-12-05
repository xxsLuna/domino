import { expect, test, type CDPSession, type Page } from '@playwright/test'
import { seedMockLlm } from './helpers'

/**
 * The landscape regressions (0.5.4 field report, SM-G981N 2400x1080):
 * with a low viewport and the system bars eating the edges, the overlay's
 * padded box used to collapse — a dialog rendered 0×0, invisible, while its
 * backdrop still ate every tap; and its body was too short to touch-scroll,
 * so the API-key field below the fold was unreachable (setting scrollTop by
 * hand worked — the TOUCH path did not). The dialog must render inside the
 * screen, scroll by real touch gestures, keep the save row reachable, and
 * hand input back to the page the moment it closes.
 *
 * The soft keyboard is the real-world trigger (dvh shrinks with it); a short
 * viewport with the same insets is the same geometry, so the spec pins that.
 * An Android UA arms react-aria's mobile scroll lock exactly as on the device.
 */
const ANDROID_UA =
  'Mozilla/5.0 (Linux; Android 13; SM-G981N) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36'

const injectInsets = async (page: Page): Promise<void> => {
  await page.evaluate(() => {
    const s = document.documentElement.style
    s.setProperty('--safe-area-inset-top', '48px')
    s.setProperty('--safe-area-inset-bottom', '48px')
    s.setProperty('--safe-area-inset-left', '24px')
    s.setProperty('--safe-area-inset-right', '24px')
  })
}

const dialogBox = (page: Page): Promise<{ w: number; h: number } | null> =>
  page.evaluate(() => {
    const el = document.querySelector('.modal__dialog')
    if (!el) return null
    const r = el.getBoundingClientRect()
    return { w: Math.round(r.width), h: Math.round(r.height) }
  })

/** One touch swipe up over the dialog body — the adb-swipe path, not scrollTop. */
const swipeBodyUp = async (
  page: Page,
  cdp: CDPSession,
  distance: number
): Promise<void> => {
  const at = await page.evaluate(() => {
    const b = document.querySelector('.modal__body')
    if (!b) return null
    const r = b.getBoundingClientRect()
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + Math.min(r.height - 4, 12)) }
  })
  expect(at).not.toBeNull()
  await cdp.send('Input.synthesizeScrollGesture', {
    x: at!.x,
    y: at!.y,
    xDistance: 0,
    yDistance: -distance,
    gestureSourceType: 'touch',
    speed: 1200,
    preventFling: true
  })
  await page.waitForTimeout(300)
}

test.describe('landscape 360dp: settings dialog renders, touch-scrolls, dismisses', () => {
  test.use({ viewport: { width: 800, height: 360 }, userAgent: ANDROID_UA, hasTouch: true })

  test('a real card inside the screen, touch-scrollable to the key field, input restored on close', async ({
    page
  }) => {
    await seedMockLlm(page)
    await page.goto('/')
    await injectInsets(page)
    const cdp = await page.context().newCDPSession(page)
    await page.getByRole('button', { name: '설정', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: '설정' })
    await expect(dialog).toBeVisible()
    // Let the enter animation settle before swiping: a touch gesture that
    // lands mid-animation can be swallowed by the recognizer (observed on CI
    // runners — a real user swipes a settled dialog too).
    await page.waitForFunction(() => !document.querySelector('[data-entering="true"]'), undefined, {
      timeout: 5_000
    })
    const box = (await dialogBox(page))!
    // Not 0×0: a real card, capped by the padded box, inside the viewport.
    expect(box.h).toBeGreaterThanOrEqual(140)
    expect(box.w).toBeGreaterThan(200)
    expect(box.h).toBeLessThanOrEqual(360)
    // The scroll region itself is a strip a finger can rest on.
    const bodyH = await page.evaluate(
      () => (document.querySelector('.modal__body') as HTMLElement).clientHeight
    )
    expect(bodyH).toBeGreaterThanOrEqual(48)

    // Touch path: swiping moves the body's scrollTop (staying 0 would mean
    // the gesture was swallowed — the exact field failure). Two allowed
    // attempts: users flick more than once; scrollTop is never set by hand.
    const bodyScrollTop = (): Promise<number> =>
      page.evaluate(() => (document.querySelector('.modal__body') as HTMLElement).scrollTop)
    const stBefore = await bodyScrollTop()
    await swipeBodyUp(page, cdp, 160)
    if ((await bodyScrollTop()) === stBefore) {
      // Busy-runner insurance: the recognizer sometimes needs the main
      // thread to idle before the next gesture registers as a scroll.
      await page.waitForTimeout(500)
      await swipeBodyUp(page, cdp, 160)
    }
    expect(await bodyScrollTop()).toBeGreaterThan(stBefore)

    // The key field is reachable by continuing to swipe — no programmatic
    // scrollTop anywhere. "Reachable" is judged the way the user sees it:
    // an in-page rAF sampler records the field's overlap with the scroll
    // band WHILE the swipe runs; ≥24px seen means the field came into view.
    const swipeAndWatchKey = async (): Promise<{ key: boolean; bottom: boolean }> => {
      const overlap = await Promise.all([
        page.evaluate(
          () =>
            new Promise<number>((res) => {
              const el = document.querySelector('input[placeholder^="sk-"]')
              const band = document.querySelector('.modal__body')
              if (!el || !band) return res(0)
              const t0 = performance.now()
              let best = 0
              const step = (): void => {
                const r = el.getBoundingClientRect()
                const b = band.getBoundingClientRect()
                best = Math.max(best, Math.min(r.bottom, b.bottom) - Math.max(r.top, b.top))
                if (performance.now() - t0 < 1200) requestAnimationFrame(step)
                else res(Math.round(best))
              }
              requestAnimationFrame(step)
            })
        ),
        swipeBodyUp(page, cdp, 80)
      ]).then(([o]) => o)
      const bottom = await page.evaluate(() => {
        const b = document.querySelector('.modal__body') as HTMLElement
        return b.scrollTop + b.clientHeight >= b.scrollHeight - 2
      })
      return { key: overlap >= 24, bottom }
    }
    let sawKey = false
    for (let i = 0; i < 40; i++) {
      const once = await swipeAndWatchKey()
      if (once.key || once.bottom) {
        sawKey = once.key
        break
      }
    }
    expect(sawKey).toBe(true)
    // And the save row is reachable (it is fixed outside the scroll).
    const save = dialog.getByRole('button', { name: '저장' })
    await save.scrollIntoViewIfNeeded()
    await expect(save).toBeInViewport()

    // Close → the page's own controls take input again at once.
    await page.keyboard.press('Escape')
    await expect(dialog).toBeHidden()
    await page.getByRole('button', { name: '설정', exact: true }).click()
    await expect(dialog).toBeVisible()
    await page.keyboard.press('Escape')
  })
})

test.describe('keyboard-cramped viewport: dialog keeps a tappable card', () => {
  test.use({ viewport: { width: 800, height: 180 }, userAgent: ANDROID_UA, hasTouch: true })

  test('dialog visible with insets crowding it; backdrop blocks the page; reopen works', async ({
    page
  }) => {
    await seedMockLlm(page)
    await page.goto('/')
    await injectInsets(page)
    await page.getByRole('button', { name: '설정', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: '설정' })
    await expect(dialog).toBeVisible()
    const box = (await dialogBox(page))!
    expect(box.h).toBeGreaterThanOrEqual(60)
    // The backdrop covers the live viewport: a tap beside the dialog hits the
    // backdrop (dismiss), never the page behind — and the page works after.
    await page.mouse.click(5, 5)
    await page.getByRole('button', { name: '설정', exact: true }).click()
    await expect(dialog).toBeVisible()
  })
})
