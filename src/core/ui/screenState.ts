import { useSyncExternalStore } from 'react'

/**
 * The live screen state (the runtime-applied overlay over `spec.state`).
 *
 * A state-keyed field writes here on every change. If those writes went
 * through the Runtime component's own React state instead, every keystroke
 * would re-render the WHOLE screen — chrome, toolbar, a 200-row table —
 * because the spec and the state live in that one component. The store lets
 * a write wake only what reads it: the card grid re-resolves its bindings,
 * the nav badges follow, and everything else on screen does not re-render.
 *
 * The Runtime keeps the authoritative copy in a ref (for persistence and for
 * what the next model turn sees) and re-publishes here whenever the screen's
 * state changes for any reason (a field write, a new screen, a restored
 * view). Subscribers therefore never render state older than the moment they
 * were shown, and a spec arriving as props stays the base layer: the overlay
 * is merged over `spec.state`, exactly as the Runtime used to merge it.
 */
export interface ScreenState {
  /** The current overlay. Identity is stable until the next `set`. */
  get(): Record<string, unknown>
  subscribe(onChange: () => void): () => void
  /** Publish a freshly merged overlay and notify subscribers. */
  set(next: Record<string, unknown>): void
}

/** Shared empty overlay: a stable snapshot before any write, and the no-store one. */
export const EMPTY_STATE: Record<string, unknown> = Object.freeze({}) as Record<
  string,
  unknown
>

export function createScreenState(
  initial: Record<string, unknown> = EMPTY_STATE
): ScreenState {
  let current = initial
  const listeners = new Set<() => void>()
  return {
    get: () => current,
    subscribe: (onChange) => {
      listeners.add(onChange)
      return () => {
        listeners.delete(onChange)
      }
    },
    set: (next) => {
      if (next === current) return
      current = next
      for (const l of listeners) l()
    }
  }
}

const NO_STORE = {
  subscribe: () => () => {},
  get: () => EMPTY_STATE
}

/**
 * The runtime overlay a subscriber should merge over its spec's state.
 * Without a store (plain unit renders, skeletons) it is a stable empty map —
 * the spec's own state is the whole truth then.
 */
export function useScreenState(store: ScreenState | undefined): Record<string, unknown> {
  const get = store ? store.get : NO_STORE.get
  return useSyncExternalStore(store ? store.subscribe : NO_STORE.subscribe, get, get)
}
