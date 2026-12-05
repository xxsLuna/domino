/**
 * The user-cancel outcome, kept free of React so it can be tested directly.
 *
 * A running turn could always be SUPERSEDED (a newer turn or a navigation
 * took the lane) or die a FAILURE (the provider let it down). What was
 * missing was the third door: the user pressing a cancel control. The abort
 * plumbing already reaches the socket (engine signal → openStream →
 * httpStream/fetch), so a cancel rides the same signal — but the unwind must
 * be able to tell "the user stopped this" apart from "something else owns the
 * lane", or the turn lands as a failure: a banner blaming the provider and an
 * automatic press-retry resurrecting a request the user just killed.
 *
 * This module owns that distinction: the reason a cancel aborts with, how to
 * recognise it on the way out, and the outcome table the runtime returns.
 */

/** The name carried by a user-cancel's abort reason. */
export const TURN_CANCELLED = 'TurnCancelledError'

/** The abort reason of a turn the user stopped with the cancel control. */
export class TurnCancelledError extends Error {
  constructor(message = 'Turn cancelled by user') {
    super(message)
    this.name = TURN_CANCELLED
  }
}

/** True when this abort reason (or signal) says the USER stopped the turn. */
export function isTurnCancel(reason: unknown): boolean {
  return (
    typeof reason === 'object' &&
    reason !== null &&
    (reason as { name?: unknown }).name === TURN_CANCELLED
  )
}

/** True when the signal was aborted BY the user — not superseded, not stalled. */
export function isUserCancelled(signal: AbortSignal): boolean {
  return signal.aborted && isTurnCancel(signal.reason)
}

/**
 * Stop the turn the controller drives: the signal aborts with the user-cancel
 * reason, so the request's own abort wiring closes the stream (native
 * included) while the unwind can still see WHO ended it. False when the
 * controller was already settled (a newer turn took the lane first).
 */
export function cancelTurnSignal(controller: AbortController): boolean {
  if (controller.signal.aborted) return false
  controller.abort(new TurnCancelledError())
  return true
}

/** One turn's final outcome, as the runtime reports it (see pressRetry). */
export type CancelAwareTurnOutcome = 'applied' | 'failed' | 'superseded' | 'cancelled'

/**
 * What a turn that is unwinding amounts to: a finished screen wins, a press
 * the USER stopped is its own outcome (never a failure, never a retry), and
 * anything else splits on whether this turn still owns the lane.
 */
export function turnOutcomeAfterAbort(args: {
  /** The turn landed a final screen (or an accepted navigate). */
  completed: boolean
  /** Still this turn's lane (nothing newer superseded it). */
  myTurn: boolean
  /** The turn's own abort signal. */
  signal: AbortSignal
}): CancelAwareTurnOutcome {
  if (args.completed) return 'applied'
  if (isUserCancelled(args.signal)) return 'cancelled'
  return args.myTurn ? 'failed' : 'superseded'
}
