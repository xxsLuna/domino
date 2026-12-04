import { afterEach, describe, expect, it } from 'vitest'
import { parseDomino } from '../domino/parse'
import { dominoFingerprint } from '../domino/fingerprint'
import {
  OpenCancelledError,
  clearConsent,
  gateOpenConsent,
  lookupConsent,
  needsOpenConsent,
  openConsentHash,
  openReadFrom,
  openSend,
  recordConsent,
  setOpenConsentPrompt,
  withoutExternal
} from './openConsent'
import type { DominoSource, KeyValueStorage } from './prefs'
import type { DominoFile } from '../domino/types'

/**
 * Open consent for foreign files: the key (fingerprint + external flag),
 * the persisted answers, and which wording the confirmation earns. The
 * dialog itself is renderer chrome; the gate is driven here through a stub
 * prompt, the way the renderer registers the real one.
 */

const memory = (): KeyValueStorage => {
  const map = new Map<string, string>()
  return {
    async get(key) {
      return map.get(key) ?? null
    },
    async set(key, value) {
      map.set(key, value)
    },
    async remove(key) {
      map.delete(key)
    }
  }
}

const parse = (text: string): DominoFile => {
  const res = parseDomino(text)
  if (!res.ok || !res.domino) throw new Error(JSON.stringify(res.errors))
  return res.domino
}

const REMOTE: DominoSource = { type: 'url', url: 'https://apps.example.test/crm.domino' }

const PLAIN =
  '[meta]\nname = X\nhome = main\n[api]\nbase_url = https://api.example.test\nallow = /x\n'
const WITH_EXT = PLAIN.replace('allow = /x', 'allow = /x\nexternal = https')

afterEach(() => setOpenConsentPrompt(null))

describe('consent key', () => {
  it('is stable for an unchanged file', () => {
    expect(openConsentHash(parse(PLAIN))).toBe(openConsentHash(parse(PLAIN)))
  })

  it('changes when the file silently gains external — a fingerprint alone would not', () => {
    // Same fingerprint (api/data/pages untouched by the flag), new consent.
    expect(dominoFingerprint(parse(PLAIN))).toBe(dominoFingerprint(parse(WITH_EXT)))
    expect(openConsentHash(parse(PLAIN))).not.toBe(openConsentHash(parse(WITH_EXT)))
  })

  it('changes when the definition changes', () => {
    const moved = PLAIN.replace('allow = /x', 'allow = /y')
    expect(openConsentHash(parse(PLAIN))).not.toBe(openConsentHash(parse(moved)))
  })

  it('only foreign sources need it', () => {
    expect(needsOpenConsent(REMOTE)).toBe(true)
    expect(needsOpenConsent({ type: 'file', path: '/x/app.domino' })).toBe(false)
    expect(needsOpenConsent({ type: 'text', text: PLAIN })).toBe(false)
  })
})

