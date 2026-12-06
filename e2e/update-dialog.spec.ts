import { expect, test, type Page } from '@playwright/test'
import { seedMockLlm } from './helpers'

/**
 * The 0.7.2 update dialog, exercised on the web build with a scripted
 * desktop bridge (window.dominoBridge.update): the four states (available,
 * downloading, installing, failed), the focus trap and Esc, the notes
 * summary + expansion with the buttons in the static footer, the cancel
 * confirm, the retry/Google-GitHub fallback, and the Settings re-entry past
 * a "later" skip. Screenshots of every state land in docs/evidence.
 */

const NOTES = [
  '## 요약',
  '- 첫 줄',
  '- 둘째 줄',
  '- ![beacon](https://img.example/b.png) 이미지 포함',
  '- 넷째 줄',
  '- 다섯째는 잘립니다',
  '',
  '## 변경',
  '- 상세 내역 원문'
].join('\n')

interface BridgeCalls {
  installs: number
  cancels: number
  releases: number
}

type Scenario = 'success' | 'fail' | 'failcheck' | 'marker' | 'stall' | 'narrow'

async function installFakeUpdater(page: Page, scenario: Scenario): Promise<void> {
  await page.addInitScript(
    ([mode, notes]) => {
      const w = window as unknown as Record<string, unknown>
      const calls: BridgeCalls = { installs: 0, cancels: 0, releases: 0 }
      w['__upd'] = calls
      if (mode === 'stall') w['__UPDATE_STALL_MS__'] = 400
      let stop: (() => void) | undefined
      w['dominoBridge'] = {
        readFile: async () => '',
        readFileUrl: async () => '',
        onOpenFile: () => undefined,
        update: {
          check: async () => {
            // A rate-limited GitHub API: the check itself fails (B1) — this
            // must never be dressed up as "you are up to date".
            if (mode === 'failcheck') throw new Error('GitHub API 403')
            // A leftover attempt marker owns this launch: no new offer runs
            // over the report about the old one.
            if (mode === 'marker') return null
            return {
              current: '0.7.1',
              version: '9.9.9',
              notes,
              url: 'https://github.com/xxsLuna/domino/releases/tag/v9.9.9',
              assetName:
                mode === 'narrow'
                  ? 'domino-ui-9.9.9-arm64-some-remarkably-long-asset-name-x64-mac.zip'
                  : 'domino-ui-9.9.9-x64-mac.zip',
              size: 125_829_120
            }
          },
          version: async () => '0.7.1',
          incomplete: async () =>
            mode === 'marker'
              ? {
                  version: '9.9.9',
                  at: '2026-12-06T10:00:00.000Z',
                  asset: 'domino-ui-9.9.9-x64-mac.zip'
                }
              : null,
          install: (
            onProgress: (p: { phase: string; received?: number; total?: number }) => void,
            onError: (message: string) => void
          ) => {
            calls.installs++
            const first = calls.installs === 1
            if (mode === 'stall') {
              // One event, then silence: the stall watch must speak up.
              onProgress({ phase: 'download', received: 25, total: 100 })
              stop = () => onProgress({ phase: 'cancelled' })
              return
            }
            let pct = 0
            const timer = window.setInterval(() => {
              pct += 25
              if (mode === 'fail' && first && pct >= 50) {
                window.clearInterval(timer)
                onError('downloaded file failed its checksum')
                return
              }
              if (pct >= 100) {
                window.clearInterval(timer)
                onProgress({ phase: 'install' })
                return
              }
              onProgress({ phase: 'download', received: pct, total: 100 })
            }, 700)
            stop = () => {
              window.clearInterval(timer)
              onProgress({ phase: 'cancelled' })
            }
          },
          cancel: () => {
            calls.cancels++
            stop?.()
          },
          openReleases: () => {
            calls.releases++
          }
        }
      }
    },
    [scenario, NOTES]
  )
}

const SHOTS = 'docs/evidence/072-update-modal'

async function openWithUpdate(
  page: Page,
  scenario: Scenario = 'success',
  lang = 'ko'
): Promise<void> {
  await seedMockLlm(page) // pins ko; a later init script may override it
  await installFakeUpdater(page, scenario)
  if (lang !== 'ko') {
    await page.addInitScript((l) => localStorage.setItem('domino:lang', l), lang)
  }
  page.on('pageerror', (e) => console.log('[pageerror]', e.message))
  await page.goto('/')
}

