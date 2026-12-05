/* global queueMicrotask, innerHeight */
// Landscape-low modal probe: viewport 844x390 + injected Android insets —
// every dialog's box, to find the 0x0 collapse.
import { chromium } from '@playwright/test'

const browser = await chromium.launch()
// Android WebView UA so react-aria's mobile scroll lock (the touchmove gate) is
// active exactly as on the device, and touch support so swipes are real.
const ctx = await browser.newContext({
  viewport: { width: 844, height: 390 },
  hasTouch: true,
  userAgent:
    'Mozilla/5.0 (Linux; Android 13; SM-G981N) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36'
})
const page = await ctx.newPage()
await page.addInitScript(() => {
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
const injectInsets = async () => {
  await page.evaluate(() => {
    const s = document.documentElement.style
    s.setProperty('--safe-area-inset-top', '48px')
    s.setProperty('--safe-area-inset-bottom', '48px')
    s.setProperty('--safe-area-inset-left', '24px')
    s.setProperty('--safe-area-inset-right', '24px')
  })
}
const boxes = async (label) => {
  const out = await page.evaluate(() => {
    const sel = ['.modal__dialog', '[role="dialog"]', '.modal__body', '.modal__container']
    const seen = new Set()
    const list = []
    for (const s of sel) {
      for (const el of document.querySelectorAll(s)) {
        if (seen.has(el)) continue
        seen.add(el)
        const r = el.getBoundingClientRect()
        list.push({
          cls: String(el.className).slice(0, 28),
          w: Math.round(r.width),
          h: Math.round(r.height),
          y: Math.round(r.y),
          sh: el.scrollHeight,
          st: el.scrollTop
        })
      }
    }
    return list
  })
  console.log(label, JSON.stringify(out))
}

// A real swipe (touch path) through the dialog body, then the body's scrollTop.
const swipeBody = async (label) => {
  const before = await page.evaluate(() => {
    const b = document.querySelector('.modal__body')
    if (!b) return null
    const r = b.getBoundingClientRect()
    return { st: b.scrollTop, x: r.x + r.width / 2, y: r.y + r.height / 2, sh: b.scrollHeight, ch: b.clientHeight }
  })
  if (!before) {
    console.log(label, 'no body')
    return
  }
  const cdp = await page.context().newCDPSession(page)
  await page.evaluate(() => {
    const w = window
    w.__tm = { moves: 0, prevented: 0 }
    document.addEventListener(
      'touchmove',
      (e) => {
        w.__tm.moves += 1
        queueMicrotask(() => {
          if (e.defaultPrevented) w.__tm.prevented += 1
        })
      },
      { capture: true }
    )
  })
  const touch = (type, x, y) =>
    cdp.send('Input.dispatchTouchEvent', {
      type,
      touchPoints: type === 'touchEnd' ? [] : [{ x, y }]
    })
  void touch
  // Chromium's gesture recognizer: the same path an adb swipe drives.
  await cdp.send('Input.synthesizeScrollGesture', {
    x: Math.round(before.x),
    y: Math.round(before.y),
    xDistance: 0,
    yDistance: -160,
    gestureSourceType: 'touch',
    speed: 1200,
    preventFling: true
  })
  await page.waitForTimeout(300)
  await cdp.send('Input.synthesizeScrollGesture', {
    x: Math.round(before.x),
    y: Math.round(before.y),
    xDistance: 0,
    yDistance: -200,
    gestureSourceType: 'touch',
    speed: 1200,
    preventFling: true
  })
  await page.waitForTimeout(300)
  const keyField = await page.evaluate(() => {
    const els = [...document.querySelectorAll('label')].filter((l) =>
      (l.textContent ?? '').includes('API 키')
    )
    for (const l of els) {
      const r = l.getBoundingClientRect()
      if (r.top >= 0 && r.bottom <= innerHeight) return { visible: true, y: Math.round(r.y) }
    }
    return { visible: false, count: els.length }
  })
  console.log(label, 'api-key-field:', JSON.stringify(keyField))
  const target = await page.evaluate(
    (pt) => {
      const el = document.elementFromPoint(pt.x, pt.y)
      return `${el?.tagName}:${el?.className?.toString().slice(0, 30)}`
    },
    { x: before.x, y: before.y }
  )
  const after = await page.evaluate(() => {
    const b = document.querySelector('.modal__body')
    return { st: b?.scrollTop, tm: window.__tm }
  })
  console.log(label, JSON.stringify({ before, after, target, scrolled: after.st > before.st }))
}

await page.goto('http://localhost:5173/')
await injectInsets()
// Settings dialog from home
await page.getByRole('button', { name: '설정', exact: true }).click()
await page.waitForTimeout(500)
await boxes('settings@844x390+insets:')
await page.screenshot({ path: '/private/var/folders/yh/d1cvhbb91n5b3jcyrbxzljtc0000gn/T/opencode/pr-a-evidence/landscape-settings-before.png' })
await swipeBody('settings swipe@844x390+insets:')
await page.screenshot({ path: '/private/var/folders/yh/d1cvhbb91n5b3jcyrbxzljtc0000gn/T/opencode/pr-a-evidence/landscape-settings-after.png' })
await page.keyboard.press('Escape')
await page.waitForTimeout(300)

// consent + runtime flow
await page.getByLabel('domino URL').fill('http://localhost:8790/app.domino')
await page.getByRole('button', { name: '열기' }).click()
const consent = page.getByRole('dialog', { name: '이 앱을 열까요?' })
await consent
  .waitFor({ state: 'visible', timeout: 2_000 })
  .then(() => boxes('consent@844x390+insets:'))
  .catch(() => undefined)
await consent.getByRole('button', { name: '열기' }).click().catch(() => undefined)
await page.getByRole('heading', { name: /Sign in to ExampleCRM/ }).waitFor({ timeout: 20_000 })
await injectInsets()
await boxes('sheet(login form is a page, not modal):')
await page.getByLabel('Email').fill('user@mail.com')
await page.getByLabel('Password').fill('wrongpw1')
await page.getByRole('button', { name: 'Sign in' }).click()
await page.getByRole('heading', { name: 'Dashboard', exact: true }).waitFor({ timeout: 20_000 })
await page.waitForTimeout(1500)
await injectInsets()

// Export chooser
await page.getByRole('button', { name: 'domino 내보내기' }).click()
await page.waitForTimeout(500)
await boxes('export:')
await page.keyboard.press('Escape')
await page.waitForTimeout(300)

// Rebuild AlertDialog
await page.getByRole('button', { name: '처음부터 다시 만들기' }).click()
await page.waitForTimeout(400)
await boxes('rebuild-alert:')
await page.keyboard.press('Escape')
await page.waitForTimeout(300)

// Command palette
await page.keyboard.press('Control+k')
await page.waitForTimeout(400)
await boxes('palette:')
await browser.close()
