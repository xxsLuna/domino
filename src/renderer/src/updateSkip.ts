/**
 * "Later" in the update dialog means: do not offer THIS version again (the
 * answer is remembered per version, the app never blocks on it). One
 * localStorage key per version, storing WHEN it was deferred — so a newer
 * release asks again, Settings can still open the dialog for a skipped
 * version, and the settings icon carries a reminder dot for 24 hours after
 * a deferral before going quiet for good.
 */

const PREFIX = 'update.skip.'

/** The reminder window for the settings-icon dot. */
export const DOT_WINDOW_MS = 24 * 60 * 60 * 1000

/** The storage key that records the skip for one version. */
export function skipKey(version: string): string {
  return `${PREFIX}${version}`
}

/** Whether the user already deferred this version. */
export function isSkipped(version: string): boolean {
  try {
    return window.localStorage.getItem(skipKey(version)) !== null
  } catch {
    return false // storage off (private mode): asking again is the safe answer
  }
}

/** Remember "later" for this version, with the time it was deferred. */
export function skipVersion(version: string): void {
  try {
    window.localStorage.setItem(skipKey(version), String(Date.now()))
  } catch {
    /* a skip that cannot persist just asks again next launch */
  }
}

/**
 * Whether any update was deferred within the last 24 hours: the settings
 * icon shows a dot while this is true, so "later" keeps a visible way back
 * that fades on its own once the reminder has done its job.
 */
export function hasRecentSkip(now = Date.now()): boolean {
  try {
    const { localStorage } = window
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i)
      if (!key?.startsWith(PREFIX)) continue
      const at = Number(localStorage.getItem(key))
      if (Number.isFinite(at) && now - at < DOT_WINDOW_MS) return true
    }
    return false
  } catch {
    return false
  }
}
