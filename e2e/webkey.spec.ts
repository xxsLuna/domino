import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium, expect, test, type Page } from '@playwright/test'
import { APP_DOMINO, dismissConsent, login, stats, submitEdit } from './helpers'

/**
 * #118 — the web build never writes a secret to any browser storage.
 *
 * Keys (and tokens/session vars) live in the tab's memory only: the storage
 * scan must find nothing in localStorage / sessionStorage / IndexedDB /
 * Cache Storage — not the key, not even its first 8 chars; a reload must
 * demand re-entry; an idle (or manual) wipe must make the next provider call
 * refuse until the key is entered again. And because a test that can only
 * pass proves nothing, the same disk grep RUNS AGAINST THE PLAINTEXT
 * MUTATION (`domino:webkey-store=plain`), which the e2e build enables via
 * the VITE_WEBKEY_ALLOW_PLAIN=1 build flag (playwright.config.ts) — a
 * release build omits it and ignores the value outright (unit-pinned in
 * webVault.test.ts). The mutation must make the grep FAIL.
 *
 * Runs against the production-mode build (build:web + vite preview) in
 * fresh contexts.
 */

const KEY = 'e2e-webkey-9f3ab7c1-notondisk'
const BASE_URL = 'http://127.0.0.1:8790/v1'

// A production bundle boot, a login round-trip and a leveldb flush are the
// slow parts here; on a loaded machine the fixed budgets starve them before
// the assertions ever speak. test.slow() triples the budgets, never the run.
test.beforeEach(() => test.slow())

/** Seed a clean origin once per context (reloads keep what the app stored). */
async function seedCleanOrigin(page: Page, extra: Record<string, string> = {}): Promise<void> {
  await page.addInitScript((seed) => {
    if (localStorage.getItem('domino:webkey-seeded')) return
    localStorage.clear()
    localStorage.setItem('domino:lang', 'ko')
    for (const [k, v] of Object.entries(seed)) localStorage.setItem(k, v)
    localStorage.setItem('domino:webkey-seeded', '1')
  }, extra)
}

/** Every needle occurrence across ALL web storages, as `where` labels. */
async function storageLeaks(page: Page, needle: string): Promise<string[]> {
  return page.evaluate(async (needle) => {
    const found: string[] = []
    const hit = (where: string, text: string | null | undefined): void => {
      if (typeof text === 'string' && text.includes(needle)) found.push(where)
    }
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i)!
      hit(`localStorage:${k}`, localStorage.getItem(k))
    }
    for (let i = 0; i < sessionStorage.length; i++) {
      const k = sessionStorage.key(i)!
      hit(`sessionStorage:${k}`, sessionStorage.getItem(k))
    }
    for (const db of await indexedDB.databases()) hit(`indexedDB:${db.name}`, db.name)
    for (const name of await caches.keys()) {
      const cache = await caches.open(name)
      for (const req of await cache.keys()) {
        hit(`cache-url:${req.url}`, req.url)
        const res = await cache.match(req)
        hit(`cache-body:${req.url}`, res ? await res.text() : null)
      }
    }
    return found
  }, needle)
}

/** No trace of the key anywhere the browser could persist it. */
async function expectNoKeyTrace(page: Page, key: string): Promise<void> {
  for (const needle of [key, key.slice(0, 8)]) {
    expect(await storageLeaks(page, needle)).toEqual([])
  }
  // The token the mock login stores is a secret too: no domino:token:* row,
  // no domino:sessionvars:* row may exist on disk-equivalent storage.
  const secretRows = await page.evaluate(
    () =>
      Object.keys(localStorage).filter(
        (k) => k.startsWith('domino:token:') || k.startsWith('domino:sessionvars:')
      )
  )
  expect(secretRows).toEqual([])
}

async function openSettings(page: Page): Promise<ReturnType<Page['locator']>> {
  // Landmark-scoped: a lock/error alert on screen carries its own "설정"
  // action button, and the page-level locator would resolve to both.
  await page.getByRole('banner').getByRole('button', { name: '설정', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '설정', exact: true })
  await expect(dialog).toBeVisible()
  return dialog
}

async function saveSettings(page: Page, dialog: ReturnType<Page['locator']>): Promise<void> {
  await dialog.getByRole('button', { name: '저장', exact: true }).click()
  await expect(dialog.getByText('저장됨')).toBeVisible()
}

async function enterKey(
  page: Page,
  opts: { baseUrl: string; model?: string; key: string }
): Promise<void> {
  const dialog = await openSettings(page)
  await dialog.getByLabel('Base URL').fill(opts.baseUrl)
  await dialog.getByLabel('모델').fill(opts.model ?? 'mock')
  await dialog.getByLabel('API 키').fill(opts.key)
  await saveSettings(page, dialog)
  await dialog.getByRole('button', { name: '닫기', exact: true }).click()
  await expect(dialog).toHaveCount(0)
}

