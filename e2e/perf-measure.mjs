/*
 * Standalone keystroke-cost harness for the PerfGrid fixture (the mock
 * server's /perf.domino: one state-bound field over a 200-row table).
 * Same method as the release QA — PerformanceObserver('longtask') plus an
 * rAF timing sample — on the BUILT web bundle, plus a threshold-free CDP
 * TaskDuration sample (the QA's long task sits right at the 50 ms cliff).
 *
 *   npm run build:web
 *   PORT=8790 node samples/mock-server.mjs &
 *   npx vite preview --config vite.web.config.ts --port 5173 &
 *   node e2e/perf-measure.mjs
 *
 * Prints: page mount (open click → 200 rows on screen), the main-thread cost
 * of each of 12 keystrokes (task ms, long task, dropped frames) and the
 * key→paint lag, and the scroll frame p95. ~20s per run.
 */
import { chromium } from '@playwright/test'

const BASE = process.env.BASE ?? 'http://localhost:5173'
const APP = process.env.APP ?? 'http://localhost:8790/perf.domino'

const median = (xs) => {
  if (xs.length === 0) return NaN
  const s = [...xs].sort((a, b) => a - b)
  return s[Math.floor(s.length / 2)]
}
const p95 = (xs) => {
  if (xs.length === 0) return NaN
  const s = [...xs].sort((a, b) => a - b)
  return s[Math.min(s.length - 1, Math.floor(s.length * 0.95))]
}

const browser = await chromium.launch()
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })

// CDP cumulative metrics: the honest per-window main-thread cost, with no
// reporting threshold (a 45 ms keystroke stall is the defect too).
const cdp = await page.context().newCDPSession(page)
await cdp.send('Performance.enable')
const taskMs = async () => {
  const { metrics } = await cdp.send('Performance.getMetrics')
  const m = Object.fromEntries(metrics.map((x) => [x.name, x.value]))
  return (m.TaskDuration ?? 0) * 1000
}

// Observe before any script runs: long tasks from mount on, frame pacing
// from the first frame, and a key→second-frame lag sample per keystroke.
await page.addInitScript(() => {
  localStorage.setItem('domino:lang', 'en') // fixture screens are English: no lang-offer banner
  if (!window.__long) {
    window.__long = []
    window.__lag = []
    window.__frames = []
    window.__loaf = []
    new PerformanceObserver((list) => {
      for (const e of list.getEntries())
        window.__long.push({ start: Math.round(e.startTime), dur: Math.round(e.duration) })
    }).observe({ entryTypes: ['longtask'] })
    // LoAF gives the frame's real script cost even below the 50 ms long-task
    // threshold — the number under the threshold is what the defect hides in.
    try {
      new PerformanceObserver((list) => {
        for (const e of list.getEntries())
          window.__loaf.push({
            start: Math.round(e.startTime),
            dur: Math.round(e.duration),
            block: Math.round(e.blockingDuration)
          })
      }).observe({ type: 'long-animation-frame', buffered: false })
    } catch {
      /* older engine: long tasks only */
    }
    let last = performance.now()
    const tick = (t) => {
      window.__frames.push(Math.round(t - last))
      last = t
      requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)
    window.addEventListener(
      'keydown',
      (e) => {
        if (!e.target || !e.target.matches('input')) return
        const t0 = performance.now()
        requestAnimationFrame(() =>
          requestAnimationFrame(() => window.__lag.push(Math.round(performance.now() - t0)))
        )
      },
      true
    )
  }
})

await page.goto(BASE)
await page.getByLabel('domino URL').fill(APP)
const openClick = Date.now()
await page.getByRole('button', { name: 'Open' }).click()
const consent = page.getByRole('dialog', { name: 'Open this app?' })
await consent
  .waitFor({ state: 'visible', timeout: 2_000 })
  .then(() => consent.getByRole('button', { name: 'Open' }).click())
  .catch(() => undefined)
await page
  .waitForFunction(() => document.querySelectorAll('table tbody tr').length >= 200, null, {
    timeout: 20_000
  })
  .then(() => undefined)
  .catch(() => {
    console.error('the 200-row table never rendered')
    process.exit(1)
  })
const mountMs = Date.now() - openClick
await page.waitForTimeout(1_500) // let boot settles (fetches, saves) finish
await page.evaluate(() => {
  window.__long = []
  window.__loaf = []
})

/* ---------------------------- keystroke cost ----------------------------- */

