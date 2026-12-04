import { registerPlugin } from '@capacitor/core'

/**
 * Native document hand-off (Android): another app's "Open with" delivers its
 * file as a `content://…` (or legacy `file://…`) URI the WebView itself cannot
 * read. `DominoDocumentPlugin` in the Android shell opens the stream through
 * ContentResolver, caps the byte count before loading anything huge into
 * memory, and reports the provider's display name so the loader can politely
 * reject a file that is not a .domino before parsing it.
 */

export interface NativeDocument {
  /** The providing app's display name (`OpenableColumns.DISPLAY_NAME`). */
  name: string
  /** UTF-8 decoded file content. */
  text: string
}

interface DominoDocumentPlugin {
  read(options: { uri: string; maxBytes: number }): Promise<NativeDocument>
}

/**
 * Document URIs handed over by the OS — real `.domino` candidates coming from
 * an intent, not fetchable from the WebView. The check runs before the
 * domino://-rewrite fallback in loadDomino, so `content://x` stays exactly
 * `content://x` (rewriting it into `domino://content://x` fetched a nonsense
 * host).
 */
export function isNativeDocumentUrl(url: string): boolean {
  return /^(content|file):\/\//i.test(url.trim())
}

let plugin: DominoDocumentPlugin | undefined

/**
 * Read a handed-over document natively. Rejections arrive as reason codes:
 * `TOO_BIG` (over `maxBytes` — the loader turns it into the same size-cap
 * message a remote fetch uses) or `READ_FAIL:…` for anything else.
 */
export async function readNativeDocument(uri: string, maxBytes: number): Promise<NativeDocument> {
  if (!plugin) plugin = registerPlugin<DominoDocumentPlugin>('DominoDocument')
  return await plugin.read({ uri, maxBytes })
}
