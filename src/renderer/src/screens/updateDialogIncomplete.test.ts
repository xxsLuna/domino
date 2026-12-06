import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { MESSAGES } from '../i18nMessages'

/**
 * The leftover-marker state of the update dialog, pinned without a browser:
 * a failed install attempt must surface its honest wording and a manual
 * GitHub re-download — and must NOT auto-reinstall, because the automatic
 * route is exactly what failed quietly. (The marker I/O behind this state
 * is pinned in shell-electron/updater.test.ts, against a temp userData.)
 */
const source = readFileSync(new URL('./UpdateDialog.tsx', import.meta.url), 'utf-8')

/** The render branch for `{ kind: 'incomplete' }`, from its guard to the next one. */
const incompleteBranch = (): string => {
  const start = source.indexOf("if (state.kind === 'incomplete')")
  expect(start, 'the dialog must have an incomplete-update branch').toBeGreaterThan(-1)
  const end = source.indexOf('const { info } = state', start)
  expect(end).toBeGreaterThan(start)
  return source.slice(start, end)
}

describe('incomplete-update state', () => {
  it('says the update did not complete, in every language, pointing at GitHub', () => {
    for (const [lang, dict] of Object.entries(MESSAGES)) {
      expect(dict['up.incompleteNote'], lang).toContain('GitHub')
      expect(dict['up.redownload'], lang).toContain('GitHub')
    }
    expect(MESSAGES.ko['up.incompleteNote']).toBe('업데이트가 완료되지 않았습니다 — GitHub에서 다시 받기')
    expect(MESSAGES.en['up.incompleteNote']).toBe(
      'The update did not complete — re-download it from GitHub'
    )
  })

  it('shows the note and a GitHub re-download button, and never auto-reinstalls', () => {
    const branch = incompleteBranch()
    expect(branch).toMatch(/t\('up\.incompleteNote'\)/) // the failure wording
    expect(branch).toMatch(/t\('up\.redownload'\)/) // the button label
    expect(branch).toMatch(/source\.openReleases\(\)/) // the button opens the releases page
    // No automatic retry from this branch: only the user's press acts.
    expect(branch).not.toMatch(/source\.install\(/)
    // Dismissing defers THAT version, so it does not nag every launch.
    expect(branch).toMatch(/skipVersion\(state\.attempt\.version\)/)
  })
})
