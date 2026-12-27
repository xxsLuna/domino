import { expect, test } from '@playwright/test'
import { dismissConsent, login, openExample, seedMockLlm, submitEdit } from './helpers'

test.describe('screen history drawer', () => {
  test.use({ viewport: { width: 1280, height: 720 } })

  test('restoring an earlier moment rewinds the page content in time', async ({ page, request }) => {
    await seedMockLlm(page)
    await openExample(page)
    await login(page)

    const desc = page.getByText(/Pipeline overview/)
    await expect(desc).toBeVisible()
    expect(await desc.textContent()).not.toContain('· edit')

    await submitEdit(page, request, 'tweak the dashboard wording')
    await expect(desc).toContainText('· edit')

    // Newest first: [수정 Dashboard, 시작 Dashboard]. History is kept per
    // auth state, so the signed-out Sign in moment is not in this stack.
    await page.getByRole('button', { name: '화면 히스토리' }).click()
    const panel = page.locator('.history-panel.is-open')
    await expect(panel).toBeVisible()

    // The login flow's call_api is logged with timing in the drawer's API section.
    await expect(panel.locator('.history-api')).toBeVisible()
    await expect(panel.locator('.api-item').first()).toContainText('/leads')
    await expect(panel.locator('.api-item').first().locator('.api-badge')).toHaveAttribute(
      'data-ok',
      'true'
    )

    const rows = panel.locator('.history-item')
    expect(await rows.count()).toBeGreaterThanOrEqual(2)
    await expect(panel.getByText('Sign in', { exact: true })).toHaveCount(0)
    await expect(rows.first()).toHaveAttribute('aria-current', 'true')
    await expect(rows.first().locator('.history-badge')).toHaveAttribute('data-kind', 'edit')
    await expect(rows.nth(1).locator('.history-badge')).toHaveAttribute('data-kind', 'start')

    // The pre-edit moment: dashboard without the edit tag.
    await rows.nth(1).click()
    await expect(panel).toBeHidden() // closes after restoring
    await expect(desc).not.toContainText('· edit')

    // …and the current marker moved with the jump (forward branch preserved).
    await page.getByRole('button', { name: '화면 히스토리' }).click()
    await expect(panel.locator('.history-item').nth(1)).toHaveAttribute('aria-current', 'true')
    await expect(page.getByRole('button', { name: '다음 화면 (⌘])' })).toBeEnabled()

    // The edit row carries the request itself…
    await expect(panel.locator('.history-item').first().locator('.history-note')).toContainText(
      'tweak the dashboard wording'
    )
    await panel.locator('.history-item').first().click() // close back onto the edited moment

    // …and the stack survives a restart: reload lands on home (nothing
    // auto-reopens), so reopen the app — the runtime restores the view AND
    // the persisted stack. The web vault keeps the sign-in token in memory
    // only (#118), so after a reload the app reopens signed-out: sign in
    // again and the persisted signed-in stack comes back under it.
    await page.reload()
    await page.getByLabel('domino URL').fill('http://localhost:8790/app.domino')
    await page.getByRole('button', { name: '열기' }).click()
    await dismissConsent(page)
    await login(page)
    await expect(page.getByRole('button', { name: '화면 히스토리' })).toBeVisible({ timeout: 20_000 })
    await page.getByRole('button', { name: '화면 히스토리' }).click()
    const restoredRows = page.locator('.history-panel.is-open .history-item')
    await expect(restoredRows.first()).toBeVisible({ timeout: 20_000 })
    expect(await restoredRows.count()).toBeGreaterThanOrEqual(2)
    // The moment we jumped to before the reload is still the current one.
    await expect(restoredRows.first()).toHaveAttribute('aria-current', 'true')
  })

  test('search filters the rows and pins hold their top slot across a restart', async ({
    page,
    request
  }) => {
    await seedMockLlm(page)
    await openExample(page)
    await login(page)
    await submitEdit(page, request, 'tweak the dashboard wording')

    await page.getByRole('button', { name: '화면 히스토리' }).click()
    const panel = page.locator('.history-panel.is-open')
    await expect(panel).toBeVisible()
    const rows = panel.locator('.history-item')
    await expect(rows).toHaveCount(2)

    // The search box filters locally: the edit row answers to its request
    // text, and only that row is left on screen.
    const search = panel.getByLabel('히스토리 검색')
    await search.fill('tweak')
    await expect(rows).toHaveCount(1)
    await expect(rows.first().locator('.history-note')).toContainText('tweak')
    // Case-insensitive over the title; Korean partials ride the same path.
    await search.fill('DASHBOARD')
    await expect(rows).toHaveCount(2)
    // A miss says so instead of showing a silently empty list.
    await search.fill('zzz')
    await expect(rows).toHaveCount(0)
    await expect(panel.getByText('일치하는 화면이 없습니다')).toBeVisible()
    // Escape in the box clears the filter; the drawer itself stays up.
    await page.keyboard.press('Escape')
    await expect(search).toHaveValue('')
    await expect(rows).toHaveCount(2)

    // Pin the older (start) row: it floats to the top at once — the current
    // marker stays on the edit row, which drops to second.
    await panel.locator('.history-row').last().locator('.history-pin').click()
    const firstRow = panel.locator('.history-row').first()
    await expect(firstRow.locator('.history-badge')).toHaveAttribute('data-kind', 'start')
    await expect(firstRow.locator('.history-pin')).toHaveAttribute('aria-pressed', 'true')
    await expect(rows.nth(1)).toHaveAttribute('aria-current', 'true')

    // Close and reopen: the pins come back from storage, the order holds.
    await page.keyboard.press('Escape')
    await page.getByRole('button', { name: '화면 히스토리' }).click()
    await expect(
      panel.locator('.history-row').first().locator('.history-badge')
    ).toHaveAttribute('data-kind', 'start')

    // …and across a real restart: the reopened app restores the stack AND
    // the pinned set from device-local prefs. On WEB the vault keeps the
    // sign-in token in memory only (#118), so the reload lands signed-out:
    // signing in again brings the persisted signed-in stack and the pins
    // back under the same auth state.
    await page.reload()
    await page.getByLabel('domino URL').fill('http://localhost:8790/app.domino')
    await page.getByRole('button', { name: '열기' }).click()
    await dismissConsent(page)
    await login(page)
    await expect(page.getByRole('button', { name: '화면 히스토리' })).toBeVisible({ timeout: 20_000 })
    await page.getByRole('button', { name: '화면 히스토리' }).click()
    const reopened = page.locator('.history-panel.is-open')
    const firstRestored = reopened.locator('.history-row').first()
    await expect(firstRestored.locator('.history-badge')).toHaveAttribute('data-kind', 'start', {
      timeout: 20_000
    })
    await expect(firstRestored.locator('.history-pin')).toHaveAttribute('aria-pressed', 'true')
  })

  test('signing out under the open drawer reloads the other auth state\'s pins', async ({
    page,
    request
  }) => {
    // The #129 follow-up: the drawer reads the pins of the auth partition it
    // shows. When the auth state flips WHILE the drawer is open, that read
    // must re-run — the unfixed drawer kept showing the partition it had
    // opened with until it was closed and reopened.
    await seedMockLlm(page)
    await openExample(page)

    // Signed out: pin the 'Sign in' moment, then close and sign in.
    await page.getByRole('button', { name: '화면 히스토리' }).click()
    const panel = page.locator('.history-panel.is-open')
    await expect(panel).toBeVisible()
    await panel.locator('.history-row').last().locator('.history-pin').click()
    await expect(
      panel.locator('.history-row').last().locator('.history-pin')
    ).toHaveAttribute('aria-pressed', 'true')
    await page.keyboard.press('Escape')
    // Wait for the panel ELEMENT (class-agnostic) to actually hide — the
    // close transition delays `visibility: hidden` by 0.22s, and the
    // slide-off-screen keeps a bounding box until then.
    await expect(page.locator('.history-panel')).toBeHidden()
    // The closed drawer keeps its (hidden) rows in the DOM, and this stack's
    // row is itself named 'Sign in' — so the shared helper's generic name
    // would be ambiguous here. Sign in scoped to the only VISIBLE button.
    await page.getByLabel('Email').fill('user@mail.com')
    await page.getByLabel('Password').fill('wrongpw1')
    await page.locator('button:visible', { hasText: 'Sign in' }).click()
    await expect(page.getByRole('heading', { name: 'Dashboard', exact: true })).toBeVisible({
      timeout: 20_000
    })
    await expect(page.locator('.render-gauge')).toHaveCount(0, { timeout: 20_000 })
    await submitEdit(page, request, 'tweak the dashboard wording')

    // Signed in, reopen: the signed-out pin does not show through the
    // partition line. Pin the edit row — now THIS partition has a pin, and
    // the drawer stays open for the sign-out below.
    await page.getByRole('button', { name: '화면 히스토리' }).click()
    await expect(panel.locator('.history-pin[aria-pressed="true"]')).toHaveCount(0)
    await panel.locator('.history-row').first().locator('.history-pin').click()
    await expect(panel.locator('.history-pin[aria-pressed="true"]')).toHaveCount(1)

    // Sign out UNDER the drawer. The mock puts its logout button on the
    // Settings page, so walk the app there first — the drawer never closes.
    // The scrim takes real pointer events, so every press is dispatched to
    // the button itself (a programmatic click is a press the runtime sees).
    await page.getByRole('button', { name: 'Settings', exact: true }).evaluate((el) => (el as HTMLElement).click())
    await expect(page.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible({
      timeout: 20_000
    })
    await page.getByRole('button', { name: 'Sign out', exact: true }).evaluate((el) => (el as HTMLElement).click())
    const confirm = page.getByRole('alertdialog').filter({ hasText: 'Sign out of ExampleCRM?' })
    await expect(confirm).toBeVisible()
    await confirm.getByRole('button', { name: 'Sign out' }).evaluate((el) => (el as HTMLElement).click())
    await expect(page.getByRole('heading', { name: 'Sign in to ExampleCRM', exact: true })).toBeVisible({
      timeout: 20_000
    })
    await expect(page.locator('.render-gauge')).toHaveCount(0, { timeout: 20_000 })

    // The drawer never closed — and it now shows the signed-out partition:
    // the pinned 'Sign in' moment floats on top, pinned. Before the fix the
    // pin set still held the (now forgotten) signed-in edit moment, so
    // nothing in this stack read as pinned.
    await expect(panel.locator('.history-pin[aria-pressed="true"]')).toHaveCount(1)
    await expect(
      panel.locator('.history-row').first().locator('.history-item')
    ).toContainText('Sign in')
  })
})
