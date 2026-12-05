/* global getComputedStyle */
// PR-A evidence probe (self-contained). Usage: node e2e/pr-a-probe.mjs <outdir> [stage]
// Expects web preview on :5173 and mock server on :8790.
import { mkdirSync, writeFileSync } from 'node:fs'
import { chromium } from '@playwright/test'

const outdir = process.argv[2] ?? 'e2e/pr-a-evidence'
mkdirSync(outdir, { recursive: true })
const log = []
const note = (s) => {
  log.push(s)
  console.log(s)
}
const at = (name) => `${outdir}/${name}.png`

const seed = async (page) => {
  await page.addInitScript(() => {
    if (!localStorage.getItem('domino:llm-config')) {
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
    }
  })
}

const openExample = async (page) => {
  await page.goto('http://localhost:5173/')
  await page.getByLabel('domino URL').fill('http://localhost:8790/app.domino')
  await page.getByRole('button', { name: '열기' }).click()
  const dialog = page.getByRole('dialog', { name: '이 앱을 열까요?' })
  await dialog
    .waitFor({ state: 'visible', timeout: 2_000 })
    .then(() => dialog.getByRole('button', { name: '열기' }).click())
    .catch(() => undefined)
  await page
    .getByRole('heading', { name: /Sign in to ExampleCRM/ })
    .waitFor({ timeout: 20_000 })
}

const login = async (page) => {
  await page.getByLabel('Email').fill('user@mail.com')
  await page.getByLabel('Password').fill('wrongpw1')
  await page.getByRole('button', { name: 'Sign in' }).click()
  await page
    .getByRole('heading', { name: 'Dashboard', exact: true })
    .waitFor({ timeout: 20_000 })
  await page.waitForFunction(
    () => !document.querySelector('.render-gauge'),
    undefined,
    { timeout: 20_000 }
  )
}

const visibleBarState = () => {
  const bar = document.querySelector('.app-bar')
  const vis = (el) => {
    const s = getComputedStyle(el)
    const r = el.getBoundingClientRect()
    return s.display !== 'none' && s.visibility !== 'hidden' && r.width > 0
  }
  if (!bar) return { appBar: 'absent' }
  return {
    appBar: vis(bar) ? 'visible' : 'hidden-by-css',
    actions: [...bar.querySelectorAll('button')]
      .map((b) => `${b.getAttribute('aria-label')}:${vis(b) ? 'V' : 'H'}`)
  }
}

const browser = await chromium.launch()