const dialog = (page: Page) => page.getByRole('dialog', { name: 'v9.9.9 업데이트' })

test.describe('update dialog', () => {
  test.use({ viewport: { width: 900, height: 800 } })

  test('available: facts, summary, focus, trap, and Esc = later', async ({ page }) => {
    await openWithUpdate(page)
    const dlg = dialog(page)
    await expect(dlg).toBeVisible()
    // A real modal, named by its title.
    expect(
      await dlg.evaluate((el) => ({
        role: el.getAttribute('role'),
        ariaModal: el.getAttribute('aria-modal')
      }))
    ).toEqual({ role: 'dialog', ariaModal: 'true' })

    // The facts block: versions, the exact asset file, size, and the source
    // — the release repository, not the CDN host the asset redirects to.
    await expect(dlg.getByText('현재 v0.7.1 → v9.9.9')).toBeVisible()
    await expect(dlg.getByText('domino-ui-9.9.9-x64-mac.zip')).toBeVisible()
    await expect(dlg.getByText('120.0 MB')).toBeVisible()
    await expect(
      dlg.getByText('github.com/xxsLuna/domino · GitHub 릴리스에서 받습니다')
    ).toBeVisible()
    await expect(dlg.getByText('설치 프로그램을 실행하고 앱을 닫습니다')).toBeVisible()

    // Notes: the curated block, capped at four lines, images stripped — the
    // fifth bullet never renders and the beacon image never loads.
    await expect(dlg.getByText('첫 줄')).toBeVisible()
    await expect(dlg.getByText('이미지 포함')).toBeVisible()
    await expect(dlg.getByText('다섯째는 잘립니다')).toHaveCount(0)
    expect(await page.evaluate(() => document.querySelectorAll('img').length)).toBe(0)

    // Initial focus is on the dialog itself — never auto-armed on install.
    await expect
      .poll(() =>
        page.evaluate(() => {
          const a = document.activeElement
          return a ? a.getAttribute('role') ?? a.tagName : 'none'
        })
      )
      .toBe('dialog')

    await dlg.screenshot({ path: `${SHOTS}/available.png` })

    // The focus trap: ten tabs, and the caret never leaves the dialog.
    for (let i = 0; i < 10; i++) {
      await page.keyboard.press('Tab')
      const inside = await page.evaluate(() =>
        Boolean(document.activeElement?.closest('[role="dialog"]'))
      )
      expect(inside).toBe(true)
    }

    // Esc means later — and later means this version stays quiet for this
    // session, with the deferral time recorded.
    await page.keyboard.press('Escape')
    await expect(dlg).toHaveCount(0)
    expect(
      await page.evaluate(() => window.sessionStorage.getItem('update.skip.9.9.9'))
    ).toMatch(/^\d{13}$/)
  })

  test('downloading: progress, cancel confirm, then back to available', async ({ page }) => {
    await openWithUpdate(page)
    const dlg = dialog(page)
    await expect(dlg).toBeVisible()
    await dlg.getByRole('button', { name: '지금 설치' }).click()

    await expect(dlg.getByText(/다운로드 중… 25%/)).toBeVisible({ timeout: 5_000 })
    await expect(dlg.getByRole('progressbar')).toBeVisible()
    await expect(dlg.getByRole('button', { name: '다운로드 취소' })).toBeVisible()
    await dlg.screenshot({ path: `${SHOTS}/downloading.png` })

    // Cancel confirms in place: the partial file is thrown away, not kept.
    await dlg.getByRole('button', { name: '다운로드 취소' }).click()
    await expect(
      dlg.getByText('취소하면 부분 파일을 버리고 처음부터 다시 받습니다')
    ).toBeVisible()
    await dlg.getByRole('button', { name: '확인' }).click()

    await expect(dlg.getByRole('button', { name: '지금 설치' })).toBeVisible()
    expect(await page.evaluate(() => (window as unknown as { __upd: BridgeCalls }).__upd.cancels)).toBe(1)
  })

  test('installing: no cancel, disabled later, Esc and scrim blocked', async ({ page }) => {
    await openWithUpdate(page)
    const dlg = dialog(page)
    await expect(dlg).toBeVisible()
    await dlg.getByRole('button', { name: '지금 설치' }).click()
    await expect(dlg.getByText('설치 프로그램을 실행하고 앱을 닫았습니다')).toBeVisible({
      timeout: 5_000
    })
    await expect(dlg.getByRole('button', { name: '취소' })).toHaveCount(0)
    await expect(dlg.getByRole('button', { name: '나중에' })).toBeDisabled()
    await dlg.screenshot({ path: `${SHOTS}/installing.png` })

    // The installer owns the process now: neither Esc nor a scrim click may
    // dismiss the truth that a restart is coming.
    await page.keyboard.press('Escape')
    await expect(dlg).toBeVisible()
    await page.mouse.click(8, 8)
    await expect(dlg).toBeVisible()
  })

  test('failed: reason, retry restarts from zero, release page is the fallback', async ({ page }) => {
    await openWithUpdate(page, 'fail')
    const dlg = dialog(page)
    await expect(dlg).toBeVisible()
    await dlg.getByRole('button', { name: '지금 설치' }).click()

    const alert = dlg.locator('[role="alert"]')
    await expect(alert).toContainText('업데이트하지 못했습니다', { timeout: 5_000 })
    await expect(alert).toContainText('downloaded file failed its checksum')
    await dlg.screenshot({ path: `${SHOTS}/failed.png` })

    // The fallback opens the release page — never auto-navigated, and it says
    // out loud that the browser route verifies nothing.
    await dlg.getByRole('button', { name: /GitHub 릴리스 열기/ }).click()
    expect(
      await page.evaluate(() => (window as unknown as { __upd: BridgeCalls }).__upd.releases)
    ).toBe(1)

    // Retry: a fresh install run (and in the updater, a fresh file from byte zero).
    await dlg.getByRole('button', { name: '다시 시도' }).click()
    await expect(dlg.getByText('설치 프로그램을 실행하고 앱을 닫았습니다')).toBeVisible({
      timeout: 5_000
    })
    expect(
      await page.evaluate(() => (window as unknown as { __upd: BridgeCalls }).__upd.installs)
    ).toBe(2)
  })

  test('notes: view all scrolls inside the body, footer buttons stay outside', async ({ page }) => {
    await openWithUpdate(page)
    const dlg = dialog(page)
    await expect(dlg).toBeVisible()
    await dlg.getByRole('button', { name: '전체 보기' }).click()

    const scroller = dlg.locator('.update-notes-scroll')
    await expect(scroller).toBeVisible()
    // 40–45vh of room inside the body on an 800px viewport.
    const maxHeight = await scroller.evaluate((el) => el.getBoundingClientRect().height)
    const limit = await scroller.evaluate((el) => Number.parseFloat(getComputedStyle(el).maxHeight))
    expect(limit).toBeGreaterThanOrEqual(800 * 0.4)
    expect(limit).toBeLessThanOrEqual(800 * 0.45)
    void maxHeight
    await expect(scroller.getByText('상세 내역 원문')).toBeVisible()
    // A keyboard user can reach and scroll the region.
    expect(await scroller.getAttribute('tabindex')).toBe('0')

    // The collapse control lives in the modal footer — outside the scroller,
    // so it never scrolls away.
    const toggle = dlg.getByRole('button', { name: '간단히 보기' })
    expect(await toggle.evaluate((el) => el.closest('.update-notes-scroll') === null)).toBe(true)
    expect(await toggle.evaluate((el) => el.closest('.modal__footer') !== null)).toBe(true)
  })

  test('re-entry: Settings shows the version and can reopen a skipped update', async ({ page }) => {
    await openWithUpdate(page)
    const dlg = dialog(page)
    await expect(dlg).toBeVisible()
    await page.keyboard.press('Escape') // later: skipped
    await expect(dlg).toHaveCount(0)

    await page.getByRole('button', { name: '설정', exact: true }).click()
    const settings = page.getByRole('dialog', { name: '설정', exact: true })
    await expect(settings).toBeVisible()
    // The info section: a version row fed by the app process, and the update row.
    const info = settings.getByRole('region', { name: '정보' })
    await expect(info.getByText('v0.7.1')).toBeVisible()
    await settings.getByRole('button', { name: '업데이트 확인' }).click()
    await expect(dlg).toBeVisible() // even the skipped version opens when asked
  })

  test('a restart asks again: "later" lives only for the session', async ({ browser }) => {
    const first = await browser.newPage()
    try {
      await openWithUpdate(first)
      const dlg = dialog(first)
      await expect(dlg).toBeVisible()
      await first.keyboard.press('Escape') // later: quiet for THIS session
      await expect(dlg).toHaveCount(0)
      expect(
        await first.evaluate(() => window.sessionStorage.getItem('update.skip.9.9.9'))
      ).toMatch(/^\d{13}$/)
      // The same session keeps its answer across a reload…
      await first.reload()
      await expect(dialog(first)).toHaveCount(0)
    } finally {
      await first.close()
    }
    // …and a fresh session — what closing and reopening the app is — has
    // lost the deferral: the update is offered again.
    const second = await browser.newPage()
    try {
      await openWithUpdate(second)
      await expect(dialog(second)).toBeVisible()
    } finally {
      await second.close()
    }
  })

  test('failed check: a toast and a console line — never the dialog, never fake "latest"', async ({
    page
  }) => {
    const errors: string[] = []
    page.on('console', (m) => {
      if (m.type() === 'error') errors.push(m.text())
    })
    await openWithUpdate(page, 'failcheck')

    // The launch check failed: no dialog, one toast saying exactly that.
    await expect(dialog(page)).toHaveCount(0)
    await expect(page.getByText('업데이트 확인 실패').first()).toBeVisible({ timeout: 3_000 })
    expect(errors.some((e) => e.includes('[update] check failed'))).toBe(true)

    // The manual check fails the same honest way: toast + no dialog, and the
    // row never claims "you are on the newest version" after a failure. The
    // launch toast is allowed to expire first (4s), so what follows is the
    // manual check's own toast and nothing else.
    await page.getByRole('button', { name: '설정', exact: true }).click()
    const settings = page.getByRole('dialog', { name: '설정', exact: true })
    await expect(page.getByText('업데이트 확인 실패')).toHaveCount(0)
    await settings.getByRole('button', { name: '업데이트 확인' }).click()
    await expect(page.getByText('업데이트 확인 실패')).toBeVisible({ timeout: 3_000 })
    await expect(dialog(page)).toHaveCount(0)
    await expect(settings.getByText('최신 버전을 사용 중입니다')).toHaveCount(0)
  })

  test('incomplete update: the leftover marker reports itself, and only once', async ({ page }) => {
    await openWithUpdate(page, 'marker')
    const dlg = page.getByRole('dialog', { name: '업데이트 확인', exact: true })
    await expect(dlg).toBeVisible()
    await expect(dlg.locator('[role="alert"]')).toContainText(
      '업데이트가 완료되지 않았습니다 — GitHub에서 다시 받기'
    )
    await expect(dlg.getByText('v9.9.9 · domino-ui-9.9.9-x64-mac.zip')).toBeVisible()
    // No second modal, no auto-retry: the fix is the manual release page.
    await expect(dialog(page)).toHaveCount(0)
    await dlg.getByRole('button', { name: 'GitHub에서 다시 받기' }).click()
    expect(
      await page.evaluate(() => (window as unknown as { __upd: BridgeCalls }).__upd.releases)
    ).toBe(1)
    await expect(dlg).toHaveCount(0)
  })

  test('silence during install says "still in progress", not a frozen dialog', async ({
    page
  }) => {
    await openWithUpdate(page, 'stall')
    const dlg = dialog(page)
    await expect(dlg).toBeVisible()
    await dlg.getByRole('button', { name: '지금 설치' }).click()
    await expect(dlg.getByText(/다운로드 중… 25%/)).toBeVisible({ timeout: 5_000 })
    // The fake updater emits once and goes quiet; the watch (400ms here)
    // must reassure instead of leaving the percent hanging in silence.
    await expect(dlg.getByText('계속 진행 중…')).toBeVisible({ timeout: 3_000 })
    // The run itself stays intact: progress + cancel remain, nothing jumped.
    await expect(dlg.getByRole('progressbar')).toBeVisible()
    await expect(dlg.getByRole('button', { name: '다운로드 취소' })).toBeVisible()
  })
})

