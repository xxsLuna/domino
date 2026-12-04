import { statSync } from 'node:fs'

/**
 * Whether a path the OS handed us names a file we could actually open — an
 * existing regular file. A folder named `deck.domino` and a path deleted
 * between the launch and this check both answer false, so the caller ignores
 * them exactly like a foreign argument: the app just focuses instead of
 * handing the loader something that fails with a confusing error.
 *
 * One stat, no dependencies. Every failure — missing, unreadable, directory —
 * is a false, not an exception. This is the filesystem seam the pure argv
 * scan (openFileArg.ts) and the open-file hand-off in main.ts share, kept
 * separate so both sides stay testable.
 */
export function isExistingFile(filePath: string): boolean {
  try {
    return statSync(filePath).isFile()
  } catch {
    return false
  }
}
