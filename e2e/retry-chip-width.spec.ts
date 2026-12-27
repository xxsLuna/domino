/**
 * Item 122 follow-up (owner review): does the waiting "retrying" chip ever
 * collide with the app bar's edit composer?
 *
 * One spec, real render, eight measured cases — 1280×800 / 1024×768 /
 * 768×1024 / 390×844 × ko/en — with the note seam forcing the widest
 * two-digit string the count format can ever type
 * ('다시 시도 중… (12/12)' / 'Retrying… (12/12)'). Per case the spec reports,
 * as a JSON line (grep CHIP-MATRIX) and as shots/122-width-{w}-{lang}.png:
 * the chip rect, the composer input/textarea rect, the Stop rect, their
 * intersection in px, the horizontal separation, any ellipsis clipping and
 * any viewport escape. Phones ride the pill and the composer modal — the
 * only text field a phone shows — so the same intersection question is
 * asked there too.
 *
 * The pinned invariant: chip ∩ composer = 0 px², the chip is never clipped
 * and never escapes the viewport, and the Stop control stays inside — a
 * future layout change that reintroduces the collision fails here.
 */
import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { expect, test, type Locator, type Page } from '@playwright/test'
import { APP_DOMINO, login, mockPost, seedMockLlm, waitForQuietStats } from './helpers'

type Loc = 'ko' | 'en'

const L: Record<
  Loc,
  { open: string; consent: string; editItem: string; chip: string; phoneInput: string }
> = {
  ko: {
    open: '열기',
    consent: '이 앱을 열까요?',
    editItem: '화면 수정',
    chip: '다시 시도 중… (12/12)',
    phoneInput: '화면 수정 요청'
  },
  en: {
    open: 'Open',
    consent: 'Open this app?',
    editItem: 'Edit screen',
    chip: 'Retrying… (12/12)',
    phoneInput: 'Request a screen change'
  }
}

const CASES: Array<{ w: number; h: number; lang: Loc }> = [
  { w: 1280, h: 800, lang: 'ko' },
  { w: 1280, h: 800, lang: 'en' },
  { w: 1024, h: 768, lang: 'ko' },
  { w: 1024, h: 768, lang: 'en' },
  { w: 768, h: 1024, lang: 'ko' },
  { w: 768, h: 1024, lang: 'en' },
  { w: 390, h: 844, lang: 'ko' },
  { w: 390, h: 844, lang: 'en' }
]

/** Long enough to open a phone modal inside the wait phase, short enough
 *  that eight boots stay inside one test timeout. */
const BACKOFF_MS = 6_000

interface Rect {
  x: number
  y: number
  w: number
  h: number
}

interface Measure {
  chip: Rect | null
  chipText: Rect | null
  stop: Rect | null
  input: Rect | null
  /** chip ∩ input, in px (0 when separated); signed-out separations below. */
  overlapX: number
  overlapY: number
  area: number
  /** Horizontal gap input.right → chip.left; negative once they overlap. */
  sepX: number | null
  /** The note's own ellipsis clip (scrollWidth past clientWidth). */
  clipped: boolean
  /** Any part of the chip outside the viewport (left/right/top escape). */
  escapes: boolean
  /** The Stop control's right edge past the viewport (0 when inside). */
  stopEscape: number
  /** Horizontal document overflow at this width (0 when the bar fits). */
  docOverflow: number
}

async function measure(page: Page): Promise<Measure> {
  return page.evaluate(() => {
    const round = (n: number): number => Math.round(n * 10) / 10
    const rect = (sel: string): DOMRect | null => {
      for (const el of document.querySelectorAll(sel)) {
        const s = getComputedStyle(el)
        const r = el.getBoundingClientRect()
        if (r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none')
          return r
      }
      return null
    }
    const box = (r: DOMRect | null): { x: number; y: number; w: number; h: number } | null =>
      r === null ? null : { x: r.x, y: r.y, w: r.width, h: r.height }
    const chip = rect('.app-bar-actions [role="status"]') ?? rect('.turn-status')
    const chipText = rect('.status-text') ?? rect('.turn-status-text')
    const stop = rect('.turn-cancel')
    // Desktop/tablet: the bar's composer input. Phones: the composer modal's
    // textarea (the only text field a phone screen shows).
    const input = rect('.app-bar-edit input') ?? rect('textarea')
    const overlap = (a: DOMRect | null, b: DOMRect | null, axis: 'x' | 'y'): number =>
      a === null || b === null
        ? 0
        : axis === 'x'
          ? Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left))
          : Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top))
    const ox = overlap(chip, input, 'x')
    const oy = overlap(chip, input, 'y')
    let clip = false
    for (const sel of ['.status-text', '.turn-status-text']) {
      for (const el of document.querySelectorAll(sel)) {
        if ((el as HTMLElement).scrollWidth > el.clientWidth + 1) clip = true
      }
    }
    const escapes =
      chip === null
        ? false
        : chip.left < -0.5 || chip.right > window.innerWidth + 0.5 || chip.top < -0.5
    return {
      chip: box(chip),
      chipText: box(chipText),
      stop: box(stop),
      input: box(input),
      overlapX: round(ox),
      overlapY: round(oy),
      area: round(ox * oy),
      sepX: chip === null || input === null || ox > 0 ? null : round(chip.left - input.right),
      clipped: clip,
      escapes,
      stopEscape: stop === null ? 0 : round(Math.max(0, stop.right - window.innerWidth, -stop.left)),
      docOverflow: round(Math.max(0, document.documentElement.scrollWidth - window.innerWidth))
    }
  })
}

