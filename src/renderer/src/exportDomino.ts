import { isNativeMobile } from './platform'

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
 */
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
  const [{ Filesystem, Directory }, { Share }] = await Promise.all([
    import('@capacitor/filesystem'),
    import('@capacitor/share')
  ])
  const written = await Filesystem.writeFile({
    path: fileName,
    data: text,
    directory: Directory.External, // the app's own dir: readable by the share sheet, no permission
    recursive: true
  })
  try {
    await Share.share({ title: fileName, url: written.uri, dialogTitle: fileName })
  } catch (err) {
    // Dismissing the sheet is an answer, not a failure: the file is written.
    if (!/cancel/i.test((err as Error).message ?? String(err))) throw err
  }
}
