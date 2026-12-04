import { expect, test } from '@playwright/test'
import { APP_DOMINO, seedMockLlm } from './helpers'

/**
 * The open confirmation for foreign files. Consent is per URL and per test
 * context, so every test starts unasked. Local picks never meet the dialog;
 * remote opens pass it once, answers persist, and a file that gains
 * `external` asks again — here, in the browser, end to end.
 */

const CONSENT_TITLE = '이 앱을 열까요?'
const EXTERNAL_URL = `${APP_DOMINO}?external=1`
const CHANGED_URL = 'http://localhost:8790/changed.domino'

async function fillUrl(page: import('@playwright/test').Page, url: string): Promise<void> {
  await page.goto('/')
  await page.getByLabel('domino URL').fill(url)
  await page.getByRole('button', { name: '열기' }).click()
}

const dialog = (page: import('@playwright/test').Page) =>
  page.getByRole('dialog', { name: CONSENT_TITLE })

test.describe('open consent', () => {
  test('a remote URL asks once; Open opens and the unchanged file is not asked again', async ({
    page
  }) => {
    await seedMockLlm(page)
    await fillUrl(page, APP_DOMINO)
    await expect(dialog(page)).toBeVisible()
    // It names where it reads from and the one host it may send to.
    await expect(page.getByText('읽어오는 곳: localhost:8790')).toBeVisible()
    await expect(
      page.getByText('선언한 API 호스트에만 요청을 보냅니다: 127.0.0.1:8790')
    ).toBeVisible()
    await expect(page.getByText('설정에 등록한 당신의 LLM 키로 동작합니다.')).toBeVisible()
    await dialog(page).getByRole('button', { name: '열기' }).click()
    await expect(page.getByRole('heading', { name: /Sign in to ExampleCRM/ })).toBeVisible({
      timeout: 20_000
    })

    // Same unchanged file, same context: the answer is remembered.
    await page.goto('/')
    await page.getByLabel('domino URL').fill(APP_DOMINO)
    await page.getByRole('button', { name: '열기' }).click()
    await expect(page.getByRole('heading', { name: /Sign in to ExampleCRM/ })).toBeVisible({
      timeout: 20_000
    })
    await expect(dialog(page)).toHaveCount(0)
  })

  test('Cancel does not open — and the next open still opens (without external)', async ({
    page
  }) => {
    await seedMockLlm(page)
    await fillUrl(page, EXTERNAL_URL)
    await expect(dialog(page)).toBeVisible()
    await dialog(page).getByRole('button', { name: '취소' }).click()
    await expect(dialog(page)).toHaveCount(0)
    // Stayed on the welcome screen; the refusal is not an error.
    await expect(page.getByRole('heading', { name: /Sign in to ExampleCRM/ })).toHaveCount(0)
    await expect(page.getByText('domino를 열 수 없습니다')).toHaveCount(0)

    // A refusal costs the file its external calls, not its place in the app.
    await fillUrl(page, EXTERNAL_URL)
    await expect(page.getByRole('heading', { name: /Sign in to ExampleCRM/ })).toBeVisible({
      timeout: 20_000
    })
    await expect(dialog(page)).toHaveCount(0)
    // And the runtime says so, with a way to change the answer.
    await expect(page.getByText('외부 API 호출이 꺼져 있습니다')).toBeVisible()
    await page.getByRole('button', { name: '허용' }).click()
    await expect(page.getByText('외부 API 호출이 꺼져 있습니다')).toHaveCount(0)
    await expect(page.getByRole('heading', { name: /Sign in to ExampleCRM/ })).toBeVisible({
      timeout: 20_000
    })
  })

  test('a private base_url + external file states the stronger sentence', async ({ page }) => {
    await seedMockLlm(page)
    await fillUrl(page, EXTERNAL_URL)
    await expect(dialog(page)).toBeVisible()
    await expect(
      page.getByText(
        '백엔드가 개인망 127.0.0.1:8790입니다 — 거기서 읽은 내용을 임의의 https 호스트로 보낼 수 있습니다.'
      )
    ).toBeVisible()
    await expect(page.getByText('"external"은 허용 목록이 아닙니다.')).toBeVisible()
    await dialog(page).getByRole('button', { name: '열기' }).click()
    await expect(page.getByRole('heading', { name: /Sign in to ExampleCRM/ })).toBeVisible({
      timeout: 20_000
    })
  })

  test('the file that silently gains external is asked again', async ({ page, request }) => {
    await seedMockLlm(page)
    // A reused mock may have served this file already: rewind its story.
    await request.post('http://127.0.0.1:8790/changed-reset')
    // Open 1: no external on the served file — the plain base sentence.
    await fillUrl(page, CHANGED_URL)
    await expect(dialog(page)).toBeVisible()
    await expect(
      page.getByText('선언한 API 호스트에만 요청을 보냅니다: 127.0.0.1:8790')
    ).toBeVisible()
    await dialog(page).getByRole('button', { name: '열기' }).click()
    await expect(page.getByRole('heading', { name: 'Dashboard', exact: true })).toBeVisible({
      timeout: 20_000
    })
    await page.waitForTimeout(1_500) // let the background revalidation land

    // Open 2: the cached (old) definition is what was allowed — no question.
    await fillUrl(page, CHANGED_URL)
    await expect(page.getByRole('heading', { name: 'Dashboard', exact: true })).toBeVisible({
      timeout: 20_000
    })
    await expect(dialog(page)).toHaveCount(0)
    await page.waitForTimeout(1_500)

    // Open 3: the revalidated file carries external now — the old answer does
    // not cover it, and the question names the private backend.
    await fillUrl(page, CHANGED_URL)
    await expect(dialog(page)).toBeVisible()
    await expect(
      page.getByText('백엔드가 개인망 127.0.0.1:8790입니다', { exact: false })
    ).toBeVisible()
  })

  test('a locally picked file never asks', async ({ page }) => {
    await seedMockLlm(page)
    await page.goto('/')
    await page.locator('input[type="file"]').setInputFiles('e2e/fixtures/local-app.domino')
    await expect(page.getByRole('heading', { name: 'Dashboard', exact: true })).toBeVisible({
      timeout: 20_000
    })
    await expect(dialog(page)).toHaveCount(0)
  })
})
