/*
 * Standalone failure-behaviour harness for the release-QA scenario (web,
 * mobile viewport 412×915, Android UA, mock LLM):
 *
 *   HANG  — a background pregen build stalls; the press that adopts it must
 *           fall back to a live turn at the build's own deadline. Records the
 *           press→answer latency and whether any user-facing error appeared.
 *   FAIL  — every model request fails; one search press. Records the model
 *           calls the press cost, what the user sees (banner, Retry control),
 *           whether the press retried itself, and whether a user Retry lands.
 *   OK    — the success path: one live press and one instant switch, so the
 *           recovery work can be checked for regressions against the release.
 *
 *   npm run build:web
 *   PORT=8790 node samples/mock-server.mjs &
 *   npx vite preview --config vite.web.config.ts --port 5173 &
 *   node e2e/failure-measure.mjs
 *
 * Run it on the baseline commit and on the fix and diff the printed table.
 * Reads window.__dominoMetrics when present (the counter instrumentation);
 * prints null on builds that predate it.
 *
 * NOTE: the pending-navigation skeleton renders the destination's own header
 * — "answered" therefore means a heading in a NON-skeleton grid with no
 * render gauge in flight (settledOn below).
 */
import { chromium } from '@playwright/test'

const BASE = process.env.BASE ?? 'http://localhost:5173'
const MOCK = process.env.MOCK ?? 'http://127.0.0.1:8790'
const APP = `${MOCK}/app.domino`
const ANDROID_UA =
  'Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36'
const BANNER = '화면을 만들지 못했습니다' // rt.errorTitle (lang pinned to ko)
const RETRY = '다시 시도' // rt.retry

const report = []
const rec = (scenario, metric, value) => {
  report.push({ scenario, metric, value })
  console.log(`${scenario.padEnd(6)} ${metric.padEnd(42)} ${value}`)
}

// Runs in the page: the REAL (non-skeleton) screen's heading, or null.
const realHeading = () => {
  const grids = [...document.querySelectorAll('.runtime-body .card-grid')]
  const real = grids.find((g) => !g.hasAttribute('data-skeleton'))
  return real?.querySelector('h1')?.textContent?.trim() ?? null
}

const browser = await chromium.launch()
const ctx = await browser.newContext({ viewport: { width: 412, height: 915 }, userAgent: ANDROID_UA })
const page = await ctx.newPage()
await page.addInitScript((mock) => {
  localStorage.clear()
  localStorage.setItem(
    'domino:llm-config',
    JSON.stringify({
      provider: 'chat_completions',
      baseUrl: `${mock}/v1`,
      model: 'mock',
      apiKey: 'e2e-key'
    })
  )
  localStorage.setItem('domino:lang', 'ko')
}, MOCK)

const mockPost = (path, data) => page.request.post(`${MOCK}${path}`, { data: data ?? {} })
const stats = async () => await (await page.request.get(`${MOCK}/stats`)).json()
const llmCalls = async () => (await stats()).llm
const settledOn = (title) =>
  page
    .waitForFunction(
      (t) => {
        const grids = [...document.querySelectorAll('.runtime-body .card-grid')]
        const real = grids.find((g) => !g.hasAttribute('data-skeleton'))
        const heading = real?.querySelector('h1')?.textContent?.trim()
        return heading === t && !document.querySelector('.render-gauge')
      },
      title,
      { timeout: 30_000, polling: 250 }
    )
    .then(() => true)
    .catch(() => false)
const quietStats = async (idleMs = 1_500, maxMs = 40_000) => {
  const deadline = Date.now() + maxMs
  let prev = -1
  let since = Date.now()
  for (;;) {
    const now = (await stats()).llm
    if (now !== prev) {
      prev = now
      since = Date.now()
    } else if (Date.now() - since >= idleMs) return now
    if (Date.now() > deadline) return now
    await page.waitForTimeout(250)
  }
}
const metrics = () => page.evaluate(() => window.__dominoMetrics?.() ?? null)
const bannerVisible = () => page.getByText(BANNER).first().isVisible().catch(() => false)

