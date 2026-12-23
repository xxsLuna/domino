import { registerPlugin } from '@capacitor/core'

/**
 * Housekeeping for the Android export directory (issue #118, part A/B of the
 * web-key session's follow-up scope).
 *
 * An export written for the share sheet is a plaintext copy of a domino:
 * until now it sat in filesDir/exports/ forever, and its modes rode on the
 * platform's default umask. Two changes live here:
 *
 * - the modes are PINNED after every write — exports/ is chmod 0700 and each
 *   fresh file 0600, through the app's own DominoExport plugin (the
 *   Filesystem plugin has no chmod), so no umask assumption remains;
 * - a startup SWEEP takes whatever a dead session left behind (a share that
 *   died before its own cleanup): everything in exports/ goes except the
 *   single newest regular file, and a symlink goes unconditionally — every
 *   entry is probed with lstat BEFORE any directory branching, so a link to
 *   a directory is deleted as a link and a recursive rmdir never follows
 *   one into the target's tree.
 *
 * Every path handed to a delete is rebuilt from readdir's `name` under the
 * `exports/` prefix; nothing a listing calls `path` or `uri` is trusted.
 */

/**
 * The filesDir subdirectory an export lands in. One word shared by four
 * promises: the write in exportDomino, the chmod/symlink guards of
 * DominoExportPlugin.java, the `exports` entry of res/xml/file_paths.xml,
 * and the instrumented FileProviderContractTest that proves a file in that
 * directory really becomes a shareable URI.
 */
export const EXPORT_DIR = 'exports'

/** Pinned modes: a private dir holding private files, whatever the umask. */
export const EXPORT_DIR_MODE = 0o700
export const EXPORT_FILE_MODE = 0o600

interface DominoExportPlugin {
  /** chmod(path, mode) on the real filesDir/exports subtree; rejects on refusal. */
  chmod(options: { path: string; mode: number }): Promise<void>
  /** lstat-based truth: is this entry a symbolic link? */
  isSymlink(options: { path: string }): Promise<{ symlink: boolean }>
}

let plugin: DominoExportPlugin | undefined

function exportPlugin(): DominoExportPlugin {
  if (!plugin) plugin = registerPlugin<DominoExportPlugin>('DominoExport')
  return plugin
}

/**
 * Pin the modes an export depends on: the directory 0700, the freshly
 * written file 0600. Throws only when the platform refuses outright — the
 * caller decides how loud that is.
 */
export async function secureExport(filePath: string): Promise<void> {
  const p = exportPlugin()
  await p.chmod({ path: EXPORT_DIR, mode: EXPORT_DIR_MODE })
  await p.chmod({ path: filePath, mode: EXPORT_FILE_MODE })
}

export interface SweepReport {
  /** Entry names removed from exports/ (basenames, never paths). */
  deleted: string[]
  /** Basename of the single newest regular file that stays, if any. */
  kept: string | null
}

/**
 * Startup sweep of filesDir/exports/: keep the newest regular file, delete
 * everything else. Never throws — a sweep that cannot run today runs at the
 * next boot; what it must never do is delete OUTSIDE exports/ or follow a
 * symlink's content.
 */
export async function sweepExports(): Promise<SweepReport> {
  const { Directory, Filesystem } = await import('@capacitor/filesystem')
  const report: SweepReport = { deleted: [], kept: null }
  let names: { name: string; type: 'directory' | 'file'; mtime: number }[]
  try {
    const listing = await Filesystem.readdir({ path: EXPORT_DIR, directory: Directory.Data })
    names = listing.files.map((f) => ({
      name: f.name,
      type: f.type === 'directory' ? ('directory' as const) : ('file' as const),
      mtime: typeof f.mtime === 'number' ? f.mtime : 0 // undated: oldest, so it is not kept
    }))
  } catch {
    return report // no exports/ at all: this install has never exported
  }
  const plain: typeof names = []
  for (const entry of names) {
    const path = `${EXPORT_DIR}/${entry.name}`
    // The symlink probe runs FIRST for every entry, before any directory
    // branching: readdir sees a link-to-a-directory as a directory (its
    // stat follows), and a recursive rmdir through that link would empty
    // the target's tree — a sweep deletes links, never their contents.
    let symlink: boolean
    try {
      symlink = (await exportPlugin().isSymlink({ path })).symlink
    } catch {
      symlink = true // vanished or unreadable metadata: fail closed, nothing to keep
    }
    if (symlink) {
      // Deleting a link deletes the link; its target is never followed.
      await Filesystem.deleteFile({ path, directory: Directory.Data }).catch(() => undefined)
      report.deleted.push(entry.name)
      continue
    }
    if (entry.type === 'directory') {
      // Stray subdirectory: plaintext exports hide well inside trees.
      await Filesystem.rmdir({ path, directory: Directory.Data, recursive: true }).catch(
        () => undefined
      )
      report.deleted.push(entry.name)
      continue
    }
    plain.push(entry)
  }
  plain.sort((a, b) => b.mtime - a.mtime)
  report.kept = plain.length > 0 ? plain[0].name : null
  for (const stale of plain.slice(1)) {
    await Filesystem.deleteFile({
      path: `${EXPORT_DIR}/${stale.name}`,
      directory: Directory.Data
    }).catch(() => undefined)
    report.deleted.push(stale.name)
  }
  return report
}
