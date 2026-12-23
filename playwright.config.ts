import { defineConfig } from '@playwright/test'

/**
 * E2E runs against the built web app + the mock server. Locally an already
 * running dev server (port 5173) and mock (8790) are reused; in CI both are
 * started fresh (build:web + vite preview).
 *
 * E2E_PORT overrides the app port for parallel worktrees whose 5173 is
 * already held by a reused (possibly foreign-build) preview server. The
 * preview binds explicit IPv4: the disk-inspection spec drives a manually
 * launched browser, and a dual-family "localhost" would make that flaky.
 */
const PORT = Number(process.env.E2E_PORT ?? 5173)
const ORIGIN = `http://localhost:${PORT}`

export default defineConfig({
  testDir: './e2e',
  timeout: 60_000,
  expect: { timeout: 10_000 },
  // The mock keeps process-global counters; tests assert deltas, so stay serial.
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? 'github' : 'list',
  use: {
    baseURL: ORIGIN,
    screenshot: 'only-on-failure',
    trace: 'retain-on-failure'
  },
  webServer: [
    {
      // `env` instead of a `PORT=… node` prefix: that form fails under Windows cmd.
      command: 'node samples/mock-server.mjs',
      env: { PORT: '8790' },
      url: 'http://127.0.0.1:8790/stats',
      reuseExistingServer: !process.env.CI,
      timeout: 30_000
    },
    {
      // VITE_WEBKEY_ALLOW_PLAIN=1: the e2e build keeps the plaintext
      // mutation switch (webVault) so the disk-inspection spec can contrast
      // the old behavior; a release build of this same command ships without
      // it and ignores the setting outright.
      command: `npm run build:web && npx vite preview --config vite.web.config.ts --host 127.0.0.1 --port ${PORT} --strictPort`,
      env: { VITE_WEBKEY_ALLOW_PLAIN: '1' },
      url: ORIGIN,
      reuseExistingServer: !process.env.CI,
      timeout: 180_000
    }
  ]
})
