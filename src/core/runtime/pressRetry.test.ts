import { describe, expect, it } from 'vitest'
import { LLMAnswerStallError, LLMStallError } from '../llm/sse'
import { runPressWithRetry, type PressAttemptOutcome } from './pressRetry'

/** A policy with the loud parts stubbed: record attempts and retries. */
function harness(opts: {
  outcomes: PressAttemptOutcome[]
  laneTakenAtRetry?: boolean
  allowRetry?: boolean
}): {
  attempts: boolean[]
  retries: number
  waited: number[]
  events: string[]
  run: () => Promise<PressAttemptOutcome>
} {
  const attempts: boolean[] = []
  const waited: number[] = []
  const events: string[] = []
  let retries = 0
  let n = 0
  let laneFlipped = false
  return {
    attempts,
    get retries() {
      return retries
    },
    waited,
    events,
    run: () =>
      runPressWithRetry({
        attempt: async (isRetry) => {
          attempts.push(isRetry)
          events.push(`attempt:${isRetry ? 'retry' : 'first'}`)
          return opts.outcomes[Math.min(n++, opts.outcomes.length - 1)]
        },
        delayMs: 700,
        wait: async (ms) => {
          waited.push(ms)
          events.push('wait')
          if (opts.laneTakenAtRetry) laneFlipped = true
        },
        onRetryWait: () => {
          events.push('retryWait')
        },
        onRetry: () => {
          retries++
          events.push('retry')
        },
        laneTaken: () => laneFlipped,
        ...(opts.allowRetry === undefined ? {} : { allowRetry: opts.allowRetry })
      })
  }
}

