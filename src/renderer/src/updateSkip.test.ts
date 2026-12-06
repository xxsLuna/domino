import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DOT_WINDOW_MS, hasRecentSkip, isSkipped, skipKey, skipVersion } from './updateSkip'

/** Node test environment: a minimal sessionStorage, swapped per test. */
interface MiniStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
  key(i: number): string | null
  readonly length: number
}

const realWindow = (globalThis as { window?: unknown }).window
let store = new Map<string, string>()

function install(): void {
  store = new Map<string, string>()
  const sessionStorage: MiniStorage = {
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => void store.set(key, value),
    removeItem: (key) => void store.delete(key),
    key: (i) => [...store.keys()][i] ?? null,
    get length() {
      return store.size
    }
  }
  ;(globalThis as { window: { sessionStorage: MiniStorage } }).window = { sessionStorage }
}

afterEach(() => {
  if (realWindow === undefined) delete (globalThis as { window?: unknown }).window
  else (globalThis as { window: unknown }).window = realWindow
})

describe('per-version skip key', () => {
  it('names the key after the exact version', () => {
    expect(skipKey('0.7.2')).toBe('update.skip.0.7.2')
    expect(skipKey('1.0.0-beta.1')).toBe('update.skip.1.0.0-beta.1')
  })

  beforeEach(install)

  it('a version is offered until it is deferred, then stays deferred', () => {
    expect(isSkipped('9.9.9')).toBe(false)
    skipVersion('9.9.9')
    expect(isSkipped('9.9.9')).toBe(true)
    // Per version, not global: a newer release still asks.
    expect(isSkipped('9.9.10')).toBe(false)
    expect(Number(store.get('update.skip.9.9.9'))).toBeGreaterThan(1_700_000_000_000)
  })

  it('the deferral time lights the settings dot for exactly 24 hours', () => {
    expect(hasRecentSkip()).toBe(false)
    skipVersion('9.9.9')
    expect(hasRecentSkip()).toBe(true)
    // Still a reminder just inside the window…
    expect(hasRecentSkip(Date.now() + DOT_WINDOW_MS - 60_000)).toBe(true)
    // …and quiet once the day is up.
    expect(hasRecentSkip(Date.now() + DOT_WINDOW_MS + 1)).toBe(false)
    // The version itself stays skipped either way.
    expect(isSkipped('9.9.9')).toBe(true)
  })

  it('a restart asks again: the deferral dies with the session', () => {
    skipVersion('9.9.9')
    expect(isSkipped('9.9.9')).toBe(true)
    expect(hasRecentSkip()).toBe(true)
    // A fresh window with fresh session storage: what closing and reopening
    // the app is. The version is offered again, and no dot is left behind.
    install()
    expect(isSkipped('9.9.9')).toBe(false)
    expect(hasRecentSkip()).toBe(false)
  })

  it('an unreadable timestamp cannot light the dot or throw', () => {
    store.set('update.skip.8.8.8', 'garbage')
    store.set('unrelated', '1')
    expect(hasRecentSkip()).toBe(false)
  })

  it('a storage that throws cannot break the check', () => {
    ;(globalThis as { window: unknown }).window = {
      get sessionStorage(): MiniStorage {
        throw new Error('SecurityError: storage disabled')
      }
    }
    expect(isSkipped('9.9.9')).toBe(false)
    expect(hasRecentSkip()).toBe(false)
    expect(() => skipVersion('9.9.9')).not.toThrow()
  })
})
