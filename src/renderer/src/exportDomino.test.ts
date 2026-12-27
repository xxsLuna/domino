import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DominoSaveError,
  EXPORT_DIR,
  dominoSaveFailureMessage,
  saveDominoFile
} from './exportDomino'

/**
 * The Android export path, without a phone: the confirmed root cause (a
 * write without `encoding` gets its UTF-8 text base64-decoded), the
 * write/share step split, the cleanup of a partial file, and which step an
 * error blames. The Galaxy S23 evidence was three 0-byte .domino files and
 * one generic banner — every test below exists so that situation can never
 * silently return. The runtime export and the Maker save both land in
 * saveDominoFile, so pinning this seam pins both paths. And since 0.8.1, it
 * also pins WHERE the write goes: the Data directory under the exports/
 * prefix, the one location the FileProvider paths file exposes to the share
 * sheet (the instrumented FileProviderContractTest proves the other half —
 * that filesDir/exports really is a provider root).
 */

const mocks = vi.hoisted(() => ({
  native: false,
  fs: {
    writeFile: vi.fn(),
    stat: vi.fn(),
    deleteFile: vi.fn(),
    readdir: vi.fn(),
    rmdir: vi.fn()
  },
  plugin: { chmod: vi.fn(), isSymlink: vi.fn() },
  share: { share: vi.fn() }
}))

vi.mock('./platform', () => ({ isNativeMobile: () => mocks.native }))
vi.mock('@capacitor/core', () => ({ registerPlugin: () => mocks.plugin }))
vi.mock('@capacitor/filesystem', () => ({
  Filesystem: mocks.fs,
  Directory: { Data: 'DATA', Cache: 'CACHE' },
  Encoding: { UTF8: 'utf8', ASCII: 'ascii', UTF16: 'utf16' }
}))
vi.mock('@capacitor/share', () => ({ Share: mocks.share }))

const TEXT = 'title: 팀 휴가함\nbody: board export\n비밀 본문 — the file contents'
const BYTES = new TextEncoder().encode(TEXT).length
// Where a write into filesDir/exports/ lands — an internal path, NOT the
// /storage/emulated/0 external dir that broke sharing in 0.8.1.
const URI = 'file:///data/user/0/ui.domino.runtime/files/exports/NotesBoard.domino'

