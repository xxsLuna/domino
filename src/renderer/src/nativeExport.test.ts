import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * #118-A — the exports/ startup sweep, on mocked Filesystem plates: a share
 * that died leaves its plaintext behind, and the next boot trims the pile to
 * the single newest regular file. The delete arguments are part of the
 * contract: every one of them must sit under exports/ in the app's own Data
 * directory — a sweep that reaches outside exports/ could delete someone
 * else's data through a listing it trusts too easily.
 */

const mocks = vi.hoisted(() => ({
  fs: { deleteFile: vi.fn(), rmdir: vi.fn(), readdir: vi.fn() },
  plugin: { chmod: vi.fn(), isSymlink: vi.fn() }
}))

vi.mock('@capacitor/core', () => ({ registerPlugin: () => mocks.plugin }))
vi.mock('@capacitor/filesystem', () => ({
  Filesystem: mocks.fs,
  Directory: { Data: 'DATA', Cache: 'CACHE' },
  Encoding: { UTF8: 'utf8' }
}))

import { EXPORT_DIR, EXPORT_DIR_MODE, EXPORT_FILE_MODE, secureExport, sweepExports } from './nativeExport'

const file = (name: string, mtime: number) => ({
  name,
  type: 'file' as const,
  size: 10,
  mtime,
  uri: `file:///data/user/0/ui.domino.runtime/files/exports/${name}`
})

beforeEach(() => {
  vi.clearAllMocks()
  mocks.fs.deleteFile.mockResolvedValue(undefined)
  mocks.fs.rmdir.mockResolvedValue(undefined)
  mocks.fs.readdir.mockResolvedValue({ files: [] })
  mocks.plugin.chmod.mockResolvedValue(undefined)
  mocks.plugin.isSymlink.mockResolvedValue({ symlink: false })
})

describe('secureExport (#118-B)', () => {
  it('pins the directory at 0700 and the fresh file at 0600', async () => {
    await secureExport(`${EXPORT_DIR}/NotesBoard.domino`)
    expect(mocks.plugin.chmod).toHaveBeenCalledWith({ path: 'exports', mode: EXPORT_DIR_MODE })
    expect(mocks.plugin.chmod).toHaveBeenCalledWith({
      path: 'exports/NotesBoard.domino',
      mode: EXPORT_FILE_MODE
    })
    // The literal modes, not umask arithmetic borrowed from the caller.
    expect(EXPORT_DIR_MODE).toBe(0o700)
    expect(EXPORT_FILE_MODE).toBe(0o600)
  })
})

describe('sweepExports (#118-A)', () => {
  it('keeps exactly the newest regular file and deletes the older ones', async () => {
    mocks.fs.readdir.mockResolvedValue({
      files: [file('old.domino', 100), file('newest.domino', 300), file('mid.domino', 200)]
    })
    const report = await sweepExports()
    expect(report.kept).toBe('newest.domino')
    expect(report.deleted.sort()).toEqual(['mid.domino', 'old.domino'])
  })

  it('deletes the leftover of a share that rejected: it is no longer the newest', async () => {
    // The full story in one run: the reject left `rejected.domino` standing
    // (the failing share keeps it), a later export died too (or its delete
    // raced the crash) — the sweep takes what a session did not clean, and
    // only the newest file survives a sweep in exports/.
    mocks.fs.readdir.mockResolvedValue({
      files: [file('rejected.domino', 10), file('current.domino', 400)]
    })
    const report = await sweepExports()
    const deletedPaths = mocks.fs.deleteFile.mock.calls.map((c) => (c[0] as { path: string }).path)
    expect(deletedPaths).toContain('exports/rejected.domino')
    expect(report.kept).toBe('current.domino')
  })

  it('never hands a delete an argument outside exports/ (not even a listing uri)', async () => {
    mocks.fs.readdir.mockResolvedValue({
      files: [
        file('a.domino', 1),
        file('b.domino', 2),
        { ...file('sub', 3), type: 'directory' as const },
        { ...file('c.domino', 4), uri: 'file:///storage/emulated/0/Download/c.domino' }
      ]
    })
    await sweepExports()
    // Newest (c.domino, mtime 4) is kept; a.domino, b.domino and the stray
    // directory go — and every removal names exports/ as its own words,
    // never the listing's path/uri fields.
    for (const call of mocks.fs.deleteFile.mock.calls) {
      const arg = call[0] as { path: string; directory: string }
      expect(arg.path.startsWith('exports/')).toBe(true)
      expect(arg.directory).toBe('DATA')
      expect(arg.path).not.toContain('EXTERNAL')
    }
    for (const call of mocks.fs.rmdir.mock.calls) {
      const arg = call[0] as { path: string; directory: string }
      expect(arg.path).toBe('exports/sub')
      expect(arg.directory).toBe('DATA')
    }
  })

  it('a symlink that points at a DIRECTORY goes as a link, never as a tree', async () => {
    // readdir follows the link and reports type 'directory' — if the sweep
    // branched on that type first, rmdir(recursive) would delete THROUGH
    // the link. The lstat probe runs first, so only the link itself goes
    // and the target's contents stay untouched (rmdir never sees the path).
    mocks.fs.readdir.mockResolvedValue({
      files: [{ ...file('tree-link', 700), type: 'directory' as const }]
    })
    mocks.plugin.isSymlink.mockResolvedValue({ symlink: true })
    const report = await sweepExports()
    expect(mocks.fs.deleteFile).toHaveBeenCalledWith({
      path: 'exports/tree-link',
      directory: 'DATA'
    })
    expect(mocks.fs.rmdir).not.toHaveBeenCalled()
    expect(report.kept).toBeNull()
    expect(report.deleted).toEqual(['tree-link'])
  })

  it('drops a symlink unconditionally — even the newest entry, content unread', async () => {
    // The link points at yesterday's world-readable copy; what it contains
    // is none of the sweep's business. isSymlink is the only probe, so the
    // sweep never reads (or keeps) through a link.
    mocks.fs.readdir.mockResolvedValue({
      files: [file('link.domino', 500), file('plain.domino', 100)]
    })
    mocks.plugin.isSymlink.mockImplementation(async ({ path }: { path: string }) => ({
      symlink: path === 'exports/link.domino'
    }))
    const report = await sweepExports()
    expect(mocks.fs.deleteFile).toHaveBeenCalledWith({
      path: 'exports/link.domino',
      directory: 'DATA'
    })
    // The symlink WAS the newest; the plain file survives despite losing
    // the mtime race — a link is never the file to keep.
    expect(report.kept).toBe('plain.domino')
    expect(report.deleted).toContain('link.domino')
  })

  it('a vanished entry during the sweep is deleted, not kept on hope', async () => {
    // lstat rejects (raced deletion / unreadable metadata): fail closed —
    // something the sweep cannot confirm as a plain file cannot be "the one"
    // to keep.
    mocks.fs.readdir.mockResolvedValue({ files: [file('ghost.domino', 900)] })
    mocks.plugin.isSymlink.mockRejectedValue(new Error('ENOENT'))
    const report = await sweepExports()
    expect(mocks.fs.deleteFile).toHaveBeenCalledWith({
      path: 'exports/ghost.domino',
      directory: 'DATA'
    })
    expect(report.kept).toBeNull()
  })

  it('an install that never exported anything sweeps quietly', async () => {
    mocks.fs.readdir.mockRejectedValue(new Error('Directory not found'))
    const report = await sweepExports()
    expect(report).toEqual({ deleted: [], kept: null })
    expect(mocks.fs.deleteFile).not.toHaveBeenCalled()
  })
})
