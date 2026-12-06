/**
 * "Later" in the update dialog means: do not offer THIS version again for
 * the rest of the session (or after a restart — the answer is remembered
 * per version, the app never blocks on it). One localStorage key per
 * version, so a newer release asks again and Settings can still open the
 * dialog for a skipped version when the user goes looking for updates.
 */

const PREFIX = 'update.skip.'

/** The storage key that records the skip for one version. */
export function skipKey(version: string): string {
  return `${PREFIX}${version}`
}

/** Whether the user already deferred this version. */
export function isSkipped(version: string): boolean {
  try {
    return window.localStorage.getItem(skipKey(version)) === '1'
  } catch {
    return false // storage off (private mode): asking again is the safe answer
  }
}

/** Remember "later" for this version. */
export function skipVersion(version: string): void {
  try {
    window.localStorage.setItem(skipKey(version), '1')
  } catch {
    /* a skip that cannot persist just asks again next launch */
  }
}
