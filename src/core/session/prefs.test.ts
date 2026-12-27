import { describe, expect, it } from 'vitest'
import type { LLMConfig } from '../llm/types'
import {
  clearSessionVars,
  defaultLlmConfig,
  historyPinsKey,
  loadDominoLlmConfig,
  loadHistoryPins,
  loadLlmConfig,
  loadSessionVars,
  MAX_HISTORY_PINS,
  saveDominoLlmConfig,
  saveHistoryPins,
  saveLlmConfig,
  saveSessionVars,
  type KeyValueStorage
} from './prefs'

function memory(): KeyValueStorage & { data: Map<string, string> } {
  const data = new Map<string, string>()
  return {
    data,
    get: async (k) => data.get(k) ?? null,
    set: async (k, v) => void data.set(k, v),
    remove: async (k) => void data.delete(k)
  }
}

const FULL: LLMConfig = {
  provider: 'anthropic',
  model: 'claude-sonnet-4-5',
  apiKey: 'sk-ant',
  baseUrl: 'https://api.anthropic.com',
  temperature: 0.4,
  reasoning: 'medium',
  maxOutputTokens: 24_000
}

describe('llm config round trip', () => {
  it('keeps reasoning and the output budget in the global config', async () => {
    const s = memory()
    await saveLlmConfig(s, FULL)
    expect(await loadLlmConfig(s)).toEqual(FULL)
  })

  it('keeps reasoning and the output budget in a per-domino override', async () => {
    const s = memory()
    await saveDominoLlmConfig(s, 'app', FULL)
    expect(await loadDominoLlmConfig(s, 'app')).toEqual(FULL)
  })
})

describe('llm config validation', () => {
  const stored = {
    provider: 'chat_completions',
    model: 'gpt-5',
    apiKey: 'sk',
    baseUrl: 'https://api.openai.com/v1',
    temperature: 0.2
  }

  it('drops an invalid reasoning level but loads the rest', async () => {
    for (const reasoning of ['extreme', 3, null, { level: 'low' }]) {
      const s = memory()
      s.data.set('domino:llm-config', JSON.stringify({ ...stored, reasoning }))
      s.data.set('domino:llm-config:app', JSON.stringify({ ...stored, reasoning }))
      const global = await loadLlmConfig(s)
      const local = await loadDominoLlmConfig(s, 'app')
      for (const cfg of [global, local]) {
        expect(cfg).toEqual(stored)
        expect(cfg && 'reasoning' in cfg).toBe(false)
      }
    }
  })

  it('drops a non-positive or non-numeric output budget', async () => {
    for (const maxOutputTokens of [0, -5, 'big', Number.NaN]) {
      const s = memory()
      s.data.set('domino:llm-config', JSON.stringify({ ...stored, maxOutputTokens }))
      expect(await loadLlmConfig(s)).toEqual(stored)
    }
  })

  it('type-checks every field of a per-domino override', async () => {
    const s = memory()
    s.data.set(
      'domino:llm-config:app',
      JSON.stringify({
        provider: 'responses',
        model: 'o3',
        apiKey: 42,
        baseUrl: false,
        temperature: 'hot'
      })
    )
    expect(await loadDominoLlmConfig(s, 'app')).toEqual({ provider: 'responses', model: 'o3' })
  })

  it('falls back to defaults for an unknown provider', async () => {
    const s = memory()
    s.data.set('domino:llm-config', JSON.stringify({ ...stored, provider: 'constructor' }))
    expect(await loadLlmConfig(s)).toEqual(defaultLlmConfig())
    s.data.set('domino:llm-config:app', JSON.stringify({ ...stored, provider: 'constructor' }))
    expect(await loadDominoLlmConfig(s, 'app')).toBeNull()
  })
})

describe('session vars', () => {
  it('round-trips, clears on an empty save and tolerates garbage', async () => {
    const s = memory()
    expect(await loadSessionVars(s, 'app')).toEqual({})
    await saveSessionVars(s, 'app', { plan: 'pro', user: { role: 'admin' } })
    expect(s.data.get('domino:sessionvars:app')).toBeDefined()
    expect(await loadSessionVars(s, 'app')).toEqual({ plan: 'pro', user: { role: 'admin' } })
    await saveSessionVars(s, 'app', {})
    expect(s.data.has('domino:sessionvars:app')).toBe(false)
    s.data.set('domino:sessionvars:app', '[1,2]')
    expect(await loadSessionVars(s, 'app')).toEqual({})
    s.data.set('domino:sessionvars:app', '{oops')
    expect(await loadSessionVars(s, 'app')).toEqual({})
    await clearSessionVars(s, 'app')
    expect(s.data.has('domino:sessionvars:app')).toBe(false)
  })
})

