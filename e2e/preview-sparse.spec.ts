import { expect, test } from '@playwright/test'
import { mockPost, openExample, seedMockLlm, waitForQuietStats } from './helpers'

/**
 * The Galaxy S23 defect, reproduced in the browser: a real provider streamed
 * the render_ui arguments as ~11 large chunks over ~34 s, and the model wrote
 * the spec in its own key order (pages before `page`, layout before the
 * page's id, props before grid) with a table big enough to reach tens of KB.
 * Every prefix until nearly the last byte was rejected as an invalid spec,
 * so the user watched a status pill for half a minute and then the finished
 * page in one swap. The mock replays that exact shape (/mock-sparse); the
 * check is what a person sees mid-turn: the page's text and cells must grow
 * WHILE it streams, not arrive in one piece at the end.
 */

interface Sample {
  t: number
  len: number
  nodes: number
  gauge: boolean
  /** The live status line — carries the growing received-size while args stream. */
  status: string
}

/** The status slot: app-bar line on wide screens, floating pill on phones. */
const STATUS_SELS = ['.status-text', '.turn-status']

test.describe('sparse-chunk streaming preview', () => {
  test.beforeEach(async ({ page }) => {
    seedMockLlm(page)
  })

  test.afterEach(async ({ request }) => {
    await mockPost(request, 'mock-reset')
  })

  test('a render_ui streamed in 11 large bursts assembles on screen while it arrives', async ({
    page,
    request
  }) => {
    test.setTimeout(120_000)
    await openExample(page) // the login screen itself streams the usual way

    // Arm the provider emulation: one live render_ui, 11 bursts of a ~20 KB
    // model-ordered spec, 1.5 s apart (the phone's 3 s cadence halved so the
    // suite still fits its budget).
    await mockPost(request, 'mock-sparse', { calls: 1, chunks: 11, gapMs: 1500, rows: 220 })
    await page.getByLabel('Email').fill('user@mail.com')
    await page.getByLabel('Password').fill('wrongpw1')
    await page.getByRole('button', { name: 'Sign in' }).click()

    const samples: Sample[] = await page.evaluate(async (selKeys: string[]) => {
      const readStatus = (): string => {
        for (const sel of selKeys) {
          const txt = document.querySelector(sel)?.textContent ?? ''
          if (txt.trim()) return txt.trim()
        }
        return ''
      }
      const rows: Sample[] = []
      const t0 = performance.now()
      await new Promise<void>((resolve) => {
        let sawGauge = false
        const id = setInterval(() => {
          const gaugeEl = document.querySelector('.render-gauge')
          // The bar keeps showing for 400 ms after the final spec (the fade):
          // a done bar is no longer a turn that is streaming.
          const gauge = Boolean(gaugeEl) && gaugeEl.getAttribute('data-done') !== 'true'
          if (gauge) sawGauge = true
          rows.push({
            t: Math.round(performance.now() - t0),
            len: document.body.innerText.length,
            // Cells that are real content, not skeleton placeholders.
            nodes: document.querySelectorAll('[data-node]:not([data-skeleton] [data-node])')
              .length,
            gauge,
            status: readStatus()
          })
          if ((sawGauge && !gauge) || performance.now() - t0 > 55_000) {
            clearInterval(id)
            resolve()
          }
        }, 150)
      })
      return rows
    }, STATUS_SELS)

    const during = samples.filter((s) => s.gauge)
    expect(during.length).toBeGreaterThan(10)
    // (1) Content appeared while the screen was still building — the phone
    // showed the login text plus a status line (~250 chars) for 31 s.
    const base = during[0].len
    const peak = Math.max(...during.map((s) => s.len))
    expect(peak - base).toBeGreaterThanOrEqual(300)
    // (2) It grew in steps — an assembling page, not a single swap. (A
    // props-first node only lands when its grid closes, so a big table is
    // one large step; the step floor is two + the growth peak above.)
    let steps = 0
    for (let i = 1; i < during.length; i++) {
      if (during[i].len > during[i - 1].len + 100) steps++
    }
    expect(steps).toBeGreaterThanOrEqual(2)
    // (3) And real cells landed (not only text), well before the end.
    expect(Math.max(...during.map((s) => s.nodes))).toBeGreaterThanOrEqual(3)
    // (4) The received-size line ("받는 중 · 12.4 KB") stood in the status slot
    // and grew across the gap where the phone showed a frozen screen — proof
    // that even unparseable bursts move something on screen.
    const recv = during.filter((s) => s.status.startsWith('받는 중'))
    expect(new Set(recv.map((s) => s.status)).size).toBeGreaterThanOrEqual(3)
    // It appeared at the very start of the turn: the mock delivers the first
    // burst immediately, so the byte line shows in the same tick as the
    // first cells could be drawn — never after the page had already grown.
    const firstRecv = during.findIndex((s) => s.status.startsWith('받는 중'))
    const firstCells = during.findIndex((s) => s.nodes > during[0].nodes + 1)
    expect(firstRecv).toBeGreaterThanOrEqual(0)
    expect(firstRecv).toBeLessThanOrEqual(firstCells)

    // The finished page is the whole thing: the inflated table landed.
    await expect(page.getByRole('heading', { name: 'Dashboard', exact: true })).toBeVisible({
      timeout: 60_000
    })
    await expect(page.getByText('Lead 199')).toBeVisible({ timeout: 20_000 })
    await expect(page.locator('.render-gauge')).toHaveCount(0, { timeout: 20_000 })
    // Background page builds settle before the test ends.
    await waitForQuietStats(request)
  })

  test('an unparseable stream still shows a growing received-size line', async ({
    page,
    request
  }) => {
    test.setTimeout(90_000)
    await openExample(page)
    // A model that front-loads a big `state` blob (32 KB of padding before
    // `pages`) hands the runtime tens of KB with NO recoverable page — not
    // strict, not draft. The only thing that can move is the byte line, and
    // it must. This is the honest worst case the draft pass cannot rescue.
    await mockPost(request, 'mock-sparse', { calls: 1, chunks: 11, gapMs: 1200, pad: 32, rows: 60 })
    await page.getByLabel('Email').fill('user@mail.com')
    await page.getByLabel('Password').fill('wrongpw1')

    const collecting = page.evaluate(async (selKeys: string[]) => {
      const rows: { status: string; nodes: number; gauge: boolean }[] = []
      const t0 = performance.now()
      await new Promise<void>((resolve) => {
        let sawGauge = false
        const id = setInterval(() => {
          const gaugeEl = document.querySelector('.render-gauge')
          const gauge = Boolean(gaugeEl) && gaugeEl.getAttribute('data-done') !== 'true'
          if (gauge) sawGauge = true
          let status = ''
          for (const sel of selKeys) {
            const txt = document.querySelector(sel)?.textContent ?? ''
            if (txt.trim()) {
              status = txt.trim()
              break
            }
          }
          rows.push({
            status,
            nodes: document.querySelectorAll('[data-node]:not([data-skeleton] [data-node])')
              .length,
            gauge
          })
          if ((sawGauge && !gauge) || performance.now() - t0 > 55_000) {
            clearInterval(id)
            resolve()
          }
        }, 150)
      })
      return rows
    }, STATUS_SELS)

    await page.getByRole('button', { name: 'Sign in' }).click()
    const rows = await collecting
    const during = rows.filter((r) => r.gauge)
    const baseline = during[0].nodes
    // While NO page had streamed (cells still at the login baseline), the
    // received-size line was present and grew — bytes drove a visible change.
    const whileBlank = during.filter((r) => r.status.startsWith('받는 중') && r.nodes <= baseline)
    expect(whileBlank.length).toBeGreaterThanOrEqual(4)
    const sizes = new Set(whileBlank.map((r) => r.status))
    expect(sizes.size).toBeGreaterThanOrEqual(3)
    // None of them claimed to be a page: no cell count while nothing parsed.
    expect(whileBlank.every((r) => !r.status.includes('블록'))).toBe(true)

    await expect(page.getByRole('heading', { name: 'Dashboard', exact: true })).toBeVisible({
      timeout: 60_000
    })
    await waitForQuietStats(request)
  })

  test('the dense mock stream shows the same growing received-size line', async ({
    page,
    request
  }) => {
    test.setTimeout(90_000)
    await openExample(page)
    await page.getByLabel('Email').fill('user@mail.com')
    await page.getByLabel('Password').fill('wrongpw1')
    // Collect status-line values from the browser while the login turn streams
    // the usual way: 90-char chunks, 120 ms apart. The byte line must tick up
    // more than once before the screen lands — both densities show progress.
    const collecting = page.evaluate(
      async (selKeys: string[]) =>
        new Promise<string[]>((resolve) => {
          const hits = new Set<string>()
          const t0 = performance.now()
          const id = setInterval(() => {
            for (const sel of selKeys) {
              const txt = document.querySelector(sel)?.textContent?.trim() ?? ''
              if (txt.startsWith('받는 중')) hits.add(txt)
            }
            const gauge = document.querySelector('.render-gauge')
            if ((hits.size > 0 && !gauge) || performance.now() - t0 > 40_000) {
              clearInterval(id)
              resolve([...hits])
            }
          }, 60)
        }),
      STATUS_SELS
    )
    await page.getByRole('button', { name: 'Sign in' }).click()
    const lines = await collecting
    expect(lines.length).toBeGreaterThanOrEqual(2)
    // The first chunk (90 chars) has no closed cell yet: that line is pure
    // bytes — the fallback that must exist while nothing can be parsed.
    expect(lines.some((l) => !l.includes('블록'))).toBe(true)
    await expect(page.getByRole('heading', { name: 'Dashboard', exact: true })).toBeVisible({
      timeout: 60_000
    })
    // Let this login turn's background page builds settle, so their llm calls
    // do not leak into a later test's stats delta.
    await waitForQuietStats(request)
  })
})
