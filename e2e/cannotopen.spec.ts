import { expect, test, type Page } from '@playwright/test'
import { seedMockLlm } from './helpers'

/**
 * The "no app can open this" hand-off (issue #33, the My Files case): the OS
 * hands the shell a file whose screens this app cannot draw — here simulated
 * on web through a window-wide drop of a junk .domino, the same openSource
 * path an `Open with` intent takes. The answer is an in-app dialog naming
 * the problem in the UI language and offering the way out (choose a file, or
 * close) — never system silence — and the app must stay alive behind it.
 */
const CANNOT_OPEN = '이 앱은 이 파일의 화면을 열 수 없습니다'
const dialog = (page: Page) => page.getByRole('dialog', { name: CANNOT_OPEN })

async function dropFile(page: Page, name: string, text: string): Promise<void> {
  await page.evaluate(
    ([fileName, body]) => {
      const file = new File([body], fileName, { type: 'text/plain' })
      const dt = new DataTransfer()
      dt.items.add(file)
      window.dispatchEvent(
        new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt })
      )
    },
    [name, text]
  )
}

test.describe('unopenable hand-off dialog', () => {
  test.use({ viewport: { width: 360, height: 780 } })

  test('an unopenable .domino answers with the dialog, and closing keeps the app alive', async ({
    page
  }) => {
    await seedMockLlm(page)
    await page.goto('/')
    await dropFile(page, 'broken.domino', '[api]\n')

    await expect(dialog(page)).toBeVisible()
    await expect(dialog(page)).toContainText(CANNOT_OPEN)
    // The concrete reason rides under the guidance sentence.
    await expect(dialog(page)).toContainText('domino 파일을 해석하지 못했습니다')
    await expect(dialog(page).getByRole('button', { name: '파일 선택' })).toBeVisible()
    await expect(dialog(page).getByRole('button', { name: '닫기' })).toBeVisible()

    // Closing leaves a live app, not a crash: Welcome stands with the
    // existing details banner (the old error path, untouched).
    await dialog(page).getByRole('button', { name: '닫기' }).click()
    await expect(dialog(page)).toHaveCount(0)
    await expect(page.getByRole('heading', { name: 'Domino UI' })).toBeVisible()
    await expect(page.locator('[role="alert"]').first()).toContainText(
      'domino 파일을 해석하지 못했습니다'
    )
  })

  test("the dialog's escape opens a good file in place", async ({ page }) => {
    await seedMockLlm(page)
    await page.goto('/')
    await dropFile(page, 'broken.domino', '[api]\n')
    await expect(dialog(page)).toBeVisible()

    const chooser = page.waitForEvent('filechooser')
    await dialog(page).getByRole('button', { name: '파일 선택' }).click()
    await (await chooser).setFiles('e2e/fixtures/local-app.domino')

    // The replacement opens through the same path (local → no consent ask),
    // and the guidance dialog is gone the moment a screen exists.
    await expect(page.getByRole('heading', { name: 'Dashboard', exact: true })).toBeVisible({
      timeout: 20_000
    })
    await expect(dialog(page)).toHaveCount(0)
  })

  test('a non-domino name is still a plain refusal — no dialog, no crash', async ({ page }) => {
    await seedMockLlm(page)
    await page.goto('/')
    await dropFile(page, 'notes.txt', 'just a note')
    await expect(dialog(page)).toHaveCount(0)
    await expect(page.locator('[role="alert"]').first()).toContainText('.domino 파일만 열 수 있습니다')
    await expect(page.getByRole('heading', { name: 'Domino UI' })).toBeVisible()
  })
})
