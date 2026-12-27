import { describe, expect, it } from 'vitest'
import { LLMAnswerStallError, LLMStallError } from '../llm/sse'
import { TurnCancelledError } from './cancel'
import { runPressWithRetry, type PressAttemptOutcome } from './pressRetry'

/** A policy with the loud parts stubbed: record attempts and retries. */
function harness(opts: {
  outcomes: PressAttemptOutcome[]
  laneTakenAtRetry?: boolean
  allowRetry?: boolean
  retries?: number
}): {
  attempts: boolean[]
  retries: number
  waited: number[]
  retryNos: number[]
  events: string[]
  run: () => Promise<PressAttemptOutcome>
} {
  const attempts: boolean[] = []
  const waited: number[] = []
  const retryNos: number[] = []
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
    retryNos,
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
        ...(opts.retries === undefined ? {} : { retries: opts.retries }),
        onRetryWait: (n) => {
          retryNos.push(n)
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

  it('the granted budget is the policy: retries=N spends exactly N automatic attempts', async () => {
    // Item 122's policy seam: the loop runs the CALLER's number, so the
    // "retrying (n/max)" line can never count against a budget the policy
    // does not honor. All attempts fail; the budget decides the attempt count.
    const h = harness({ outcomes: ['failed'], retries: 3 })
    expect(await h.run()).toBe('failed')
    expect(h.attempts).toEqual([false, true, true, true]) // first + the granted three
    expect(h.waited).toEqual([700, 700, 700]) // a backoff between each pair
    expect(h.retryNos).toEqual([1, 2, 3]) // the status counted 1/3, 2/3, 3/3
    expect(h.retries).toBe(3)
  })

  it('a zero budget never reaches the backoff', async () => {
    const h = harness({ outcomes: ['failed'], retries: 0 })
    expect(await h.run()).toBe('failed')
    expect(h.attempts).toEqual([false])
    expect(h.waited).toEqual([])
    expect(h.events.filter((e) => e === 'retryWait')).toEqual([])
  })

  it('a stop DURING the backoff kills the pending retry: no attempt starts, cancelled is the outcome', async () => {
    // Item 122: the Stop click lands while the backoff sleeps. The wait rejects
    // on the cancel abort (exactly how the runtime's sleep behaves), and the
    // policy must not start the re-run behind the user's back.
    const ctl = new AbortController()
    const events: string[] = []
    const outcome = await runPressWithRetry({
      attempt: async () => {
        events.push('attempt')
        return 'failed'
      },
      delayMs: 700,
      wait: (_ms, signal) =>
        new Promise((_resolve, reject) => {
          events.push('wait')
          if (signal?.aborted) reject(signal.reason)
          else signal?.addEventListener('abort', () => reject(signal.reason))
        }),
      signal: ctl.signal,
      onRetryWait: () => {
        events.push('retryWait')
        // The user hits Stop at some point during this wait.
        ctl.abort(new TurnCancelledError())
      },
      onRetry: () => events.push('retry'),
      laneTaken: () => false
    })
    expect(outcome).toBe('cancelled') // the stop is its own answer, like a live stop
    expect(events).toEqual(['attempt', 'retryWait', 'wait']) // the re-run never started
  })

  it('a stop landing exactly as the backoff fires still stops the retry', async () => {
    // The race the click can hit: the timer resolves and, in the same turn,
    // the abort arrives (or just before) — the attempt only runs for a wait
    // nobody cancelled, so the policy checks the signal once the wait ends.
    const ctl = new AbortController()
    const events: string[] = []
    const outcome = await runPressWithRetry({
      attempt: async () => {
        events.push('attempt')
        return 'failed'
      },
      delayMs: 700,
      wait: async () => {
        events.push('wait')
        ctl.abort(new TurnCancelledError()) // the stop lands with the timer
      },
      signal: ctl.signal,
      onRetry: () => events.push('retry'),
      laneTaken: () => false
    })
    expect(outcome).toBe('cancelled')
    expect(events).toEqual(['attempt', 'wait'])
  })

  it('a backoff abort that is NOT a user stop returns the failed outcome, never a fake cancel', async () => {
    // The wait can also die for other reasons (a future lane handover might
    // abort it): only a USER-cancel reason may report 'cancelled'.
    const ctl = new AbortController()
    const outcome = await runPressWithRetry({
      attempt: async () => 'failed',
      delayMs: 700,
      wait: (_ms, signal) =>
        new Promise((_resolve, reject) => {
          // Behaves like the runtime's sleep: an already-aborted signal rejects.
          if (signal?.aborted) reject(signal.reason)
          else signal?.addEventListener('abort', () => reject(signal.reason))
        }),
      signal: ctl.signal,
      onRetryWait: () => ctl.abort(new DOMException('interrupted', 'AbortError')),
      onRetry: () => {},
      laneTaken: () => false
    })
    expect(outcome).toBe('failed')
  })
})