await page.getByLabel('Note').click()
// QA measured ~52 ms long tasks per keystroke on their hardware; on this
// machine the same work lands under the long-task cliff. THROTTLE=n applies
// a uniform CPU slowdown (CDP) so the stall is measurable as long tasks —
// the before/after delta is what matters, not the absolute ms.
const THROTTLE = Number(process.env.THROTTLE ?? 1)
if (THROTTLE > 1) await cdp.send('Emulation.setCPUThrottlingRate', { rate: THROTTLE })
// Calibration: run the same sampling sequence with NO keypress to price the
// observer/CDP floor; keystroke samples subtract it.
const idle = []
for (let i = 0; i < 4; i++) {
  await page.evaluate(() => {
    window.__long = []
    window.__loaf = []
    window.__lag = []
    window.__n = 0
    window.__t0 = performance.now()
    const tick = () => {
      window.__n++
      window.__rafk = requestAnimationFrame(tick)
    }
    if (window.__rafk) cancelAnimationFrame(window.__rafk)
    window.__rafk = requestAnimationFrame(tick)
  })
  const b = await taskMs()
  await page.waitForTimeout(900)
  const a = await taskMs()
  idle.push(Math.round(a - b))
}
const idleFloor = median(idle)
const keystrokes = []
for (const ch of 'abcdefghijkl') {
  await page.evaluate(() => {
    window.__long = []
    window.__loaf = []
    window.__lag = []
    // Frame counter for this sample: at 60 fps a 900 ms window expects ~54
    // frames; every dropped frame is a main-thread stall, sub-threshold or not.
    window.__n = 0
    window.__t0 = performance.now()
    const tick = () => {
      window.__n++
      window.__rafk = requestAnimationFrame(tick)
    }
    if (window.__rafk) cancelAnimationFrame(window.__rafk)
    window.__rafk = requestAnimationFrame(tick)
  })
  const taskBefore = await taskMs()
  await page.keyboard.press(ch)
  await page.waitForTimeout(900) // past the 250 ms field debounce
  const taskAfter = await taskMs()
  const s = await page.evaluate(() => ({
    long: window.__long.map((x) => x.dur),
    loaf: window.__loaf.map((x) => x.dur),
    frames: window.__n,
    span: performance.now() - window.__t0,
    lag: window.__lag
  }))
  keystrokes.push({
    ch,
    task: Math.round(taskAfter - taskBefore),
    long: s.long.length ? Math.max(...s.long) : 0,
    loaf: s.loaf.length ? Math.max(...s.loaf) : 0,
    dropped: Math.max(0, Math.round(s.span / (1000 / 60)) - s.frames),
    lag: median(s.lag)
  })
}
const typed = await page.getByLabel('Note').inputValue()
if (typed !== 'abcdefghijkl') {
  console.error(`typed value lost/changed: got "${typed}"`)
  process.exit(1)
}
if (THROTTLE > 1) await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 })

/* ----------------------------- scroll p95 --------------------------------- */

await page.evaluate(() => {
  window.__frames = []
})
await page.mouse.move(720, 600)
for (let i = 0; i < 30; i++) {
  await page.mouse.wheel(0, 260)
  await page.waitForTimeout(70)
}
const frames = await page.evaluate(() => window.__frames.slice(5))
const scrollLong = await page.evaluate(() => window.__long.map((x) => x.dur))

/* ------------------------------- report ---------------------------------- */

const tasks = keystrokes.map((k) => k.task)
const longs = keystrokes.map((k) => k.long)
const loafs = keystrokes.map((k) => k.loaf)
const drops = keystrokes.map((k) => k.dropped)
const lags = keystrokes.map((k) => k.lag)
console.log('\nPerfGrid — 200-row table + one state-bound field (built web bundle)')
console.log(`mount (open click → 200 rows):        ${mountMs} ms`)
console.log(
  `keystroke main-thread work (CDP, ${THROTTLE}x cpu): median ${median(tasks)} ms (idle floor ${idleFloor} → net ${median(tasks) - idleFloor} ms), max ${Math.max(...tasks)} ms, samples ${tasks.join(',')}`
)
console.log(
  `keystroke long task (>50 ms):           median ${median(longs)} ms, max ${Math.max(...longs)} ms, samples ${longs.join(',')}`
)
console.log(
  `keystroke long frame (LoAF):            median ${median(loafs)} ms, max ${Math.max(...loafs)} ms, samples ${loafs.join(',')}`
)
console.log(
  `keystroke dropped frames (of ~54):      median ${median(drops)}, max ${Math.max(...drops)}, samples ${drops.join(',')}`
)
console.log(`key→paint lag (2 rAF):                median ${median(lags)} ms, max ${Math.max(...lags)} ms`)
console.log(`scroll frame p95 (30 wheel steps):    ${p95(frames)} ms (median ${median(frames)} ms)`)
console.log(`scroll long tasks:                    ${scrollLong.length ? scrollLong.join(',') : 'none'}`)
await browser.close()
