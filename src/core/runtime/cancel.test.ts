import { describe, expect, it, vi } from 'vitest'
import { TurnMetrics } from './metrics'
import {
  TURN_CANCELLED,
  TurnCancelledError,
  cancelTurnSignal,
  isTurnCancel,
  isUserCancelled,
  turnOutcomeAfterAbort
} from './cancel'

describe('user cancel', () => {
  it('cancelTurnSignal aborts the controller with the user-cancel reason', () => {
    const controller = new AbortController()
    const listener = vi.fn()
    controller.signal.addEventListener('abort', listener)
    expect(cancelTurnSignal(controller)).toBe(true)
    expect(controller.signal.aborted).toBe(true)
    expect(listener).toHaveBeenCalledTimes(1)
    // The reason carries the marker: the unwind can tell a stop from a stall.
    expect(isUserCancelled(controller.signal)).toBe(true)
    expect((controller.signal.reason as Error).name).toBe(TURN_CANCELLED)
  })

  it('the second cancel is a no-op — the settled reason stands', () => {
    const controller = new AbortController()
    expect(cancelTurnSignal(controller)).toBe(true)
    expect(cancelTurnSignal(controller)).toBe(false)
    expect(isUserCancelled(controller.signal)).toBe(true)
  })

  it('a plain abort (supersede, navigation) is NOT a user cancel', () => {
    const controller = new AbortController()
    controller.abort() // interruptTurn / a newer turn: no marker
    expect(isUserCancelled(controller.signal)).toBe(false)
    const other = new AbortController()
    other.abort(new Error('provider went away'))
    expect(isUserCancelled(other.signal)).toBe(false)
    const notAborted = new AbortController()
    expect(isUserCancelled(notAborted.signal)).toBe(false)
    expect(isTurnCancel(new TurnCancelledError())).toBe(true)
  })

  it('a cancelled turn unwinds to the cancelled outcome — never a failure', () => {
    const controller = new AbortController()
    cancelTurnSignal(controller)
    expect(
      turnOutcomeAfterAbort({ completed: false, myTurn: true, signal: controller.signal })
    ).toBe('cancelled')
    // A newer turn took the lane meanwhile: still the user's stop that ended it.
    expect(
      turnOutcomeAfterAbort({ completed: false, myTurn: false, signal: controller.signal })
    ).toBe('cancelled')
    // The final screen had already landed when the press came: it counts.
    expect(turnOutcomeAfterAbort({ completed: true, myTurn: true, signal: controller.signal })).toBe(
      'applied'
    )
    // Without the marker the table is the old one: mine = failed, other's = superseded.
    const plain = new AbortController()
    plain.abort()
    expect(turnOutcomeAfterAbort({ completed: false, myTurn: true, signal: plain.signal })).toBe(
      'failed'
    )
    expect(turnOutcomeAfterAbort({ completed: false, myTurn: false, signal: plain.signal })).toBe(
      'superseded'
    )
    expect(
      turnOutcomeAfterAbort({
        completed: false,
        myTurn: true,
        signal: new AbortController().signal
      })
    ).toBe('failed')
  })

  it('the cancel counter is its own bucket — not a stall, not a retry', () => {
    const m = new TurnMetrics()
    m.record('userTurns')
    m.record('userTurnsCancelled')
    const snap = m.snapshot()
    expect(snap.userTurns).toBe(1)
    expect(snap.userTurnsCancelled).toBe(1)
    expect(snap.pressRetries).toBe(0) // nothing spent the failure budget
  })
})