beforeEach(() => {
  vi.clearAllMocks()
  mocks.native = true
  mocks.fs.writeFile.mockResolvedValue({ uri: URI })
  mocks.fs.stat.mockResolvedValue({ size: BYTES })
  mocks.fs.deleteFile.mockResolvedValue(undefined)
  mocks.fs.readdir.mockResolvedValue({ files: [] })
  mocks.fs.rmdir.mockResolvedValue(undefined)
  mocks.plugin.chmod.mockResolvedValue(undefined)
  mocks.plugin.isSymlink.mockResolvedValue({ symlink: false })
  mocks.share.share.mockResolvedValue({ activityType: '' })
  vi.spyOn(console, 'info').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('saveDominoFile on web/desktop', () => {
  it('both export variants click a real blob download and revoke the url', async () => {
    mocks.native = false
    const create = vi.fn((..._args: unknown[]): string => 'blob:fake')
    const revoke = vi.fn()
    vi.useFakeTimers()
    for (const name of ['Notes Board', 'Notes Board-app']) {
      const anchor: { href: string; download: string; clicks: number; click(): void } = {
        href: '',
        download: '',
        clicks: 0,
        click() {
          this.clicks++
        }
      }
      vi.stubGlobal('document', { createElement: () => anchor })
      vi.stubGlobal('URL', { createObjectURL: create, revokeObjectURL: revoke })
      create.mockClear()
      revoke.mockClear()
      await saveDominoFile(name, TEXT)
      expect(anchor.download).toBe(`${name}.domino`)
      expect(anchor.href).toBe('blob:fake')
      expect(anchor.clicks, name).toBe(1) // the click is the download
      expect((create.mock.calls[0][0] as Blob).size).toBe(new Blob([TEXT]).size)
      expect(mocks.fs.writeFile, name).not.toHaveBeenCalled()
      expect(mocks.share.share, name).not.toHaveBeenCalled()
      expect(revoke).not.toHaveBeenCalled()
      vi.advanceTimersByTime(1000)
      expect(revoke).toHaveBeenCalledWith('blob:fake')
    }
  })
})

describe('saveDominoFile on Android', () => {
  it('writes into filesDir/exports and shares the exact uri the write returned', async () => {
    await saveDominoFile('팀 휴가함', TEXT)
    expect(mocks.fs.writeFile).toHaveBeenCalledWith({
      path: 'exports/팀 휴가함.domino',
      data: TEXT,
      encoding: 'utf8',
      directory: 'DATA',
      recursive: true
    })
    expect(mocks.fs.stat).toHaveBeenCalledWith({
      path: 'exports/팀 휴가함.domino',
      directory: 'DATA'
    })
    expect(mocks.share.share).toHaveBeenCalledWith({
      title: '팀 휴가함.domino',
      url: URI,
      dialogTitle: '팀 휴가함.domino'
    })
    // #118-B: modes pinned right after the write, so the export does not
    // inherit the process umask — dir 0700, the fresh file 0600.
    expect(mocks.plugin.chmod).toHaveBeenCalledWith({ path: 'exports', mode: 0o700 })
    expect(mocks.plugin.chmod).toHaveBeenCalledWith({
      path: 'exports/팀 휴가함.domino',
      mode: 0o600
    })
    // #118-A: the sheet took the file, so the plaintext copy is gone — the
    // one delete for a happy path, never an external-directory one.
    expect(mocks.fs.deleteFile).toHaveBeenCalledTimes(1)
    expect(mocks.fs.deleteFile).toHaveBeenCalledWith({
      path: 'exports/팀 휴가함.domino',
      directory: 'DATA'
    })
  })

  it('lands on the provider root: the export dir is the exports entry, not external storage', async () => {
    // The 0.8.1 regression in one assertion: the write must target the
    // `exports` entry of res/xml/file_paths.xml — filesDir (Directory.Data)
    // plus the EXPORT_DIR prefix — because the share plugin turns the written
    // path into a URI through that one provider. The old Directory.External
    // sat in no configured root and the share sheet died with
    // "Failed to find configured root". The matching proof that the provider
    // really covers this directory is the instrumented
    // FileProviderContractTest#anExportInsideExportsBecomesAShareableUri.
    expect(EXPORT_DIR).toBe('exports')
    await saveDominoFile('NotesBoard', TEXT)
    const call = mocks.fs.writeFile.mock.calls[0][0]
    expect(call.directory).toBe('DATA') // filesDir, never EXTERNAL
    expect(call.path.startsWith(`${EXPORT_DIR}/`)).toBe(true)
    expect(mocks.fs.deleteFile.mock.calls.flat().join()).not.toContain('EXTERNAL')
  })

  it('pins the encoding: a write without UTF8 is the bug that broke 0.5.2', async () => {
    // Without `encoding`, the plugin treats the text as base64, creates the
    // file, and throws decoding it — the 0-byte files on the Galaxy S23.
    // This assertion must fail the test suite, not the phone.
    await saveDominoFile('NotesBoard', TEXT)
    const call = mocks.fs.writeFile.mock.calls[0][0]
    expect(call.encoding).toBe('utf8')
    // And it is the text passed straight through, not hand-baked base64.
    expect(call.data).toBe(TEXT)
  })

  it('collapses the characters the filesystem refuses out of the file name', async () => {
    await saveDominoFile('a/b\\c:d*e?f"g<h>i', TEXT)
    expect(mocks.fs.writeFile.mock.calls[0][0].path).toBe('exports/a-b-c-d-e-f-g-h-i.domino')
  })

  it('a name full of control characters lands on a path with none left', async () => {
    // #118-B: \n smuggles a line break, \0 truncates — neither may survive
    // the sanitize, because both ride on into provider paths.
    await saveDominoFile('a\nb\x00c\x1fd', TEXT)
    const path = mocks.fs.writeFile.mock.calls[0][0].path as string
    expect(path).toBe('exports/a-b-c-d.domino')
    // The literal word is safe too: no byte below 0x20 anywhere in it.
    // eslint-disable-next-line no-control-regex -- the rule this test proves
    expect(/[\x00-\x1f]/.test(path)).toBe(false)
  })

  it('a write that throws is a WRITE failure and its leftover is deleted', async () => {
    mocks.fs.writeFile.mockRejectedValue(new Error('bad base-64'))
    const err = await saveDominoFile('NotesBoard', TEXT).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(DominoSaveError)
    expect((err as DominoSaveError).phase).toBe('write')
    expect((err as DominoSaveError).reason).toContain('bad base-64')
    expect(mocks.fs.deleteFile).toHaveBeenCalledWith({
      path: 'exports/NotesBoard.domino',
      directory: 'DATA'
    })
    expect(mocks.share.share).not.toHaveBeenCalled()
  })

  it('a 0-byte leftover from a silent failed write fails the write step too', async () => {
    mocks.fs.stat.mockResolvedValue({ size: 0 })
    const err = await saveDominoFile('NotesBoard', TEXT).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(DominoSaveError)
    expect((err as DominoSaveError).phase).toBe('write')
    expect((err as DominoSaveError).reason).toContain('wrote 0 of')
    expect(mocks.fs.deleteFile).toHaveBeenCalled()
    expect(mocks.share.share).not.toHaveBeenCalled()
  })

  it('catches a short write, not just an empty one: chars are not bytes', async () => {
    // A size counted in characters would look "written" for this Korean text
    // while the bytes fell short.
    expect(TEXT.length).toBeLessThan(BYTES)
    mocks.fs.stat.mockResolvedValue({ size: TEXT.length })
    const err = await saveDominoFile('NotesBoard', TEXT).catch((e: unknown) => e)
    expect((err as DominoSaveError).reason).toContain(`of ${BYTES} bytes`)
    expect(mocks.fs.deleteFile).toHaveBeenCalled()
  })

  it('dismissing the share sheet is an answer, not a failure — and still cleans up', async () => {
    mocks.share.share.mockRejectedValue(new Error('Share canceled'))
    await expect(saveDominoFile('NotesBoard', TEXT)).resolves.toBeUndefined()
    // #118-A: a dismissed sheet leaves no reason for the plaintext copy to
    // stand — the user chose not to share it, the file goes with the sheet.
    expect(mocks.fs.deleteFile).toHaveBeenCalledWith({
      path: 'exports/NotesBoard.domino',
      directory: 'DATA'
    })
  })

  it('a failing share blames the SHARE step and leaves the file to the boot sweep', async () => {
    mocks.share.share.mockRejectedValue(new Error('Unsupported url'))
    const err = await saveDominoFile('NotesBoard', TEXT).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(DominoSaveError)
    expect((err as DominoSaveError).phase).toBe('share')
    expect((err as DominoSaveError).reason).toContain('Unsupported url')
    // No cleanup here: a failed share's leftover is the startup sweep's
    // problem (nativeExport.sweepExports), not this call's.
    expect(mocks.fs.deleteFile).not.toHaveBeenCalled()
  })

  it('the console lines carry step, directory and byte length — never the file text', async () => {
    await saveDominoFile('NotesBoard', TEXT)
    const infos = (console.info as ReturnType<typeof vi.fn>).mock.calls.flat().join('\n')
    expect(infos).toContain('write=ok dir=exports')
    expect(infos).toContain(`bytes=${BYTES}`)

    mocks.fs.writeFile.mockRejectedValue(new Error('bad base-64'))
    await saveDominoFile('NotesBoard', TEXT).catch(() => undefined)
    const warns = (console.warn as ReturnType<typeof vi.fn>).mock.calls.flat().join('\n')
    expect(warns).toContain('write=fail dir=exports')
    expect(warns).toContain(`bytes=${BYTES}`)
    expect(warns).toContain('bad base-64')
    expect(warns).not.toContain('board export') // contents stay out of the log
  })

  it('the share=ok line reports the cleanup the delete ACTUALLY did (#129)', async () => {
    // `cleanup=deleted` used to print BEFORE the unlink — so a failed
    // unlink still logged a deletion that never happened, and the sweep's
    // leftover looked like a phantom in the log. The line now follows the
    // unlink and says which way it went.
    await saveDominoFile('NotesBoard', TEXT)
    const infos = (console.info as ReturnType<typeof vi.fn>).mock.calls.flat().join('\n')
    expect(infos).toContain('share=ok dir=exports')
    expect(infos).toContain('cleanup=deleted')
    const deleteOrder = mocks.fs.deleteFile.mock.invocationCallOrder[0]
    const logOrder = (console.info as ReturnType<typeof vi.fn>).mock.invocationCallOrder.at(-1)!
    expect(logOrder, 'the line lands after the unlink').toBeGreaterThan(deleteOrder)

    // A failed unlink is honest now: no deletion is claimed, the leftover
    // is named, and the save itself still resolves — the share succeeded.
    mocks.fs.deleteFile.mockRejectedValueOnce(new Error('EBUSY: resource busy'))
    await expect(saveDominoFile('NotesBoard', TEXT)).resolves.toBeUndefined()
    const after = (console.info as ReturnType<typeof vi.fn>).mock.calls.flat().join('\n')
    const second = after.slice(infos.length)
    expect(second).not.toContain('cleanup=deleted')
    expect(second).toContain('cleanup=left')
    expect(second).toContain('EBUSY')
  })

  it('clips a runaway error message out of the banner', async () => {
    mocks.share.share.mockRejectedValue(new Error('x'.repeat(500)))
    const err = await saveDominoFile('NotesBoard', TEXT).catch((e: unknown) => e)
    expect((err as DominoSaveError).reason.length).toBeLessThanOrEqual(200)
    expect((err as DominoSaveError).reason.endsWith('…')).toBe(true)
  })
})

describe('dominoSaveFailureMessage', () => {
  const translate = (key: string): string => key

  it('blames the write step in its own translated line', () => {
    const err = new DominoSaveError('write', 'CapacitorException: bad base-64')
    // Phrase + reason are separate channels: the phrase carries no raw text.
    expect(dominoSaveFailureMessage(err, translate)).toEqual({
      message: 'rt.exportWriteFail',
      detail: 'CapacitorException: bad base-64'
    })
  })

  it('blames the share step in its own translated line', () => {
    const err = new DominoSaveError('share', 'CapacitorException: Unsupported url')
    expect(dominoSaveFailureMessage(err, translate)).toEqual({
      message: 'rt.exportShareFail',
      detail: 'CapacitorException: Unsupported url'
    })
  })

  it('leaves a source-load failure to the caller — the source-missing line stands', () => {
    // The Galaxy S23 showed the source-missing banner for a WRITE failure.
    // A failure that is not a save step (the definition could not be read)
    // must keep reporting exactly that message, never a write error.
    const loadFailure = new Error('404 Not Found')
    expect(dominoSaveFailureMessage(loadFailure, translate)).toBeNull()
  })
})