test.describe('update dialog on a 360px phone', () => {
  test.use({ viewport: { width: 360, height: 640 } })

  test('a long asset name never scrolls sideways and the footer never jumps out', async ({
    page
  }) => {
    await openWithUpdate(page, 'narrow')
    const dlg = dialog(page)
    await expect(dlg).toBeVisible()
    await expect(
      dlg.getByText('domino-ui-9.9.9-arm64-some-remarkably-long-asset-name-x64-mac.zip')
    ).toBeVisible()
    // No horizontal escape anywhere: the page and the dialog both fit.
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      await page.evaluate(() => window.innerWidth)
    )
    expect(
      await dlg.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)
    ).toBe(true)

    // Expanding the notes grows the scroll region, not the page: the footer
    // keeps its place inside the viewport the whole time.
    const footerTop = async (): Promise<number> =>
      (await dlg.getByText('나중에').boundingBox())?.y ?? -1
    const before = await footerTop()
    await dlg.getByRole('button', { name: '전체 보기' }).click()
    const after = await footerTop()
    expect(after).toBeGreaterThanOrEqual(before)
    expect(
      await dlg.evaluate((el) => {
        const f = el.querySelector('.modal__footer')?.getBoundingClientRect()
        return f ? f.bottom <= window.innerHeight + 1 : false
      })
    ).toBe(true)
  })
})