async function openExampleFresh(page: Page): Promise<void> {
  await page.goto('/')
  await page.getByLabel('domino URL').fill(APP_DOMINO)
  await page.getByRole('button', { name: '열기' }).click()
  await dismissConsent(page)
  await expect(page.getByRole('heading', { name: /Sign in to ExampleCRM/ })).toBeVisible({
    timeout: 20_000
  })
}

test.describe('web session-only key (#118)', () => {
  test('a saved key touches no browser storage; reload demands re-entry', async ({ page }) => {
    await seedCleanOrigin(page)
    await page.goto('/')

    await enterKey(page, { baseUrl: BASE_URL, key: KEY })

    // Saved — and the key is nowhere the browser could persist it. The
    // non-secret config stays where it was, minus the apiKey field.
    await expectNoKeyTrace(page, KEY)
    const stored = await page.evaluate(() =>
      JSON.parse(localStorage.getItem('domino:llm-config') ?? '{}') as Record<string, unknown>
    )
    expect('apiKey' in stored).toBe(false)
    expect(stored.model).toBe('mock')

    // Reload: memory died with the tab — Settings reads as no key stored,
    // the field is empty, and storage is still clean.
    await page.reload()
    await expect(page.getByRole('heading', { name: 'Domino UI' })).toBeVisible()
    const dialog = await openSettings(page)
    await expect(dialog.getByText('등록된 키 없음')).toBeVisible()
    await expect(dialog.getByLabel('API 키')).toHaveValue('')
    await dialog.getByRole('button', { name: '닫기', exact: true }).click()

    // Re-entry: the key works for this session without ever persisting.
    await enterKey(page, { baseUrl: BASE_URL, key: KEY })
    await openExampleFresh(page)
    await login(page)
    await submitEdit(page, page.request, 'prove the memory key works')

    // After all that traffic: still nothing key-shaped left behind.
    await expectNoKeyTrace(page, KEY)
  })

  test('migration moves a plaintext key to memory and says so once', async ({ page }) => {
    await seedCleanOrigin(page, {
      'domino:llm-config': JSON.stringify({
        provider: 'chat_completions',
        baseUrl: BASE_URL,
        model: 'mock',
        apiKey: KEY
      }),
      'domino:token:ExampleCRM|http://127.0.0.1:8790': 'legacy-jwt'
    })
    await page.goto('/')

    // One-time notice: the plaintext was moved, not just deleted.
    await expect(page.getByText('키 저장 방식이 바뀌었습니다', { exact: true })).toBeVisible()
    await expectNoKeyTrace(page, KEY)
    const stored = await page.evaluate(() =>
      JSON.parse(localStorage.getItem('domino:llm-config') ?? '{}') as Record<string, unknown>
    )
    expect(stored.model).toBe('mock') // non-secrets survive the strip

    // The notice is one-shot, and after a reload the key must be re-entered.
    await page.reload()
    await expect(page.getByText('키 저장 방식이 바뀌었습니다')).toHaveCount(0)
    const dialog = await openSettings(page)
    await expect(dialog.getByText('등록된 키 없음')).toBeVisible()
  })

  test('manual and idle wipes refuse the next provider call until re-entry', async ({
    page,
    request
  }) => {
    // (the file-level test.slow() already grants this test its triple budget)
    // 0.2 min = 12s of quiet wipes the vault (a knob the user can set too).
    await seedCleanOrigin(page, { 'domino:key-idle': '0.2' })
    await page.goto('/')

    // Key in first (without one the boot turn would already be refused at
    // the default provider), then sign in: a real edit rides the memory key.
    await enterKey(page, { baseUrl: BASE_URL, key: KEY })
    await openExampleFresh(page)
    await login(page)
    await submitEdit(page, request, 'first edit with the memory key')

    // Manual wipe from Settings: the dialog's key line goes empty, the
    // app-level line explains, the web-only section is where the button is.
    const dialog = await openSettings(page)
    await expect(dialog.getByText('세션 키')).toBeVisible()
    await dialog.getByRole('button', { name: '키 비우기' }).click()
    await expect(dialog.getByLabel('API 키')).toHaveValue('')
    await expect(dialog.getByText('등록된 키 없음')).toBeVisible()
    await expect(page.getByText('키가 지워졌습니다', { exact: true })).toBeVisible()

    // A provider that cannot work key-less (not a loopback URL the dev
    // proxy may sign for): the next call is REFUSED client-side, the mock
    // never sees a second edit.
    await dialog.getByLabel('Base URL').fill('https://provider.invalid/v1')
    await saveSettings(page, dialog) // saving without a key IS the re-entry gate
    await dialog.getByRole('button', { name: '닫기', exact: true }).click()
    const before = (await stats(request)).edits
    await page.getByLabel('현재 화면 수정 요청').fill('must not reach the provider')
    await page.getByLabel('현재 화면 수정 요청').press('Enter')
    await expect(page.getByText('LLM 키가 아직 없습니다')).toBeVisible({ timeout: 10_000 })
    expect((await stats(request)).edits).toBe(before)
    await page
      .locator('[role="alert"]')
      .filter({ hasText: 'LLM 키가 아직 없습니다' })
      .getByRole('button', { name: '닫기' })
      .click()
    await expect(page.getByText('LLM 키가 아직 없습니다')).toHaveCount(0)

    // Idle wipe: re-enter the key, then simply stop interacting. The watch
    // ticks every 15s after 12s of quiet — allow several ticks on slow CPUs.
    await enterKey(page, { baseUrl: 'https://provider.invalid/v1', key: KEY })
    await expect(page.getByText('키가 지워졌습니다', { exact: true })).toBeVisible({
      timeout: 90_000
    })

    // And the call stays refused until the key is entered again.
    const beforeIdle = (await stats(request)).edits
    await page.getByLabel('현재 화면 수정 요청').fill('idle-wiped too')
    await page.getByLabel('현재 화면 수정 요청').press('Enter')
    await expect(page.getByText('LLM 키가 아직 없습니다')).toBeVisible({ timeout: 10_000 })
    expect((await stats(request)).edits).toBe(beforeIdle)
  })
})

