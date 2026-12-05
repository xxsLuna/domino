import { afterEach, describe, expect, it, vi } from 'vitest'
import { TurnMetrics } from './metrics'

describe('TurnMetrics', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('counts every event and reports a copy of the totals', () => {
    const m = new TurnMetrics()
    m.record('pregenStarted')
    m.record('pregenStarted')
    m.record('pregenSucceeded')
    m.record('pregenFailed')
    m.record('pregenCancelled')
    m.record('userTurns')
    m.record('userTurns')
    m.record('pressRetries')
    m.record('pressAnsweredCache')
    m.record('pressAdoptions')
    m.record('pressAnsweredAdoption')
    m.record('pressAnsweredLive')
    m.record('userTurnsCancelled')
    const snap = m.snapshot()
    expect(snap).toEqual({
      pregenStarted: 2,
      pregenSucceeded: 1,
      pregenFailed: 1,
      pregenCancelled: 1,
      userTurns: 2,
      pressRetries: 1,
      pressAnsweredCache: 1,
      pressAdoptions: 1,
      pressAnsweredAdoption: 1,
      pressAnsweredLive: 1,
      userTurnsCancelled: 1
    })
    // The snapshot is a copy: mutating it must not change future snapshots.
    snap.userTurns = 99
    expect(m.snapshot().userTurns).toBe(2)
  })

  it('logs every event with the running totals (the device-side probe)', () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    const m = new TurnMetrics()
    m.record('pressRetries')
    expect(info).toHaveBeenCalledTimes(1)
    const [tag, event, json] = info.mock.calls[0] as [string, string, string]
    expect(tag).toBe('[domino][metrics]')
    expect(event).toBe('pressRetries')
    expect(JSON.parse(json)).toMatchObject({ pressRetries: 1 })
  })

  it('resets to zero (QA scenarios run back to back)', () => {
    const m = new TurnMetrics()
    m.record('userTurns')
    m.record('pregenStarted')
    m.reset()
    expect(m.snapshot().userTurns).toBe(0)
    expect(m.snapshot().pregenStarted).toBe(0)
  })
})
