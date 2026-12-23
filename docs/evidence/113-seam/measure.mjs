/**
 * #113 seam measurement — settings dialog at 360x800 (touch) and 1024x768.
 *
 * Run from the repo root with the web build served on :5199 and the mock on
 * :8790 (the same servers Playwright uses; `vite preview` reads dist-web from
 * disk, so a rebuild between runs needs no server restart):
 *
 *   node docs/evidence/113-seam/measure.mjs after
 *
 * Writes `out-dir/<label>-<viewport>.png` next to this script (pass a second
 * argument for a different output directory) and the probe JSON to stdout.
 * The before-state rows are from the same build minus the seam CSS.
 */
import { chromium } from '@playwright/test'
import { mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const label = process.argv[2] ?? 'after'
const here = dirname(fileURLToPath(import.meta.url))
const outDir = process.argv[3] ? resolve(process.argv[3]) : here
mkdirSync(outDir, { recursive: true })

const APP = 'http://localhost:8790/app.domino'

const probe = () => {
  const root = document.querySelector('[role="dialog"][aria-label="설정"]')
  const body = root.querySelector('.modal__body')
  const header = root.querySelector('.modal__header')
  const kids = Array.from(body.children)
  const br = body.getBoundingClientRect()
  const tall = kids.find((k) => k.offsetHeight > 44 && k.getBoundingClientRect().top > br.top)
  const r = tall.getBoundingClientRect()
  body.scrollTop += r.top - br.top + r.height / 2
  const bodyTop = body.getBoundingClientRect().top
  const headerBottom = header.getBoundingClientRect().bottom
  const row = kids.find((el) => el.getBoundingClientRect().bottom > bodyTop + 0.5)
  const raw = row.getBoundingClientRect()
  const cs = window.getComputedStyle(body)
  const key = root.querySelector('input[type="password"]')
  const keyCs = window.getComputedStyle(key)
  const keyBefore = key.getBoundingClientRect()
  key.focus()
  const keyAfter = key.getBoundingClientRect()
  return {
    scrollTop: Math.round(body.scrollTop),
    headerBottom: Math.round(headerBottom),
    bodyTop: Math.round(bodyTop),
    clippedRow: {
      label: row.textContent.slice(0, 24),
      rawTop: Math.round(raw.top),
      visibleTop: Math.round(Math.max(raw.top, bodyTop)),
      halfCut: raw.top < bodyTop - 1
    },
    bodyMaskImage: cs.maskImage,
    bodyWebkitMaskImage: cs.webkitMaskImage,
    headerBorderBottom: window.getComputedStyle(header).borderBottomWidth,
    headerPaddingBottom: window.getComputedStyle(header).paddingBottom,
    keyScrollMarginTop: keyCs.scrollMarginTop,
    keyField: {
      topBeforeFocus: Math.round(keyBefore.top),
      topAfterFocus: Math.round(keyAfter.top),
      belowHeaderAfterFocus: keyAfter.top >= headerBottom - 0.5
    }
  }
}

const browser = await chromium.launch()
for (const [name, opts] of [
  ['touch-360x800', { viewport: { width: 360, height: 800 }, hasTouch: true, isMobile: true }],
  // The short-viewport seam path: landscape phone (data-vp-short + media).
  ['landscape-800x360', { viewport: { width: 800, height: 360 }, hasTouch: true, isMobile: true }],
  ['desktop-1024x768', { viewport: { width: 1024, height: 768 } }]
]) {
  const ctx = await browser.newContext(opts)
  const page = await ctx.newPage()
  await page.addInitScript(() => {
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
  await page.goto('http://localhost:5199/')
  await page.getByLabel('domino URL').fill(APP)
  await page.getByRole('button', { name: '열기' }).click()
  const consent = page.getByRole('dialog', { name: '이 앱을 열까요?' })
  await consent
    .waitFor({ state: 'visible', timeout: 5_000 })
    .then(() => consent.getByRole('button', { name: '열기' }).click())
    .catch(() => undefined)
  await page.getByRole('heading', { name: /Sign in to ExampleCRM/ }).waitFor({ timeout: 20_000 })
  await page.getByLabel('Email').fill('user@mail.com')
  await page.getByLabel('Password').fill('wrongpw1')
  await page.getByRole('button', { name: 'Sign in' }).click()
  await page.getByRole('heading', { name: 'Dashboard', exact: true }).waitFor({ timeout: 20_000 })
  if (opts.viewport.width >= 640) {
    // Sidebar (≥1024) and icon rail (≥640) both carry a plain Settings button.
    await page.getByRole('button', { name: '설정', exact: true }).click()
  } else {
    await page.getByRole('button', { name: 'Domino UI 메뉴' }).click()
    await page.getByRole('menuitem', { name: '설정' }).click()
  }
  const dialog = page.getByRole('dialog', { name: '설정' })
  await dialog.locator('.select__trigger').first().waitFor({ timeout: 15_000 })
  const result = await dialog.evaluate(probe)
  await page.screenshot({ path: `${outDir}/${label}-${name}.png` })
  console.log(`### ${label} @ ${name}`)
  console.log(JSON.stringify(result, null, 2))
  await ctx.close()
}
await browser.close()