/**
 * Disk inspection: a real browser profile (--user-data-dir) survives the
 * session as files — grep the whole profile dir (Local Storage leveldb,
 * IndexedDB, service worker registrations, Cache Storage) for the key.
 * The app URL is forced to explicit IPv4: the manually launched browser and
 * the preview server (bound to 127.0.0.1) must agree on one family.
 */
async function runProfileFlow(
  userDataDir: string,
  mutation: boolean,
  appUrl: string
): Promise<void> {
  const context = await chromium.launchPersistentContext(userDataDir, { headless: true })
  try {
    await context.addInitScript((muted) => {
      localStorage.clear()
      localStorage.setItem('domino:lang', 'ko')
      // The plaintext mutation (e2e build flag VITE_WEBKEY_ALLOW_PLAIN=1):
      // the vault persists exactly like the old localStorage version.
      if (muted) localStorage.setItem('domino:webkey-store', 'plain')
    }, mutation)
    const page = (await context.newPage()) as Page
    await page.goto(appUrl)
    await enterKey(page, { baseUrl: BASE_URL, key: KEY })
    // The app-side view is clean in BOTH builds for the scan itself…
    if (!mutation) {
      const stored = await page.evaluate(() => localStorage.getItem('domino:llm-config') ?? '')
      expect(stored).not.toContain(KEY)
    }
  } finally {
    // A clean close flushes leveldb — the on-disk state is what we grep.
    await context.close()
  }
}

function grepProfile(userDataDir: string): { status: number | null; files: string } {
  const res = spawnSync('grep', ['-rl', '--binary-files=text', KEY, userDataDir], {
    encoding: 'utf8'
  })
  return { status: res.status, files: res.stdout.trim() }
}

/** IPv4-literal twin of the fixture baseURL (the preview binds 127.0.0.1). */
function appUrlFor(baseURL: string | undefined): string {
  return (baseURL ?? 'http://127.0.0.1:5173').replace('localhost', '127.0.0.1')
}

test.describe('web key disk inspection (#118)', () => {
  test('a closed browser profile holds no trace of the entered key', async ({ baseURL }) => {
    const dir = mkdtempSync(join(tmpdir(), 'domino-webkey-profile-'))
    try {
      await runProfileFlow(dir, false, appUrlFor(baseURL))
      const hit = grepProfile(dir)
      expect(hit.files).toBe('')
      expect(hit.status).toBe(1) // grep exit 1: no match anywhere in the profile
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('the plaintext mutation build leaves the key in the profile (grep has teeth)', async ({
    baseURL
  }) => {
    const dir = mkdtempSync(join(tmpdir(), 'domino-webkey-mutant-'))
    try {
      await runProfileFlow(dir, true, appUrlFor(baseURL))
      const hit = grepProfile(dir)
      expect(hit.status).toBe(0) // the disk grep MUST find the plaintext…
      expect(hit.files).toContain('Local Storage') // …and it is the real store
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