test.describe('update dialog: the Russian fallback label', () => {
  // The ru label used to run past the dialog in both orientations (26px over
  // on an 800×360 desktop, 78px clipped on a 360×800 phone).
  for (const vp of [
    { width: 360, height: 800, shot: 'ru-failed-360x800' },
    { width: 800, height: 360, shot: 'ru-failed-800x360' }
  ]) {
    test(`failed: every footer button stays inside the dialog at ${vp.width}x${vp.height}`, async ({
      page
    }) => {
      await page.setViewportSize({ width: vp.width, height: vp.height })
      await openWithUpdate(page, 'fail', 'ru')
      const dlg = page.getByRole('dialog', { name: 'Обновление до v9.9.9' })
      await expect(dlg).toBeVisible()
      await dlg.getByRole('button', { name: 'Установить сейчас' }).click()

      // Let the fake updater reach its checksum failure: the long release-page
      // fallback appears only in this state.
      await expect(dlg.locator('[role="alert"]')).toContainText('Не удалось обновить', {
        timeout: 5_000
      })
      const fallback = dlg.getByRole('button', { name: 'Открыть страницу релизов GitHub' })
      await expect(fallback).toBeVisible()
      await dlg.screenshot({ path: `${SHOTS}/${vp.shot}.png` })

      const dialogBox = await dlg.boundingBox()
      const buttonBox = await fallback.boundingBox()
      if (!dialogBox || !buttonBox) throw new Error('the dialog or its button has no box')

      // The fallback ends inside the dialog, and the dialog inside the viewport.
      const dialogRight = dialogBox.x + dialogBox.width
      expect(buttonBox.x).toBeGreaterThanOrEqual(dialogBox.x - 0.5)
      expect(buttonBox.x + buttonBox.width).toBeLessThanOrEqual(dialogRight + 0.5)
      expect(buttonBox.x + buttonBox.width).toBeLessThanOrEqual(vp.width + 0.5)

      // No button in the footer escapes the dialog either.
      const rights = await dlg
        .locator('.update-footer .button')
        .evaluateAll((els) => els.map((el) => el.getBoundingClientRect().right))
      expect(rights.length).toBeGreaterThan(0)
      expect(rights.every((right) => right <= dialogRight + 0.5)).toBe(true)

      // The page itself never gains a horizontal scrollbar.
      const widths = await page.evaluate(() => ({
        scroll: document.documentElement.scrollWidth,
        viewport: window.innerWidth
      }))
      expect(widths.scroll).toBe(widths.viewport)
    })
  }
})
