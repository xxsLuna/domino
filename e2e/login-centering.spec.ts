import { expect, test } from '@playwright/test'
import { mockPost, openExample, pageCentering, seedMockLlm } from './helpers'

test.describe('login vertical centering', () => {
  test.use({ viewport: { width: 1280, height: 720 } })

  test('stays centered when an in-flow Alert appears (desktop)', async ({ page }) => {
    await seedMockLlm(page)
    await openExample(page)
    // Set aside the language-offer banner: it takes a flow row too.
    const offer = page.locator('.runtime-banner')
    if (await offer.first().isVisible().catch(() => false)) {
      await offer.first().getByRole('button', { name: '닫기' }).click()
      await expect(offer).toHaveCount(0)
    }

    const before = await pageCentering(page)
    expect(Math.abs(before.body - before.grid)).toBeLessThanOrEqual(2)

    // The mock renders its login-failed spec (Alert + form) for this request.
    // (This text is routed by an earlier mock branch, so there is no edit
    // counter to wait on — wait for the Alert itself.)
    await page.getByLabel('현재 화면 수정 요청').fill('Login attempt FAILED')
    await page.getByLabel('현재 화면 수정 요청').press('Enter')

    const alert = page.locator('[data-node="Alert"]')
    await expect(alert).toBeVisible({ timeout: 20_000 })
    const geom = await alert.evaluate((el) => {
      const a = el.getBoundingClientRect()
      const title = [...document.querySelectorAll('.card-grid *')].find(
        (n) => n.childElementCount === 0 && (n.textContent || '').includes('Sign in to ExampleCRM')
      )
      const t = title?.getBoundingClientRect()
      const overlapY = t ? Math.max(0, Math.min(a.bottom, t.bottom) - Math.max(a.top, t.top)) : -1
      return {
        position: getComputedStyle(el).position,
        top: Math.round(a.top),
        overlapWithFormTitle: Math.round(overlapY)
      }
    })
    // The Alert joins the flow (never floats over the page) and the form
    // title keeps its own space: zero rect overlap.
    expect(geom.position).toBe('static')
    expect(geom.overlapWithFormTitle).toBe(0)

    const after = await pageCentering(page)
    // Same screen, still centered — or, when Alert + form together outgrow the
    // viewport, the card block fills it edge to edge (flow start, scrollable)
    // instead of pretending a center it cannot hold.
    expect(after.body).toBe(before.body)
    const covers = await page.evaluate(() => {
      const b = document.querySelector('.runtime-body')!.getBoundingClientRect()
      const g = document.querySelector('.card-grid')!.getBoundingClientRect()
      return g.top <= b.top + 2 && g.bottom >= b.bottom - 2
    })
    expect(Math.abs(after.body - after.grid) <= 2 || covers).toBe(true)
  })

  test.describe('phone width', () => {
    test.use({ viewport: { width: 360, height: 780 } })

    test('login card sits in the vertical middle', async ({ page }) => {
      await seedMockLlm(page)
      await openExample(page)
      // The language-offer banner takes its flow row; put it away first so
      // the plain login page is measured.
      const offer = page.locator('.runtime-banner')
      if (await offer.first().isVisible().catch(() => false)) {
        await offer.first().getByRole('button', { name: '닫기' }).click()
        await expect(offer).toHaveCount(0)
      }
      await expect(page.locator('.runtime-body')).toHaveAttribute('data-centered', 'true')
      const c = await pageCentering(page)
      expect(Math.abs(c.body - c.grid)).toBeLessThanOrEqual(2)
    })
  })

  test.describe('low (landscape) height', () => {
    test.use({ viewport: { width: 800, height: 360 } })

    // The field report (0.5.4): the error banner floated OVER the centered
    // page — its title painted across the page's own title — and on a
    // landscape-height screen the centered overflow stranded the title above
    // the scroll origin. The banner now joins the flow: it pushes the page
    // (zero rect overlap), everything stays reachable by scrolling, and
    // closing hands input straight back to the page.
    test('a mid-session error pushes the page: zero overlap, reachable, closes', async ({
      page,
      request
    }) => {
      await seedMockLlm(page)
      await openExample(page)
      await page.getByLabel('Email').fill('user@mail.com')
      await page.getByLabel('Password').fill('wrongpw1')
      await mockPost(request, 'mock-fail', { status: 400, calls: 20, scope: 'live' })
      await page.getByRole('button', { name: 'Sign in' }).click()
      const banner = page.locator('.runtime-banner', { hasText: '화면을 만들지 못했습니다' })
      await expect(banner).toBeVisible({ timeout: 20_000 })

      const geom = await page.evaluate(() => {
        const rect = (el: Element): [number, number] => {
          const r = el.getBoundingClientRect()
          return [r.top, r.bottom]
        }
        const banners = [...document.querySelectorAll('.runtime-banner')]
        const title = [...document.querySelectorAll('.card-grid *')].find(
          (n) =>
            n.childElementCount === 0 && (n.textContent || '').includes('Sign in to ExampleCRM')
        )!
        const t = rect(title)
        const overlaps = banners.map((b) => {
          const r = rect(b)
          return Math.max(0, Math.min(r[1], t[1]) - Math.max(r[0], t[0]))
        })
        return { overlaps, bannerCount: banners.length }
      })
      expect(geom.bannerCount).toBeGreaterThanOrEqual(1)
      // Zero overlap with the page's own title — every banner.
      expect(Math.max(...geom.overlaps)).toBe(0)
      // Nothing hides: the page title is reachable by scrolling.
      await page.getByText('Sign in to ExampleCRM').scrollIntoViewIfNeeded()
      await expect(page.getByText('Sign in to ExampleCRM')).toBeInViewport()

      // Close the error banner → the page takes input again at once (no ghost
      // layer): the email field focuses on a plain click.
      await banner.getByRole('button', { name: '닫기' }).click()
      await expect(banner).toBeHidden()
      await page.getByLabel('Email').click()
      await expect(page.getByLabel('Email')).toBeFocused()
    })

    test.afterEach(async ({ request }) => {
      await mockPost(request, 'mock-reset')
    })
  })
})