/* --------------------------------- open ---------------------------------- */
// Clear any fault left by an earlier (possibly crashed) run: boot needs a
// clean first model call.
await mockPost('/mock-reset')
await page.goto(BASE)
await page.getByLabel('domino URL').fill(APP)
await page.getByRole('button', { name: '열기' }).click()
const consent = page.getByRole('dialog', { name: '이 앱을 열까요?' })
await consent
  .waitFor({ state: 'visible', timeout: 2_000 })
  .then(() => consent.getByRole('button', { name: '열기' }).click())
  .catch(() => undefined)
await page.getByRole('heading', { name: /Sign in to ExampleCRM/ }).waitFor({ timeout: 20_000 })

/* ------------------------------ HANG phase --------------------------------- */
// Pregen builds stall (scope=pregen only; live turns still answer). After
// login the dashboard lands live; the first two background builds (leads,
// deals) hang; pressing Leads adopts the stalled build and must wait for
// THAT build's deadline, then answer live.

await mockPost('/mock-reset')
await mockPost('/mock-hang', { calls: 2, scope: 'pregen' })
const callsBeforeLogin = await llmCalls()
await page.getByLabel('Email').fill('user@mail.com')
await page.getByLabel('Password').fill('wrongpw1')
await page.getByRole('button', { name: 'Sign in' }).click()
const landed = await settledOn('Dashboard')
rec('HANG', 'login → dashboard (live turns, model calls)', (await llmCalls()) - callsBeforeLogin)
if (!landed) {
  rec('HANG', 'dashboard never settled', 'aborting scenario')
  await browser.close()
  process.exit(1)
}
// Let the background builds reach the mock (they stall there).
await page
  .waitForFunction(
    async (statsUrl) => ((await (await fetch(statsUrl)).json()).hangs ?? 0) >= 1,
    `${MOCK}/stats`,
    { timeout: 10_000, polling: 200 }
  )
  .catch(() => undefined)
await page.waitForTimeout(400)
const tPress = Date.now()
const callsAtPress = await llmCalls()
await page.getByRole('button', { name: /^Leads/ }).click()
let answeredMs = -1
let bannerDuringWait = false
for (;;) {
  if (await settledOn('Leads').catch(() => false)) {
    answeredMs = Date.now() - tPress
    break
  }
  if (await bannerVisible()) bannerDuringWait = true
  if (Date.now() - tPress > 140_000) break
  await page.waitForTimeout(400)
}
rec('HANG', 'adopted press → answer (ms)', answeredMs)
rec('HANG', 'error banner during adoption wait', bannerDuringWait ? 'YES (defect)' : 'none')
rec('HANG', 'model calls after the press', (await llmCalls()) - callsAtPress)
rec('HANG', 'metrics snapshot', JSON.stringify(await metrics()))

/* ------------------------------- FAIL phase -------------------------------- */
// Every model request now fails (400: non-retryable, so the engine's own
// retry does not mask the press-level count). One search press → what happens?

await mockPost('/mock-reset')
await quietStats()
await mockPost('/mock-fail', { status: 400, calls: 20 })
await page.waitForTimeout(1_000)
const callsAtFailPress = await llmCalls()
const headingBefore = await page.evaluate(realHeading)
await page.getByPlaceholder('Search by name or company…').fill(`acme-${Date.now()}`)
await page.keyboard.press('Enter')
const seen = []
const failDeadline = Date.now() + 20_000
let lastChange = Date.now()
let lastCount = callsAtFailPress
while (Date.now() < failDeadline) {
  await page.waitForTimeout(250)
  const now = await llmCalls()
  if (now !== lastCount) {
    lastCount = now
    lastChange = Date.now()
    seen.push(`${now - callsAtFailPress}@${Date.now() - tPress}ms`)
  } else if (seen.length && Date.now() - lastChange > 4_000) break
}
const pressCalls = lastCount - callsAtFailPress
rec('FAIL', 'model calls for one failed press', `${pressCalls} (${seen.join(' ') || 'none'})`)
rec('FAIL', 'failure banner visible', (await bannerVisible()) ? 'yes' : 'no')
rec('FAIL', 'banner text', (await page.getByText(BANNER).first().textContent().catch(() => ''))?.replace(/\s+/g, ' ').trim().slice(0, 120) || 'n/a')
const retryBtn = page.getByRole('button', { name: RETRY, exact: true })
rec('FAIL', 'Retry control visible', (await retryBtn.isVisible().catch(() => false)) ? 'yes' : 'no')
rec('FAIL', 'still on the pressed page (old screen)', (await page.evaluate(realHeading)) === headingBefore ? 'yes' : 'no')
rec('FAIL', 'metrics snapshot after press', JSON.stringify(await metrics()))