describe('the gate', () => {
  it('asks once, remembers the Open, and never asks the unchanged file again', async () => {
    const storage = memory()
    let asked = 0
    setOpenConsentPrompt(async () => {
      asked++
      return true
    })
    const domino = parse(PLAIN)
    expect(await gateOpenConsent(domino, REMOTE, storage)).toEqual({
      hash: openConsentHash(domino),
      answer: 'allow'
    })
    expect(await gateOpenConsent(parse(PLAIN), REMOTE, storage)).toEqual({
      hash: openConsentHash(domino),
      answer: 'allow'
    })
    expect(asked).toBe(1)
  })

  it('asks again when the file silently gains external', async () => {
    const storage = memory()
    let asked = 0
    setOpenConsentPrompt(async () => {
      asked++
      return true
    })
    await gateOpenConsent(parse(PLAIN), REMOTE, storage)
    expect(asked).toBe(1)
    // Same source, same fingerprint, but external arrived: the old answer
    // must not cover it.
    await gateOpenConsent(parse(WITH_EXT), REMOTE, storage)
    expect(asked).toBe(2)
  })

  it('a fresh Cancel aborts the open, and the next open lands declined with external off', async () => {
    const storage = memory()
    setOpenConsentPrompt(async () => false)
    const withExt = parse(WITH_EXT)
    await expect(gateOpenConsent(withExt, REMOTE, storage)).rejects.toBeInstanceOf(
      OpenCancelledError
    )
    // The refusal is an answer on record — as deny, not amnesia.
    expect(await lookupConsent(storage, REMOTE, openConsentHash(withExt))).toEqual({
      a: 'deny',
      h: openConsentHash(withExt)
    })
    const again = parse(WITH_EXT)
    const gate = await gateOpenConsent(again, REMOTE, storage)
    expect(gate?.answer).toBe('declined')
    // The declined open still opens — with external taken away.
    expect(withoutExternal(again).api.external).toBeUndefined()
    expect(withoutExternal(again).api.baseUrl).toBe('https://api.example.test')
    expect(again.api.external).toBe(true) // the parsed file itself stands
  })

  it('no prompt registered: the open proceeds (no shell may be blocked by a silent gate)', async () => {
    const storage = memory()
    const gate = await gateOpenConsent(parse(WITH_EXT), REMOTE, storage)
    expect(gate?.answer).toBe('allow')
  })

  it('local sources pass with nothing asked and nothing stored', async () => {
    const storage = memory()
    let asked = 0
    setOpenConsentPrompt(async () => {
      asked++
      return true
    })
    expect(
      await gateOpenConsent(parse(PLAIN), { type: 'file', path: '/x/a.domino' }, storage)
    ).toBeNull()
    expect(asked).toBe(0)
  })

  it('a changed definition is a new question, and clearing the answer re-asks', async () => {
    const storage = memory()
    setOpenConsentPrompt(async () => true)
    await gateOpenConsent(parse(PLAIN), REMOTE, storage)
    const moved = parse(PLAIN.replace('allow = /x', 'allow = /z'))
    let asked = 0
    setOpenConsentPrompt(async () => {
      asked++
      return true
    })
    // Edited file (same source): old allow does not match the new hash.
    const gate = await gateOpenConsent(moved, REMOTE, storage)
    expect(asked).toBe(1)
    expect(gate?.hash).toBe(openConsentHash(moved))
    // Settings revoke: the answer is gone, the gate must ask again.
    await clearConsent(storage, REMOTE)
    await gateOpenConsent(moved, REMOTE, storage)
    expect(asked).toBe(2)
  })

  it('answers are per file: another URL is a new question', async () => {
    const storage = memory()
    await recordConsent(storage, REMOTE, 'hash-a', 'allow')
    let asked = 0
    setOpenConsentPrompt(async () => {
      asked++
      return true
    })
    await gateOpenConsent(
      parse(PLAIN),
      { type: 'url', url: 'https://other.test/a.domino' },
      storage
    )
    expect(asked).toBe(1)
  })

  it('the answer map stays bounded (newest 30 files, like diag-seen)', async () => {
    const storage = memory()
    let stored = ''
    const spy = storage.set.bind(storage)
    storage.set = async (k, v) => {
      await spy(k, v)
      stored = v
    }
    for (let i = 0; i < 40; i++) {
      await recordConsent(
        storage,
        { type: 'url', url: `https://a.test/${i}.domino` },
        `h${i}`,
        'allow'
      )
    }
    expect(Object.keys(JSON.parse(stored) as object)).toHaveLength(30)
  })
})

describe('wording decisions', () => {
  const ext = (base: string | null) =>
    parse(`[meta]\nname = X\n[api]\n${base ? `base_url = ${base}\n` : ''}external = https\n`)

  it('private base_url + external is the dangerous combination', () => {
    for (const host of [
      'http://192.168.1.10:8080',
      'http://127.0.0.1:8790',
      'http://nas.local:5000',
      'http://10.0.0.5'
    ]) {
      expect(openSend(ext(host))).toEqual({ kind: 'private-external', host: new URL(host).host })
    }
  })

  it('public base_url + external (or bare external) is the any-https sentence', () => {
    expect(openSend(ext('https://api.example.test'))).toEqual({ kind: 'external' })
    expect(openSend(ext(null))).toEqual({ kind: 'external' })
  })

  it('no external: the declared base host alone, or nothing', () => {
    expect(openSend(parse('[meta]\nname = X\n[api]\nbase_url = https://api.test\n'))).toEqual({
      kind: 'base',
      host: 'api.test'
    })
    expect(openSend(parse('[meta]\nname = X\n'))).toEqual({ kind: 'none' })
  })

  it('the read-from side names the host, or says the payload is pasted', () => {
    expect(openReadFrom('https://apps.example.test/crm.domino')).toEqual({
      kind: 'host',
      host: 'apps.example.test'
    })
    expect(openReadFrom('domino://app.example.test/crm.domino')).toEqual({
      kind: 'host',
      host: 'app.example.test'
    })
    expect(openReadFrom('domino://shared?c=%5Bmeta%5D')).toEqual({ kind: 'inline' })
    expect(openReadFrom('app.example.test/crm.domino')).toEqual({
      kind: 'host',
      host: 'app.example.test'
    })
    expect(openReadFrom('::::')).toEqual({ kind: 'remote' })
  })
})
