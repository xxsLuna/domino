/**
 * "Later" in the update dialog means: do not offer THIS version again for
 * the rest of the run (the answer is remembered per version, the app never
 * blocks on it). One sessionStorage key per version, storing WHEN it was
 * deferred — so a newer release asks again and Settings can still open the
 * dialog for a skipped version. The deferral is session-scoped on purpose:
 * closing the app closes the question, and the next launch may ask again
 * rather than stay silently skipped forever (the localStorage trap for
 * security updates). The way back inside a session is Settings → About.
 */

const PREFIX = 'update.skip.'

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