// The provider recovers. Does the app retry WITHOUT the user touching anything?
// (The press-retry budget is one: after two failed attempts the Retry control
// is the answer, so 'no third attempt' is the designed end state.)
await mockPost('/mock-reset')
const bannerGoneByItself = await page
  .getByText(BANNER)
  .waitFor({ state: 'hidden', timeout: 12_000 })
  .then(() => true)
  .catch(() => false)
rec('FAIL', 'banner cleared with no user action', bannerGoneByItself ? 'yes' : 'no (Retry control shown)')
if (await bannerVisible()) {
  const tRetry = Date.now()
  await retryBtn.click()
  const retryOk = await page
    .waitForFunction(
      () => !document.querySelector('.render-gauge') && !document.body.innerText.includes('화면을 만들지 못했습니다'),
      null,
      { timeout: 30_000, polling: 250 }
    )
    .then(() => true)
    .catch(() => false)
  rec('FAIL', 'user Retry → failure state cleared (ms)', retryOk ? Date.now() - tRetry : 'never')
} else {
  rec('FAIL', 'user Retry → failure state cleared (ms)', 'n/a (no banner left)')
}
rec('FAIL', 'metrics snapshot after Retry', JSON.stringify(await metrics()))

/* ------------------------------- BLIP phase -------------------------------- */
// The scenario the automatic press retry exists for: the provider blinks for
// exactly one request and recovers. Baseline leaves the user on a failure
// banner until they press Retry; the fix re-runs the press once by itself.

await mockPost('/mock-reset')
await quietStats()
// The failed press's Retry answered with the mock's action screen — go back
// to the real Leads page so the search press below is a fresh, live press.
await page.getByRole('button', { name: /^Leads/ }).click()
if (!(await settledOn('Leads'))) {
  rec('BLIP', 'could not return to Leads', 'aborting scenario')
  await browser.close()
  process.exit(1)
}
await mockPost('/mock-fail', { status: 400, calls: 1, scope: 'live' })
const callsAtBlip = await llmCalls()
await page.getByPlaceholder('Search by name or company…').fill(`blip-${Date.now()}`)
await page.keyboard.press('Enter')
const blipDeadline = Date.now() + 15_000
let blipBanner = false
while (Date.now() < blipDeadline) {
  if (await bannerVisible()) {
    blipBanner = true
    break
  }
  const quiet =
    (await stats()).llm - callsAtBlip >= 1 &&
    (await page.isVisible('.render-gauge').catch(() => false)) === false &&
    (await bannerVisible()) === false
  if (quiet) break
  await page.waitForTimeout(250)
}
// Give a failing press's banner its commit tick before declaring self-heal.
await page.waitForTimeout(2_500)
if (!blipBanner && (await bannerVisible())) blipBanner = true
rec('BLIP', 'blip self-healed with no banner', blipBanner ? 'no (banner shown)' : 'yes')
rec('BLIP', 'model calls for the self-healing press', (await llmCalls()) - callsAtBlip)
rec('BLIP', 'metrics snapshot after blip', JSON.stringify(await metrics()))

/* -------------------------------- OK phase --------------------------------- */
// Success path: a live press still renders and an already-known page still
// switches with zero model calls.

await mockPost('/mock-reset')
await quietStats()
const callsAtNav = await llmCalls()
const tNav = Date.now()
await page.getByRole('button', { name: /^Deals/ }).click()
const dealsOk = await settledOn('Deals')
rec('OK', 'Deals press → rendered (ms, calls)', `${Date.now() - tNav} ms, ${(await llmCalls()) - callsAtNav} calls, ${dealsOk ? 'rendered' : 'NEVER RENDERED'}`)
const callsBack = await llmCalls()
const tBack = Date.now()
await page.getByRole('button', { name: /^Dashboard/ }).click()
const dashOk = await settledOn('Dashboard')
rec('OK', 'Dashboard switch (ms, calls)', `${Date.now() - tBack} ms, ${(await llmCalls()) - callsBack} calls, ${dashOk ? 'rendered' : 'NEVER RENDERED'}`)
rec('OK', 'final metrics snapshot', JSON.stringify(await metrics()))

console.log(`\nJSON ${JSON.stringify(report)}`)
await browser.close()
