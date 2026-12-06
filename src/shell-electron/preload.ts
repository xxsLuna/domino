import { contextBridge, ipcRenderer, webUtils, type IpcRendererEvent } from 'electron'
import type { NetEvent, NetTransport } from '@core/net'
import type { KeyStatus } from './kvStore'
import type { UpdateInfo, UpdateProgress } from './updater'

export interface SecureStore {
  get(key: string): Promise<string | null>
  set(key: string, value: string): Promise<void>
  remove(key: string): Promise<void>
  /** All [key, value] pairs — powers the storage-management settings. */
  entries(): Promise<Array<[string, string]>>
  /** Several keys in one round trip (boot reads dozens of page blobs). */
  getMany(keys: string[]): Promise<Array<string | null>>
  /**
   * Secret-persistence status (mirrors `KeyStatus` in the store): false in
   * `encryptionAvailable` means a saved key is kept for this session only (no
   * OS keyring), `unencryptedKeys` names keys an older build left on disk as
   * `plain:…`, `undecryptableKeys` names stored values whose bytes will not
   * open (kept on disk; re-saving the key replaces them), and
   * `temporarilyLocked` says the keyring is only locked or still starting, so
   * those values are on hold rather than gone.
   */
  keyStatus(): Promise<KeyStatus>
  /** Write everything the main process still holds in memory. */
  flush(): Promise<void>
  /** Told when the main process failed to write a key (disk full, permissions). */
  onError(cb: (key: string, message: string) => void): () => void
  /**
   * The main process is about to quit or close this window: `cb` writes the
   * renderer's debounced state (views, history, page blobs, snapshots) and
   * its settling is acknowledged, so main flushes to disk only after it.
   */
  onFlushRequest(cb: () => Promise<void>): () => void
}

export interface DominoBridge {
  readFile(filePath: string): Promise<string>
  readFileUrl(fileUrl: string): Promise<string>
  onOpenFile(cb: (filePath: string) => void): void
  secure: SecureStore
  /** Outbound HTTP through the main process (no browser CORS). */
  netFetch: NetTransport
  /** Filesystem path of a dropped/picked File (File.path is gone since Electron 32). */
  pathForFile(file: File): string
  update: {
    /** Newer GitHub release for this platform, or null. Rejects when the check fails. */
    check(): Promise<UpdateInfo | null>
    /** The running app version, straight from the app process (`app.getVersion()`). */
    version(): Promise<string>
    /**
     * The last install attempt that never completed (macOS rolled the bundle
     * back, SmartScreen blocked the installer…), reported exactly once —
     * reading it clears the marker.
     */
    incomplete(): Promise<{ version: string; at: string; asset: string } | null>
    /** Download, install and relaunch; progress and errors arrive via the callbacks. */
    install(onProgress: (p: UpdateProgress) => void, onError: (message: string) => void): void
    /**
     * Abort the download in flight (the partial file is deleted and a retry
     * starts from zero). Ignored once the installer owns the process.
     */
    cancel(): void
    openReleases(): void
  }
}

// An open request can land after this page committed but before the app's
// effect calls onOpenFile (main flushes on did-finish-load, React registers
// later). Preload runs before every page script, so it catches any such
// message and hands the newest one over the moment a callback exists —
// otherwise a reload would silently swallow the file that triggered it.
let stashedOpenFile: string | null = null
ipcRenderer.on('domino:open-file', (_e, filePath: string) => {
  stashedOpenFile = filePath
})

const bridge: DominoBridge = {
  readFile: (filePath) => ipcRenderer.invoke('domino:read-file', filePath),
  readFileUrl: (fileUrl) => ipcRenderer.invoke('domino:read-file-url', fileUrl),
  onOpenFile: (cb) => {
    ipcRenderer.on('domino:open-file', (_e, filePath: string) => cb(filePath))
    if (stashedOpenFile !== null) {
      const filePath = stashedOpenFile
      stashedOpenFile = null
      cb(filePath)
    }
  },
  secure: {
    get: (key) => ipcRenderer.invoke('secure:get', key),
    set: (key, value) => ipcRenderer.invoke('secure:set', key, value),
    remove: (key) => ipcRenderer.invoke('secure:remove', key),
    entries: () => ipcRenderer.invoke('secure:entries'),
    getMany: (keys) => ipcRenderer.invoke('secure:getMany', keys),
    keyStatus: () => ipcRenderer.invoke('secure:key-status'),
    flush: () => ipcRenderer.invoke('secure:flush'),
    onError: (cb) => {
      const listener = (_e: IpcRendererEvent, key: string, message: string): void =>
        cb(key, message)
      ipcRenderer.on('secure:error', listener)
      return () => {
        ipcRenderer.removeListener('secure:error', listener)
      }
    },
    onFlushRequest: (cb) => {
      const listener = (_e: IpcRendererEvent, id: string): void => {
        void cb()
          .catch(() => undefined)
          .finally(() => ipcRenderer.send('storage:flush-done', id))
      }
      ipcRenderer.on('storage:flush-request', listener)
      return () => {
        ipcRenderer.removeListener('storage:flush-request', listener)
      }
    }
  },
  pathForFile: (file) => webUtils.getPathForFile(file),
  update: {
    check: () => ipcRenderer.invoke('update:check'),
    version: () => ipcRenderer.invoke('update:version'),
    incomplete: () => ipcRenderer.invoke('update:incomplete'),
    install: (onProgress, onError) => {
      const progress = (_e: IpcRendererEvent, p: UpdateProgress): void => {
        // A cancelled download ends the exchange: the modal returns to
        // "available" and a retry re-installs with fresh listeners.
        if (p.phase === 'cancelled') {
          ipcRenderer.removeListener('update:progress', progress)
          ipcRenderer.removeListener('update:error', error)
        }
        onProgress(p)
      }
      const error = (_e: IpcRendererEvent, message: string): void => {
        ipcRenderer.removeListener('update:progress', progress)
        ipcRenderer.removeListener('update:error', error)
        onError(message)
      }
      ipcRenderer.on('update:progress', progress)
      ipcRenderer.on('update:error', error)
      ipcRenderer.send('update:install')
    },
    cancel: () => ipcRenderer.send('update:cancel'),
    openReleases: () => ipcRenderer.send('update:open-releases')
  },
  netFetch: (url, req, onEvent) => {
    const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
    const listener = (_e: IpcRendererEvent, eventId: string, msg: NetEvent): void => {
      if (eventId !== id) return
      onEvent(msg)
      if (msg.type === 'end' || msg.type === 'error')
        ipcRenderer.removeListener('net:event', listener)
    }
    ipcRenderer.on('net:event', listener)
    ipcRenderer.send('net:fetch', id, url, req)
    // Returned so bridgedFetch can stop the remote fetch when the caller aborts.
    return () => {
      ipcRenderer.removeListener('net:event', listener)
      ipcRenderer.send('net:cancel', id)
    }
  }
}

contextBridge.exposeInMainWorld('dominoBridge', bridge)
