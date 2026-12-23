import { readFileSync } from 'node:fs'
import { expect, test } from '@playwright/test'
import { dismissConsent, seedMockLlm } from './helpers'

test.describe('share link', () => {
  test.use({
    viewport: { width: 1280, height: 720 },
    permissions: ['clipboard-read', 'clipboard-write']
  })

  test('copy link round-trips through the URL box', async ({ page }) => {
    await seedMockLlm(page)
    await page.goto('/')
    await page.getByLabel('domino URL').fill('http://localhost:8790/app.domino')
    await page.getByRole('button', { name: '열기' }).click()
    await dismissConsent(page)
    await expect(page.locator('.runtime')).toBeVisible({ timeout: 25_000 })

    const offer = page.locator('.runtime-banner')
    if (await offer.count()) await offer.getByRole('button', { name: '닫기' }).click()

    await page.getByRole('button', { name: '링크 복사' }).click()
    await expect(page.locator('.result-toast')).toContainText('공유 링크를 복사했습니다', {
      timeout: 10_000
    })

    const link = await page.evaluate(() => navigator.clipboard.readText())
    expect(link.startsWith('domino://')).toBe(true)
    expect(link).toContain('?c=')

    // Round trip: close, paste the copied link, open — the definition runs again.
    await page.getByRole('button', { name: 'domino 닫기' }).click()
    await page.getByLabel('domino URL').fill(link)
    await page.getByRole('button', { name: '열기' }).click()
    await dismissConsent(page)
    await expect(page.locator('.runtime')).toBeVisible({ timeout: 25_000 })
    await expect(page.getByText('ExampleCRM').first()).toBeVisible()
  })

  test('a file too big for one link is refused and offered the two fallbacks', async ({ page }) => {
    // big-export.domino: ~88.9 KB of definition + embedded app, ~165 KB as
    // an inline link — exactly the size class the guard was measured on.
    await seedMockLlm(page)
    await page.goto('/')
    await page.locator('input[type="file"]').setInputFiles('e2e/fixtures/big-export.domino')
    await expect(page.locator('.runtime')).toBeVisible({ timeout: 25_000 })

    const offer = page.locator('.runtime-banner')
    if (await offer.count()) await offer.getByRole('button', { name: '닫기' }).click()

    await page.getByRole('button', { name: '링크 복사' }).click()
    const fallback = page.getByRole('dialog', { name: '링크로 담기엔 너무 큽니다' })
    await expect(fallback).toBeVisible()
    // The measured weight and the crossed line, as plain numbers.
    await expect(fallback).toContainText('165365')
    await expect(fallback).toContainText('32000')

    // (b) definition only: a real link, under the limit, copied like always.
    await fallback.getByRole('button', { name: /정의만 공유/ }).click()
    await expect(page.locator('.result-toast')).toContainText('공유 링크를 복사했습니다', {
      timeout: 10_000
    })
    const link = await page.evaluate(() => navigator.clipboard.readText())
    expect(link.startsWith('domino://')).toBe(true)
    expect(link).toContain('?c=')
    expect(link.length).toBeLessThan(32_000)

    // (c) file: the whole file through the existing export path, bytes intact.
    await page.getByRole('button', { name: '링크 복사' }).click()
    await expect(fallback).toBeVisible()
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      fallback.getByRole('button', { name: /파일로 저장/ }).click()
    ])
    expect(download.suggestedFilename()).toBe('BigExport.domino')
    const saved = readFileSync((await download.path())!, 'utf8')
    expect(saved).toContain('[screens]')
    expect(saved).toContain('BigExport')
  })
})
