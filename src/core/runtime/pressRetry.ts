/**
 * The user-turn retry budget, kept free of React so it can be tested directly.
 *
 * A turn that FAILED after the engine's own transient retries used to end
 * as a banner and nothing else: the user had to notice it and find the retry
 * link. Now a user-started turn re-runs itself — after a short backoff, and
 * up to the budget the caller grants — before the failure is shown. This
 * module owns that policy; the runtime supplies the turn execution and the
 * lane guard so a superseded turn stays superseded. The name keeps "press"
 * because the policy is outcome-based: every turn a user started — a press,
 * the first screen after boot or a confirmed rebuild, a refresh, an auth
 * transition, a queued edit — fails and retries the same way, a stream stall
 * included. Background pregen builds never run through it: their failures
 * stay invisible by design.
 */

import { isUserCancelled, type CancelAwareTurnOutcome } from './cancel'

export type PressAttemptOutcome = CancelAwareTurnOutcome

export interface PressRetryPolicy {
  /**
   * Run one live attempt of the press (the engine still does its own transient
   * retries inside it). `isRetry` marks the automatic attempts — the caller
   * adds the "this already failed once" note to their failure banners.
   */
  attempt: (isRetry: boolean) => Promise<PressAttemptOutcome>
  /** Backoff before each automatic retry, in ms. */
  delayMs: number
  /**
   * The budget: how many automatic re-runs a failed turn gets. The caller's
   * status line counts against this same number, so the displayed "retrying
   * (n/max)" and the number of attempts can never diverge. Default: 1.
   */
  retries?: number
  /** Await the backoff (injected so tests run instantly); `signal` cancels it. */
  wait: (ms: number, signal?: AbortSignal) => Promise<void>
  /**
   * Aborting this during the backoff abandons the pending retry: a USER-cancel
   * reason ends the policy as CANCELLED (the stop is the answer), any other
   * abort returns the last failed outcome. Without it the wait is uncancellable.
   */
  signal?: AbortSignal
  /**
   * Fires right BEFORE each backoff wait starts, once that retry is certain to
   * be considered (`retryNo` is 1-based): the caller keeps the live-turn
   * status mounted through the wait ("retrying (n/max)"), so the gap between
   * the two attempts never looks like a dead press. A wait the lane guard or
   * the cancel control then abandons is answered by the caller's own clear
   * (a newer turn owns the screen by then, or the user just stopped it).
   */
  onRetryWait?: (retryNo: number) => void
  /** Fires right before each automatic retry runs (counter + status hook). */
  onRetry: () => void
  /**
   * True once something else owns the lane (a navigation, a newer press):
   * the automatic retry must not resurrect a press the user has moved on from.
   */
  laneTaken: () => boolean
  /** False: retrying cannot help (e.g. no API key — the banner says why). */
  allowRetry?: boolean
}

/**
 * Run the press; on failure wait out the backoff and run it again, up to the
 * granted budget (default one). Only a FAILED turn spends the budget: a turn
 * the user cancelled (or that was superseded) is an answer of its own, never
 * something to resurrect. A wait the user stops mid-backoff never starts its
 * attempt either — the policy reports CANCELLED, the stop's own outcome.
 */
export async function runPressWithRetry(policy: PressRetryPolicy): Promise<PressAttemptOutcome> {
  const first = await policy.attempt(false)
  if (first !== 'failed' || policy.allowRetry === false || policy.laneTaken()) return first
  const retries = policy.retries ?? 1
  let last: PressAttemptOutcome = first
  const userStopped = (): boolean => policy.signal !== undefined && isUserCancelled(policy.signal)
  for (let n = 1; n <= retries; n++) {
    policy.onRetryWait?.(n)
    try {
      await policy.wait(policy.delayMs, policy.signal)
    } catch (err) {
      // The abortable wait rejected: the backoff was cancelled, not broken.
      // Any other rejection is a real bug and must still surface.
      if (!policy.signal?.aborted) throw err
      return userStopped() ? 'cancelled' : last
    }
    // A stop landing exactly as the timer fires (or a lane handover) must
    // still win: the attempt only runs for a wait nobody cancelled.
    if (policy.laneTaken() || policy.signal?.aborted) {
      return userStopped() ? 'cancelled' : last
    }
    policy.onRetry()
    last = await policy.attempt(true)
    if (last !== 'failed' || policy.laneTaken()) return last
  }
  return last
}
