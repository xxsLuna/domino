/* global getComputedStyle, innerHeight */
// Mid-session error overlap probe: fail the login press and measure whether
// the error banner overlaps the page's own content, portrait and landscape.
import { chromium } from '@playwright/test'

const OUT = process.argv[2] || '.'
const browser = await chromium.launch()

const insets = async (page) => {
  await page.evaluate(() => {
    const s = document.documentElement.style
    s.setProperty('--safe-area-inset-top', '48px')
    s.setProperty('--safe-area-inset-bottom', '48px')
    s.setProperty('--safe-area-inset-left', '24px')
    s.setProperty('--safe-area-inset-right', '24px')
  })
}

const run = async (label, viewport) => {
  const ctx = await browser.newContext({ viewport, hasTouch: true })
  await ctx.addInitScript(() => {
    localStorage.clear()
    localStorage.setItem(
      'domino:llm-config',
      JSON.stringify({
        provider: 'chat_completions',
        baseUrl: 'http://127.0.0.1:8790/v1',
        model: 'mock',
        apiKey: 'e2e-key'
      })
    )
    localStorage.setItem('domino:lang', 'ko')
  })
  const page = await ctx.newPage()
  await page.goto('http://localhost:5173/')
  await insets(page)
  await page.getByLabel('domino URL').fill('http://localhost:8790/app.domino')
  await page.getByRole('button', { name: '열기' }).click()
  const consent = page.getByRole('dialog', { name: '이 앱을 열까요?' })
  await consent
    .getByRole('button', { name: '열기' })
    .click()
    .catch(() => undefined)
  await page.getByRole('heading', { name: /Sign in to ExampleCRM/ }).waitFor({ timeout: 20_000 })
  await insets(page)
  // Fail every live turn from now on, then press the page's own Sign in.
  await page.getByLabel('Email').fill('user@mail.com')
  await page.getByLabel('Password').fill('wrongpw1')
  await page.request.post('http://localhost:8790/mock-fail', {
    data: { status: 400, calls: 20, scope: 'live' }
  })
  await page.getByRole('button', { name: 'Sign in' }).click()
  const alert = page.locator('[role="alert"]').first()
  await alert.waitFor({ timeout: 20_000 })
  await page.waitForTimeout(1600)
  const dump = await page.evaluate(() => {
    const r = (el) => {
      const b = el.getBoundingClientRect()
      return [Math.round(b.top), Math.round(b.bottom), Math.round(b.left), Math.round(b.right)]
    }
    const inter = (a, b) => Math.max(0, Math.min(a[1], b[1]) - Math.max(a[0], b[0]))
    const alertEl = document.querySelector('[role="alert"]')
    const aTitle = alertEl.querySelector('h1,h2,h3,strong,[class*=title]') || alertEl
    const grids = [...document.querySelectorAll('.card-grid')].filter((g) => !g.hasAttribute('data-skeleton'))
    let h1 = grids[0]?.querySelector('h1,h2,h3,[data-node="Heading"],[data-node="Text"]') || null
    if (!h1) {
      for (const el of grids[0]?.querySelectorAll('*') || []) {
        if (el.childElementCount === 0 && (el.textContent || '').includes('Sign in to ExampleCRM')) {
          h1 = el
          break
        }
      }
    }
    const centered = document.querySelector('.runtime-body')?.hasAttribute('data-centered')
    const cs = alertEl ? getComputedStyle(alertEl.closest('.runtime-banner') || alertEl) : null
    const bannerCol = document.querySelector('.runtime-banners')
    const bcol = bannerCol ? getComputedStyle(bannerCol) : null
    const body = document.querySelector('.runtime-body')
    return {
      centered,
      colPos: bcol ? `${bcol.position} top:${bcol.top}` : null,
      colRect: bannerCol ? r(bannerCol) : null,
      bodyRect: body ? r(body) : null,
      bodyScrollTop: body ? body.scrollTop : null,
      colKids: bannerCol
        ? [...bannerCol.children].map((el) => {
            const b = el.getBoundingClientRect()
            return {
              cls: String(el.className).slice(0, 24),
              rect: [Math.round(b.top), Math.round(b.bottom)],
              txt: String(el.textContent).slice(0, 36)
            }
          })
        : null,
      alertPos: cs ? `${cs.position} z${cs.zIndex}` : null,
      alert: r(alertEl),
      alertTitle: r(aTitle),
      pageTitle: h1 ? r(h1) : null,
      pageTitleText: h1 ? String(h1.textContent).slice(0, 24) : null,
      overlapY: h1 ? inter(r(aTitle), r(h1)) : null,
      titleInViewport: h1
        ? r(h1)[0] >= 0 && r(h1)[1] <= innerHeight
        : null,
      scrollable: (() => {
        const b = document.querySelector('.runtime-body')
        return b.scrollHeight > b.clientHeight
      })()
    }
  })
  console.log(label, JSON.stringify(dump))
  await page.screenshot({ path: `${OUT}/error-${label}.png` })
  await page.request.post('http://localhost:8790/mock-reset')
  await ctx.close()
}

await run('portrait-390x844', { width: 390, height: 844 })
await run('landscape-800x360', { width: 800, height: 360 })
await browser.close()
