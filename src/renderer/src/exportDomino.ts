import { isNativeMobile } from './platform'
import { EXPORT_DIR, secureExport } from './nativeExport'
import type { BannerError } from './llmError'

/**
 * Saving an exported .domino (the runtime's export chooser and the maker's
 * save both land here).
 *
 * Browser/Electron: a blob-URL `<a download>` click, exactly as always.
 * Android: the WebView drops those clicks silently — no download listener is
 * installed, and a blob URL cannot be fetched natively anyway — so the phone
 * shell writes the text into the app's own directory (no storage permission
 * needed, none requested) and hands the file to the system share sheet, where
 * the user picks Files, Drive, mail, whatever.
 *
 * Where the file lands on Android is itself a contract (the 0.8.1 regression):
 * the share sheet reads the written path through the app's FileProvider, whose
 * paths file exposes ONLY subtrees of filesDir — so the write goes to
 * filesDir/exports/ (`Directory.Data` + a fixed prefix), the one directory the
 * provider's `exports` entry covers. The old external files dir
 * (`Directory.External`) sat outside every configured root and the share died
 * with "Failed to find configured root". The modes are pinned, not inherited:
 * secureExport (nativeExport) chmods the directory 0700 and the file 0600
 * immediately after the write, and when the sheet is done — shared or
 * dismissed — the plaintext copy is deleted; a failed share's leftover is
 * swept by the next boot's sweepExports.
 *
 * The write must say `encoding: UTF8`. Without it the plugin treats `data`
 * as base64, opens the file, and only then dies decoding UTF-8 text as base64
 * — which is how 0.5.x left three 0-byte .domino files and a share-less,
 * generic-banner failure on a real phone. The write and the share are also
 * separate steps, and a failure says WHICH one failed (see DominoSaveError),
 * with the directory, byte count and the error's own name/message on the app
 * console — never the file contents.
 */

/** Which step of a native save failed. */
export type DominoSavePhase = 'write' | 'share'

/**
 * The filesDir subdirectory an export lands in — it lives with its cleanup
 * (nativeExport) and is re-exported here because every consumer of a save
 * already imports this module. The one word is kept honest by four parties:
 * the write below, the guards of DominoExportPlugin.java, the `exports`
 * entry of res/xml/file_paths.xml, and the instrumented
 * FileProviderContractTest that proves a file in that directory really
 * becomes a shareable URI.
 */
export { EXPORT_DIR } from './nativeExport'

/**
 * A failed save, tagged with the step that failed and the underlying error.
 * Callers translate the step (rt.exportWriteFail / rt.exportShareFail); a
 * plain error (e.g. the source could not be re-read) is NOT one of these,
 * so the "source missing" message stays reserved for source failures.
 */
export class DominoSaveError extends Error {
  readonly phase: DominoSavePhase
  readonly reason: string
  constructor(phase: DominoSavePhase, reason: string) {
    super(`domino save failed at ${phase}: ${reason}`)
    this.name = 'DominoSaveError'
    this.phase = phase
    this.reason = reason
  }
}

/**
 * The banner text for a failed save, or null when the failure is NOT a
 * save-step failure (a source-load error, e.g.) — the caller then shows its
 * existing "source unavailable" message. `translate` is the i18n `t`.
 */
export function dominoSaveFailureMessage(
  err: unknown,
  translate: (key: string, params?: Record<string, string | number>) => string
): BannerError | null {
  if (!(err instanceof DominoSaveError)) return null
  // The phrase stays in the UI language; the native plugin's own words
  // (`reason`, English by nature) become the collapsed technical line.
  return {
    message: translate(err.phase === 'write' ? 'rt.exportWriteFail' : 'rt.exportShareFail'),
    detail: err.reason
  }
}

/** name: message, clipped — error details go on the banner and the console. */
function reasonOf(err: unknown): string {
  const e = err as { name?: unknown; message?: unknown } | null
  const name = typeof e?.name === 'string' ? e.name : 'Error'
  const message = String(e?.message ?? err ?? 'unknown failure')
  const text = `${name}: ${message}`
  return text.length > 200 ? `${text.slice(0, 199)}…` : text
}

