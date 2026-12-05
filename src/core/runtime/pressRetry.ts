/**
 * The press-retry budget, kept free of React so it can be tested directly.
 *
 * A press that FAILED after the engine's own transient retries used to end
 * as a banner and nothing else: the user had to notice it and find the retry
 * link. Now one press re-runs itself once, after a short backoff, before the
 * failure is shown. This module owns that policy; the runtime supplies the
 * turn execution and the lane guard so a superseded press stays superseded.
 */

import type { CancelAwareTurnOutcome } from './cancel'

export type PressAttemptOutcome = CancelAwareTurnOutcome

export interface PressRetryPolicy {
  /**
   * Run one live attempt of the press (the engine still does its own transient
   * retries inside it). `isRetry` marks the second, automatic attempt — the
   * caller adds the "this already failed once" note to its failure banner.
   */
  attempt: (isRetry: boolean) => Promise<PressAttemptOutcome>
  /** Backoff before the automatic retry, in ms. */
  delayMs: number
  /** Await the backoff (injected so tests run instantly). */
  wait: (ms: number) => Promise<void>
  /** Fires right before the automatic retry runs (counter + status hook). */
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
 * Run the press; on failure wait out the backoff and run it once more. Only
 * a FAILED press spends the budget: a turn the user cancelled (or that was
 * superseded) is an answer of its own, never something to resurrect.
 */
export async function runPressWithRetry(policy: PressRetryPolicy): Promise<PressAttemptOutcome> {
  const first = await policy.attempt(false)
  if (first !== 'failed' || policy.allowRetry === false || policy.laneTaken()) return first
  await policy.wait(policy.delayMs)
  if (policy.laneTaken()) return first
  policy.onRetry()
  return policy.attempt(true)
}
