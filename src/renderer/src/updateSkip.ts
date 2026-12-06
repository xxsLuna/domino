/**
 * "Later" in the update dialog means: do not offer THIS version again for
 * the rest of the run (the answer is remembered per version, the app never
 * blocks on it). One sessionStorage key per version, storing WHEN it was
 * deferred — so a newer release asks again, Settings can still open the
 * dialog for a skipped version, and the settings icon carries a reminder
 * dot for 24 hours after a deferral. The deferral is session-scoped on
 * purpose: closing the app closes the question, and the next launch may
 * ask again rather than stay silently skipped forever.
 */

const PREFIX = 'update.skip.'

/** The reminder window for the settings-icon dot. */
export const DOT_WINDOW_MS = 24 * 60 * 60 * 1000

/** The storage key that records the skip for one version. */
export function skipKey(version: string): string {
  return `${PREFIX}${version}`
}

/** Whether the user already deferred this version this session. */
export function isSkipped(version: string): boolean {
  try {
    return window.sessionStorage.getItem(skipKey(version)) !== null
  } catch {
    return false // storage off (private mode): asking again is the safe answer
  }
}

/** Remember "later" for this version, with the time it was deferred. */
export function skipVersion(version: string): void {
  try {
    window.sessionStorage.setItem(skipKey(version), String(Date.now()))
  } catch {
    /* a skip that cannot persist just asks again next session */
  }
}

/**
 * Whether any update was deferred within the last 24 hours: the settings
 * icon shows a dot while this is true, so "later" keeps a visible way back
 * that fades on its own once the reminder has done its job.
 */
export function hasRecentSkip(now = Date.now()): boolean {
  try {
    const { sessionStorage } = window
    for (let i = 0; i < sessionStorage.length; i++) {
      const key = sessionStorage.key(i)
      if (!key?.startsWith(PREFIX)) continue
      const at = Number(sessionStorage.getItem(key))
      if (Number.isFinite(at) && now - at < DOT_WINDOW_MS) return true
    }
    return false
  } catch {
    return false
  }
}