describe('runPressWithRetry', () => {
  it('applied on the first attempt: no retry, no wait', async () => {
    const h = harness({ outcomes: ['applied'] })
    expect(await h.run()).toBe('applied')
    expect(h.attempts).toEqual([false])
    expect(h.waited).toEqual([])
  })

  it('a failed press re-runs exactly once, after the backoff', async () => {
    const h = harness({ outcomes: ['failed', 'applied'] })
    expect(await h.run()).toBe('applied')
    expect(h.attempts).toEqual([false, true])
    expect(h.waited).toEqual([700])
    expect(h.retries).toBe(1)
  })

  it('the retry-wait phase opens BEFORE the backoff — no silent gap', async () => {
    // The display contract: the caller keeps the "retrying (n/max)" status
    // mounted for the whole wait, so the hook must fire before the sleep —
    // a hook after it would leave the backoff itself with no status on
    // screen (the exact bug this phase exists to close).
    const h = harness({ outcomes: ['failed', 'applied'] })
    await h.run()
    expect(h.events).toEqual(['attempt:first', 'retryWait', 'wait', 'retry', 'attempt:retry'])
  })

  it('no retry-wait phase when the press never reaches the backoff', async () => {
    for (const outcomes of [['applied'], ['superseded'], ['cancelled']] as PressAttemptOutcome[][]) {
      const h = harness({ outcomes })
      await h.run()
      expect(h.events.filter((e) => e === 'retryWait'), outcomes.join()).toEqual([])
    }
    // And without a key there is nothing to wait for: no phase, no banner-hiding wait.
    const h = harness({ outcomes: ['failed'], allowRetry: false })
    await h.run()
    expect(h.events.filter((e) => e === 'retryWait')).toEqual([])
  })

  it('both attempts failing ends as failed — the second attempt carries the retry marker', async () => {
    const h = harness({ outcomes: ['failed'] })
    expect(await h.run()).toBe('failed')
    expect(h.attempts).toEqual([false, true])
    expect(h.retries).toBe(1)
  })

  it('never retries a third time (the budget is engine retry + this one)', async () => {
    const h = harness({ outcomes: ['failed', 'failed', 'applied'] })
    await h.run()
    expect(h.attempts).toHaveLength(2)
  })

  it('a superseded press stays superseded: no automatic re-run', async () => {
    const h = harness({ outcomes: ['superseded'] })
    expect(await h.run()).toBe('superseded')
    expect(h.attempts).toEqual([false])
  })

  it('a press the user cancelled is never retried — cancelled is its own outcome', async () => {
    // The press-retry path exists for PROVIDER failures. A turn the user
    // stopped with the cancel control is not a failure: the budget stays
    // untouched and the press is not resurrected behind the user's back.
    const h = harness({ outcomes: ['cancelled'] })
    expect(await h.run()).toBe('cancelled')
    expect(h.attempts).toEqual([false])
    expect(h.waited).toEqual([])
    expect(h.retries).toBe(0)
  })

  it('a press the user moved on from is not resurrected after the backoff', async () => {
    const h = harness({ outcomes: ['failed'], laneTakenAtRetry: true })
    expect(await h.run()).toBe('failed')
    expect(h.attempts).toEqual([false]) // the retry never started
    expect(h.retries).toBe(0)
    // The wait phase DID open (the status stayed honest during the sleep);
    // the lane handover is what ends it — the newer turn owns the screen now.
    expect(h.events).toEqual(['attempt:first', 'retryWait', 'wait'])
  })

  it('no lane taken check before the first failure', async () => {
    const h = harness({ outcomes: ['failed', 'applied'], allowRetry: false })
    expect(await h.run()).toBe('failed')
    expect(h.attempts).toEqual([false]) // retrying could not help (no key)
    expect(h.retries).toBe(0)
  })

  it('a turn that died on an answer-stall is re-run once automatically', async () => {
    // The policy sees a failed attempt — that is all failTurn can hand it —
    // and is blind to the error class on purpose: a provider stall (the
    // LLMAnswerStallError behind the "stopped answering" banner) gets the
    // same automatic second attempt as any transient failure. Only a second
    // failure reaches the user, and it carries the exhausted-retry note.
    const stall = new LLMAnswerStallError(60_000).message
    const seen: Array<{ isRetry: boolean; failure: string | null }> = []
    let n = 0
    const outcome = await runPressWithRetry({
      attempt: async (isRetry) => {
        const failure = n++ === 0 ? stall : null
        seen.push({ isRetry, failure })
        return failure === null ? 'applied' : 'failed'
      },
      delayMs: 700,
      wait: async () => {},
      onRetry: () => {},
      laneTaken: () => false
    })
    expect(outcome).toBe('applied')
    expect(seen[0]).toEqual({ isRetry: false, failure: stall })
    expect(seen[1]).toEqual({ isRetry: true, failure: null })
  })

  it('every stall class fails the attempt the same way — the byte stall retries too', async () => {
    // failTurn can only hand this policy the FAILED outcome, whatever the
    // error class behind it: an answer-window stall (LLMAnswerStallError),
    // a byte/header-window stall (LLMStallError) or a provider timeout all
    // enter the retry path on the exact same door. No stall opts out.
    for (const stall of [new LLMAnswerStallError(60_000), new LLMStallError(90_000)]) {
      const attempts: boolean[] = []
      const outcome = await runPressWithRetry({
        attempt: async (isRetry) => {
          attempts.push(isRetry)
          // The runtime's own mapping: the thrown stall became this message
          // in failTurn and this turn ended FAILED with the lane still ours.
          return attempts.length === 1 ? 'failed' : 'applied'
        },
        delayMs: 700,
        wait: async () => {},
        onRetry: () => {},
        laneTaken: () => false
      })
      expect(stall.message).not.toBe('') // the banner would have something to show
      expect(outcome).toBe('applied')
      expect(attempts).toEqual([false, true])
    }
  })

  it('a stall that outlives the retry lands on the marked second attempt — the exhausted banner', async () => {
    // The device case: both attempts stall. The pass must return FAILED
    // after exactly ONE retry, and only ever with the retry marker on the
    // second attempt — the runtime shows the first failure nowhere and
    // paints the second one as the exhausted banner (failNote + Retry).
    const attempts: boolean[] = []
    const outcome = await runPressWithRetry({
      attempt: async (isRetry) => {
        attempts.push(isRetry)
        return 'failed' // both attempts died on the answer window
      },
      delayMs: 700,
      wait: async () => {},
      onRetry: () => {},
      laneTaken: () => false
    })
    expect(outcome).toBe('failed')
    expect(attempts).toEqual([false, true]) // spent, never a third stall
  })

  it('a cancel during the automatic retry is the outcome — the retry pass does not outrank a stop', async () => {
    // The first attempt failed (retry is allowed), then the user pressed
    // Stop while the retry streamed: that attempt unwinds CANCELLED, and
    // cancelled is its own final outcome — never failed, never re-retried.
    const h = harness({ outcomes: ['failed', 'cancelled'] })
    expect(await h.run()).toBe('cancelled')
    expect(h.attempts).toEqual([false, true])
    expect(h.retries).toBe(1)
  })
})
