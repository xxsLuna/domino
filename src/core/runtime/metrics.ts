/**
 * Turn/pregen counters for failure-recovery instrumentation.
 *
 * The QA runs (browser console + device probes) read these to answer "what
 * did the runtime actually do with my press": how many background builds ran
 * and how they ended, how many user turns and automatic press retries were
 * spent, and whether each press was answered from cache, an adopted build or
 * a live turn. Every event is logged as it happens; the running totals are
 * kept in one snapshot, readable in tests via `window.__dominoMetrics()`.
 */

export interface TurnMetricsSnapshot {
  /** Background builds started. */
  pregenStarted: number
  /** Background builds that finished with a screen (merged or adopted). */
  pregenSucceeded: number
  /** Background builds that failed (provider error, stall, own deadline). */
  pregenFailed: number
  /** Background builds cancelled by a context change (sign-in/out, rebuild). */
  pregenCancelled: number
  /** Live user turns attempted (each automatic press retry is one too). */
  userTurns: number
  /** Automatic second attempts of a failed user-started turn — press, rebuild,
   *  edit or boot alike (the retry budget). */
  pressRetries: number
  /** Presses answered instantly: a cache hit, a stored screen or a known-page switch. */
  pressAnsweredCache: number
  /** Presses that took over a running background build (whichever way that ended:
   *  a build that then failed makes the press answered_live as well). */
  pressAdoptions: number
  /** Presses answered by an adopted build's screen. */
  pressAnsweredAdoption: number
  /** Presses answered by a live turn (initial or retried — see pressRetries). */
  pressAnsweredLive: number
  /** Turns the user stopped with the cancel control (its own outcome: not a stall). */
  userTurnsCancelled: number
}

export type TurnMetricsEvent = keyof TurnMetricsSnapshot

const ZERO: TurnMetricsSnapshot = {
  pregenStarted: 0,
  pregenSucceeded: 0,
  pregenFailed: 0,
  pregenCancelled: 0,
  userTurns: 0,
  pressRetries: 0,
  pressAnsweredCache: 0,
  pressAdoptions: 0,
  pressAnsweredAdoption: 0,
  pressAnsweredLive: 0,
  userTurnsCancelled: 0
}

export class TurnMetrics {
  private counts: TurnMetricsSnapshot = { ...ZERO }

  /** Bump one counter and log it — the console line is the device-side probe. */
  record(event: TurnMetricsEvent): void {
    this.counts[event] += 1
    console.info('[domino][metrics]', event, JSON.stringify(this.counts))
  }

  /** A copy of the running totals (mutating the snapshot must not leak in). */
  snapshot(): TurnMetricsSnapshot {
    return { ...this.counts }
  }

  /** Test/QA seam: put every counter back to zero. */
  reset(): void {
    this.counts = { ...ZERO }
  }
}

/** The session-wide counters the runtime reports through. */
export const turnMetrics = new TurnMetrics()

// The device/QA run reads the counters through this global; assigning the
// function (not the object) keeps the snapshot copy-on-read. QA scenarios
// back-to-back reset first, the same way a device probe would.
type MetricsGlobal = (() => TurnMetricsSnapshot) & { reset: () => void }
if (typeof window !== 'undefined') {
  const existing = (globalThis as { __dominoMetrics?: MetricsGlobal }).__dominoMetrics
  if (!existing) {
    const read = (() => turnMetrics.snapshot()) as MetricsGlobal
    read.reset = () => turnMetrics.reset()
    ;(globalThis as { __dominoMetrics?: MetricsGlobal }).__dominoMetrics = read
  }
}