const settledOn = (page: Page, title: string) =>
  expect
    .poll(
      async () =>
        page.evaluate((t) => {
          const grids = [...document.querySelectorAll('.runtime-body .card-grid')]
          const real = grids.find((g) => !g.hasAttribute('data-skeleton'))
          return real?.querySelector('h1')?.textContent?.trim() === t
        }, title),
      { timeout: 30_000 }
    )
    .toBe(true)

test.describe('waiting-chip layout matrix (item 122 follow-up)', () => {
  test.afterEach(async ({ request }) => {
    await mockPost(request, 'mock-reset')
  })

  test('chip ∩ composer = 0 across viewports and languages, at the widest counted string', async ({
    browser,
    request
  }) => {
    // Eight cold boots with login + navigation on a shared runner.
    test.setTimeout(900_000)
    mkdirSync(resolve('shots'), { recursive: true })
    const results: Array<{ w: number; h: number; lang: Loc; idleInputW: number | null } & Measure> =
      []
    for (const c of CASES) {
      const ctx = await browser.newContext({
        viewport: { width: c.w, height: c.h },
        locale: c.lang === 'ko' ? 'ko-KR' : 'en-US'
      })
      const page = await ctx.newPage()
      await seedMockLlm(page)
      // Pin the UI language, stretch the backoff, force the worst-case count
      // (both seams are numbers-only: anything else keeps shipping values).
      await page.addInitScript(
        ([lang, delay, digits]) => {
          localStorage.setItem('domino:lang', lang)
          ;(globalThis as { __dominoPressRetryDelayMs?: number }).__dominoPressRetryDelayMs = delay
          ;(globalThis as { __dominoPressRetryNoteCount?: number }).__dominoPressRetryNoteCount =
            digits
        },
        [c.lang, BACKOFF_MS, 12]
      )
      await page.goto('/')
      await page.getByLabel('domino URL').fill(APP_DOMINO)
      await page.getByRole('button', { name: L[c.lang].open }).click()
      const dialog = page.getByRole('dialog', { name: L[c.lang].consent })
      await dialog
        .waitFor({ state: 'visible', timeout: 2_000 })
        .then(() => dialog.getByRole('button', { name: L[c.lang].open }).click())
        .catch(() => undefined)
      await login(page)
      await page.getByRole('button', { name: /^Leads/ }).click()
      await settledOn(page, 'Leads')
      // At rest first: the composer's own box with no status cluster mounted.
      const idle = await measure(page)
      await waitForQuietStats(request)

      await mockPost(request, 'mock-fail', { status: 400, calls: 20, scope: 'live' })
      await page.getByPlaceholder('Search by name or company…').fill(`acme-${c.w}-${c.lang}`)
      await page.keyboard.press('Enter')
      const note: Locator = page.locator(c.w < 640 ? '.turn-status-text' : '.status-text')
      await expect(note).toContainText(L[c.lang].chip, { timeout: 15_000 })
      if (c.w < 640) {
        // Phones: open the composer modal — the text field to test against.
        // `exact`: the ko bar input's label ('현재 화면 수정 요청') contains
        // the modal's, and the hidden bar form still matches by substring.
        await page.locator('.runtime-handle').click()
        await page.getByRole('menuitem', { name: L[c.lang].editItem }).click()
        await expect(page.getByLabel(L[c.lang].phoneInput, { exact: true })).toBeVisible({
          timeout: 5_000
        })
      }
      const m = await measure(page)
      await page.screenshot({ path: resolve('shots', `122-width-${c.w}-${c.lang}.png`) })
      const row = { ...c, idleInputW: idle.input?.w ?? null, ...m }
      results.push(row)
      console.log(`CHIP-MATRIX ${JSON.stringify(row)}`)
      await ctx.close()
      // Case-isolated: the next boot must not inherit this case's injected
      // live failures (one test runs all cases, so afterEach cannot help).
      await mockPost(request, 'mock-reset')
    }

    // The invariant, asserted once every case has reported (soft evidence
    // first, verdict after — a colliding case still leaves the full table in
    // the log, which is what the owner review is for).
    for (const r of results) {
      const id = `${r.w}×${r.h}/${r.lang}`
      const detail = JSON.stringify(r)
      expect(r.area, `${id}: chip overlaps the composer (${detail})`).toBe(0)
      expect(r.clipped, `${id}: chip note clipped by ellipsis`).toBe(false)
      expect(r.escapes, `${id}: chip escapes the viewport`).toBe(false)
      expect(r.stopEscape, `${id}: Stop control escapes the viewport`).toBe(0)
      expect(r.docOverflow, `${id}: horizontal page overflow`).toBe(0)
    }
  })
})