export async function saveDominoFile(name: string, text: string): Promise<void> {
  if (!isNativeMobile()) {
    const url = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }))
    const a = document.createElement('a')
    a.href = url
    a.download = `${name}.domino`
    a.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
    return
  }
  // A domino's own name may carry anything — the file name gets the
  // characters a filesystem (or a FAT-compliant provider) refuses collapsed
  // away: the classic set plus every path control character (\n, \0…), so a
  // domino name can never smuggle line breaks or truncation into the path.
  // eslint-disable-next-line no-control-regex -- control chars are the point
  const fileName = `${name.replace(/[/\\:*?"<>|\x00-\x1f]/g, '-')}.domino`
  const [{ Filesystem, Directory, Encoding }, { Share }] = await Promise.all([
    import('@capacitor/filesystem'),
    import('@capacitor/share')
  ])
  const bytes = new TextEncoder().encode(text).length
  // The write step, into filesDir/exports/ — the Data directory plus the
  // fixed `exports/` prefix, the one location res/xml/file_paths.xml exposes
  // as the `exports` root the share plugin's getUriForFile accepts. `encoding`
  // is the fix: absent, the plugin base64-decodes the text after already
  // creating the file. The byte check catches the empty-or-short file anyway,
  // and its leftover is deleted — the app's directory never keeps a 0-byte
  // .domino.
  const exportPath = `${EXPORT_DIR}/${fileName}`
  let writtenUri: string
  try {
    const written = await Filesystem.writeFile({
      path: exportPath,
      data: text,
      encoding: Encoding.UTF8,
      directory: Directory.Data, // filesDir: private, and inside the provider's exports root
      recursive: true // creates exports/ on first use; secureExport pins its 0700
    })
    writtenUri = written.uri
    // Pin the modes now, while we hold the path: exports/ 0700, this file
    // 0600 — explicit, not "whatever the process umask felt like". A refusal
    // is logged but does not sink the save: the bytes are written and the
    // share can still succeed, and every Android device we target creates
    // filesDir entries private anyway.
    try {
      await secureExport(exportPath)
    } catch (permErr) {
      console.warn(
        `[domino-export] chmod=fail dir=exports file=${fileName} err=${reasonOf(permErr)}`
      )
    }
    const info = await Filesystem.stat({ path: exportPath, directory: Directory.Data })
    if (info.size !== bytes) {
      throw new Error(`wrote ${info.size} of ${bytes} bytes`)
    }
    console.info(`[domino-export] write=ok dir=exports file=${fileName} bytes=${bytes}`)
  } catch (writeErr) {
    // Whatever the failed write left behind is 0 bytes of promise: delete it.
    await Filesystem.deleteFile({ path: exportPath, directory: Directory.Data }).catch(
      () => undefined
    )
    console.warn(
      `[domino-export] write=fail dir=exports file=${fileName} bytes=${bytes} err=${reasonOf(writeErr)}`
    )
    throw new DominoSaveError('write', reasonOf(writeErr))
  }
  // The share step. The plaintext copy lives only as long as the sheet
  // needs it: once the sheet is done — shared or dismissed — the export is
  // deleted (the receiving app got its bytes through the provider, the
  // dismissal was an answer). A FAILED share is the one case that leaves
  // the file behind, and it does not stay long: every boot sweeps exports/
  // down to the newest leftover (sweepExports, nativeExport).
  try {
    await Share.share({ title: fileName, url: writtenUri, dialogTitle: fileName })
  } catch (err) {
    // Dismissing the sheet is an answer, not a failure — but it still gets
    // its cleanup; a refusal to delete is noise, not a save failure.
    if (/cancel/i.test((err as Error).message ?? String(err))) {
      await Filesystem.deleteFile({ path: exportPath, directory: Directory.Data }).catch(
        () => undefined
      )
      return
    }
    console.warn(`[domino-export] share=fail file=${fileName} bytes=${bytes} err=${reasonOf(err)}`)
    throw new DominoSaveError('share', reasonOf(err))
  }
  // The sheet is done; the plaintext copy's life is over. The line reports
  // what the delete ACTUALLY did — logging `cleanup=deleted` before the
  // unlink lied whenever the unlink failed (#129), and a file the sweep
  // will have to catch is worth one honest log line.
  try {
    await Filesystem.deleteFile({ path: exportPath, directory: Directory.Data })
    console.info(`[domino-export] share=ok dir=exports file=${fileName} cleanup=deleted`)
  } catch (cleanupErr) {
    // A refusal to delete stays noise, not a save failure: the share itself
    // succeeded and the boot sweep owns the leftover now.
    console.info(
      `[domino-export] share=ok dir=exports file=${fileName} cleanup=left err=${reasonOf(cleanupErr)}`
    )
  }
}
