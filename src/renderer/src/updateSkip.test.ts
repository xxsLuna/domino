import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { isSkipped, skipKey, skipVersion } from './updateSkip'

/** Node test environment: a minimal localStorage, swapped per test. */
interface MiniStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

const realWindow = (globalThis as { window?: unknown }).window
let store = new Map<string, string>()

function install(): void {
  store = new Map<string, string>()
  const localStorage: MiniStorage = {
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => void store.set(key, value),
    removeItem: (key) => void store.delete(key)
  }
  ;(globalThis as { window: { localStorage: MiniStorage } }).window = { localStorage }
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
    expect(store.get('update.skip.9.9.9')).toBe('1')
  })

  it('a storage that throws cannot break the check', () => {
    ;(globalThis as { window: unknown }).window = {
      get localStorage(): MiniStorage {
        throw new Error('SecurityError: storage disabled')
      }
    }
    expect(isSkipped('9.9.9')).toBe(false)
    expect(() => skipVersion('9.9.9')).not.toThrow()
  })
})