// ------------------------------ phone 390px ------------------------------
{
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } })
  const page = await ctx.newPage()
  await seed(page)
  await openExample(page)
  await login(page)

  await page.screenshot({ path: at('390-01-topbar') })
  note(`390px bar state: ${JSON.stringify(await page.evaluate(visibleBarState))}`)
  const handleVisible = await page.locator('.runtime-handle').isVisible().catch(() => false)
  note(`edge handle visible at 390px: ${handleVisible}`)
  const overflowCount = await page.getByRole('button', { name: '더보기 메뉴' }).count()
  note(`overflow button count: ${overflowCount}`)

  // Overflow menu — open by click, dump items
  try {
    const btn = page.getByRole('button', { name: '더보기 메뉴' }).first()
    await btn.click()
    await page.waitForTimeout(350)
    await page.screenshot({ path: at('390-02-overflow-open') })
    const items = await page.getByRole('menuitem').allTextContents()
    note(`overflow items: ${JSON.stringify(items)}`)

    // keyboard scenario: Escape closes + focus returns to trigger
    await page.keyboard.press('Escape')
    await page.waitForTimeout(250)
    note(
      `focus after Escape: ${JSON.stringify(
        await page.evaluate(() => document.activeElement?.getAttribute('aria-label'))
      )}`
    )
    // reopen with keyboard (Enter), arrow to Export, screenshot, Enter runs it
    await page.keyboard.press('Enter')
    await page.waitForTimeout(250)
    const openFocus = await page.evaluate(() => document.activeElement?.textContent?.trim()?.slice(0, 16))
    note(`menu open via Enter, focused item: ${JSON.stringify(openFocus)}`)
    await page.keyboard.press('ArrowDown')
    await page.keyboard.press('Enter')
    await page.waitForTimeout(600)
    await page.screenshot({ path: at('390-03-export-sheet') })
    note(`export overlay open via keyboard: ${await page.getByText('무엇을 포함해서 내보낼지').isVisible().catch(() => false)}`)
    await page.keyboard.press('Escape')
    await page.waitForTimeout(300)

    // history via keyboard
    await page.getByRole('button', { name: '더보기 메뉴' }).focus()
    await page.keyboard.press(' ')
    await page.waitForTimeout(250)
    await page.getByRole('menuitem', { name: '화면 히스토리' }).click()
    await page.waitForTimeout(450)
  } catch (e) {
    note(`overflow probe failed: ${e.message.split('\n')[0]}`)
  }

  // history drawer state + a11y dump + keyboard scenario
  try {
    const panel = page.locator('.history-panel.is-open')
    await panel.waitFor({ state: 'visible', timeout: 4_000 })
    await page.screenshot({ path: at('390-04-drawer-open') })
    const dump = await page.evaluate(() => {
      const p = document.querySelector('.history-panel')
      const lb = p?.getAttribute('aria-labelledby')
      return {
        role: p?.getAttribute('role') ?? null,
        modal: p?.getAttribute('aria-modal') ?? null,
        labelledby: lb ?? null,
        titleText: lb ? document.getElementById(lb)?.textContent ?? null : null,
        scrimPresent: Boolean(document.querySelector('.history-scrim')),
        bodyOverflow: getComputedStyle(document.body).overflow,
        focusInside: Boolean(document.activeElement?.closest('.history-panel')),
        focusFirst: `${document.activeElement?.tagName}:${document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.className?.slice(0, 30)}`
      }
    })
    note(`drawer DOM dump (390): ${JSON.stringify(dump)}`)
    const seq = []
    for (let i = 0; i < 6; i++) {
      seq.push(
        await page.evaluate(() => {
          const a = document.activeElement
          return `${a?.tagName}:${(a?.getAttribute('aria-label') ?? a?.className ?? '').slice(0, 24)}:${a?.closest('.history-panel') ? 'inDrawer' : 'OUT'}`
        })
      )
      await page.keyboard.press('Tab')
      await page.waitForTimeout(90)
    }
    note(`Tab cycle log: ${JSON.stringify(seq)}`)
    await page.keyboard.press('Escape')
    await page.waitForTimeout(350)
    note(
      `after Escape: ${JSON.stringify(
        await page.evaluate(() => ({
          open: Boolean(document.querySelector('.history-panel.is-open')),
          focus: `${document.activeElement?.tagName}:${document.activeElement?.getAttribute('aria-label')}`
        }))
      )}`
    )
  } catch (e) {
    note(`drawer probe failed: ${e.message.split('\n')[0]}`)
  }

  // export + inspect reachable from overflow (tap path)
  try {
    await page.getByRole('button', { name: '더보기 메뉴' }).click()
    await page.waitForTimeout(300)
    await page.getByRole('menuitem', { name: 'domino 내보내기' }).click()
    await page.waitForTimeout(600)
    const ok = await page.getByText('무엇을 포함해서 내보낼지').isVisible().catch(() => false)
    await page.screenshot({ path: at('390-03-export-sheet') })
    note(`tap overflow export -> chooser shown: ${ok}`)
    await page.keyboard.press('Escape')
    await page.waitForTimeout(300)
  } catch (e) {
    note(`tap overflow export failed: ${e.message.split('\n')[0]}`)
  }
  try {
    await page.getByRole('button', { name: '더보기 메뉴' }).click()
    await page.waitForTimeout(300)
    await page.getByRole('menuitem', { name: /구조 보기/ }).click()
    await page.waitForTimeout(600)
    const ok = await page.locator('.inspect-card').first().isVisible().catch(() => false)
    await page.screenshot({ path: at('390-05-inspect-open') })
    note(`tap overflow structure view -> inspect cards shown: ${ok}`)
    await page.getByRole('button', { name: '더보기 메뉴' }).click()
    await page.waitForTimeout(300)
    await page.getByRole('menuitem', { name: /앱처럼 보기/ }).click()
    await page.waitForTimeout(300)
  } catch (e) {
    note(`tap overflow structure view failed: ${e.message.split('\n')[0]}`)
  }
  await ctx.close()
}

// ------------------------------ desktop 1280px ------------------------------
{
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } })
  const page = await ctx.newPage()
  await seed(page)
  await openExample(page)
  await login(page)
  await page.screenshot({ path: at('1280-01-topbar') })
  note(`1280px overflow button count (must be 0): ${await page.getByRole('button', { name: '더보기 메뉴' }).count()}`)
  note(`1280 bar state: ${JSON.stringify(await page.evaluate(visibleBarState))}`)
  await page.getByRole('button', { name: '화면 히스토리' }).click()
  await page.waitForTimeout(400)
  await page.screenshot({ path: at('1280-02-drawer-open') })
  const dump = await page.evaluate(() => {
    const p = document.querySelector('.history-panel')
    const lb = p?.getAttribute('aria-labelledby')
    return {
      role: p?.getAttribute('role') ?? null,
      modal: p?.getAttribute('aria-modal') ?? null,
      labelledby: lb ?? null,
      titleText: lb ? document.getElementById(lb)?.textContent ?? null : null
    }
  })
  note(`drawer DOM dump (1280): ${JSON.stringify(dump)}`)
  await ctx.close()
}

await browser.close()
writeFileSync(`${outdir}/probe-log.txt`, log.join('\n') + '\n')
console.log(`\nOK -> ${outdir}`)