describe('history pins', () => {
  it('reads "nothing pinned" from an empty or broken store', async () => {
    const s = memory()
    expect(await loadHistoryPins(s, 'app', false)).toEqual([])
    s.data.set(historyPinsKey('app', false), '{oops')
    expect(await loadHistoryPins(s, 'app', false)).toEqual([])
    s.data.set(historyPinsKey('app', false), '{"0":1}')
    expect(await loadHistoryPins(s, 'app', false)).toEqual([])
  })

  it('round-trips and survives a restart (fresh reader over the same store)', async () => {
    const s = memory()
    await saveHistoryPins(s, 'app', true, ['120-0', '60-0', '90-0'])
    // A restart: the app re-opens the storage and reads the pins back.
    const reopened: KeyValueStorage = {
      get: (k) => s.get(k),
      set: (k, v) => s.set(k, v),
      remove: (k) => s.remove(k)
    }
    expect(await loadHistoryPins(reopened, 'app', true)).toEqual(['60-0', '90-0', '120-0'])
  })

  it('a same-millisecond pair stays two pins, in collision order', async () => {
    const s = memory()
    await saveHistoryPins(s, 'app', false, ['7-1', '7-0'])
    expect(await loadHistoryPins(s, 'app', false)).toEqual(['7-0', '7-1'])
  })

  it('orders by the moment, not by the string: 9 sorts before 10', async () => {
    const s = memory()
    await saveHistoryPins(s, 'app', false, ['10-0', '9-0'])
    expect(await loadHistoryPins(s, 'app', false)).toEqual(['9-0', '10-0'])
  })

  it('migrates the pre-#129 bare-`at` pins to the `<at>-0` ids they name', async () => {
    const s = memory()
    // What an older build stored: plain timestamps, one per pinned moment.
    s.data.set(historyPinsKey('app', false), JSON.stringify([120, '7-1', 60, 3.5, 'two', null]))
    expect(await loadHistoryPins(s, 'app', false)).toEqual(['120-0', '7-1', '60-0'])
    // Saving migrates too: the old format never gets rewritten back.
    await saveHistoryPins(s, 'app', true, [42, '42-1'])
    expect(s.data.get(historyPinsKey('app', true))).toBe('["42-0","42-1"]')
  })

  it('keeps the auth partitions apart, exactly like the history stack', async () => {
    const s = memory()
    await saveHistoryPins(s, 'app', true, ['7-0'])
    expect(await loadHistoryPins(s, 'app', false)).toEqual([])
    expect(await loadHistoryPins(s, 'other', true)).toEqual([])
  })

  it('leaves no key behind once the last pin is gone', async () => {
    const s = memory()
    await saveHistoryPins(s, 'app', false, ['5-0'])
    expect(s.data.has(historyPinsKey('app', false))).toBe(true)
    await saveHistoryPins(s, 'app', false, [])
    expect(s.data.has(historyPinsKey('app', false))).toBe(false)
  })

  it('dedupes, drops junk and caps the set by dropping the oldest pins', async () => {
    const s = memory()
    const many = Array.from({ length: MAX_HISTORY_PINS + 5 }, (_, i) => `${i + 1}-0`)
    await saveHistoryPins(s, 'app', false, [
      ...many,
      ...many,
      3.5,
      Number.NaN,
      'x' as unknown as string,
      '99-9'
    ])
    const pins = await loadHistoryPins(s, 'app', false)
    expect(pins).toEqual([...many.slice(-MAX_HISTORY_PINS + 1), '99-9'])
  })

  it('tolerates a hand-edited list with junk items', async () => {
    const s = memory()
    s.data.set(historyPinsKey('app', true), JSON.stringify([1, 'two', null, 2.5, 3]))
    expect(await loadHistoryPins(s, 'app', true)).toEqual(['1-0', '3-0'])
  })
})
