import { describe, expect, it, vi } from 'vitest'
import { createScreenState, EMPTY_STATE } from './screenState'

describe('createScreenState', () => {
  it('starts empty and freezes the shared empty snapshot', () => {
    const store = createScreenState()
    expect(store.get()).toBe(EMPTY_STATE)
    expect(Object.isFrozen(EMPTY_STATE)).toBe(true)
  })

  it('a published overlay is what subscribers read', () => {
    const store = createScreenState()
    const next = { note: 'typed' }
    store.set(next)
    expect(store.get()).toBe(next)
  })

  it('notifies every subscriber exactly once per change', () => {
    const store = createScreenState()
    const a = vi.fn()
    const b = vi.fn()
    store.subscribe(a)
    store.subscribe(b)
    store.set({ note: 'a' })
    expect(a).toHaveBeenCalledTimes(1)
    expect(b).toHaveBeenCalledTimes(1)
  })

  it('re-publishing the same object is not a change', () => {
    // The runtime re-publishes on every turn; an identical snapshot must not
    // wake (and re-render) subscribers that already show it.
    const store = createScreenState()
    const listener = vi.fn()
    store.subscribe(listener)
    const next = { note: 'a' }
    store.set(next)
    store.set(next)
    expect(listener).toHaveBeenCalledTimes(1)
  })

  it('an unsubscribed listener goes silent', () => {
    const store = createScreenState()
    const listener = vi.fn()
    const off = store.subscribe(listener)
    off()
    store.set({ note: 'a' })
    expect(listener).not.toHaveBeenCalled()
  })
})
