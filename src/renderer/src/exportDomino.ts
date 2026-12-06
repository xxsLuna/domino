import { isNativeMobile } from './platform'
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
  // A domino's own name may carry anything — the file name gets the characters
  // the filesystem refuses collapsed away.
  const fileName = `${name.replace(/[/\\:*?"<>|]/g, '-')}.domino`
  const [{ Filesystem, Directory, Encoding }, { Share }] = await Promise.all([
    import('@capacitor/filesystem'),
    import('@capacitor/share')
  ])
  const bytes = new TextEncoder().encode(text).length
  // The write step. `encoding` is the fix: absent, the plugin base64-decodes
  // the text after already creating the file. The byte check catches the
  // empty-or-short file anyway, and its leftover is deleted — the app's
  // directory never keeps a 0-byte .domino.
  let writtenUri: string
  try {
    const written = await Filesystem.writeFile({
      path: fileName,
      data: text,
      encoding: Encoding.UTF8,
      directory: Directory.External, // the app's own dir: readable by the share sheet, no permission
      recursive: true
    })
    writtenUri = written.uri
    const info = await Filesystem.stat({ path: fileName, directory: Directory.External })
    if (info.size !== bytes) {
      throw new Error(`wrote ${info.size} of ${bytes} bytes`)
    }
    console.info(`[domino-export] write=ok dir=external file=${fileName} bytes=${bytes}`)
  } catch (writeErr) {
    // Whatever the failed write left behind is 0 bytes of promise: delete it.
    await Filesystem.deleteFile({ path: fileName, directory: Directory.External }).catch(
      () => undefined
    )
    console.warn(
      `[domino-export] write=fail dir=external file=${fileName} bytes=${bytes} err=${reasonOf(writeErr)}`
    )
    throw new DominoSaveError('write', reasonOf(writeErr))
  }
  // The share step: the bytes are on disk no matter what the sheet does.
  try {
    await Share.share({ title: fileName, url: writtenUri, dialogTitle: fileName })
  } catch (err) {
    // Dismissing the sheet is an answer, not a failure: the file is written.
    if (/cancel/i.test((err as Error).message ?? String(err))) return
    console.warn(`[domino-export] share=fail file=${fileName} bytes=${bytes} err=${reasonOf(err)}`)
    throw new DominoSaveError('share', reasonOf(err))
  }
}
