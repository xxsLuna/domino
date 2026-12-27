import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createWebVault, shouldLockVault, KEY_IDLE_SETTING, type PlainKv } from './webVault'

/** A localStorage stand-in: synchronous, enumerable, records everything. */
function fakeKv(initial: Record<string, string> = {}): {
  kv: PlainKv
  store: Map<string, string>
} {
  const store = new Map(Object.entries(initial))
  return {
    store,
    kv: {
      getItem: (key) => store.get(key) ?? null,
      setItem: (key, value) => {
        store.set(key, value)
      },
      removeItem: (key) => {
        store.delete(key)
      },
      keys: () => [...store.keys()]
    }
  }
}

const CONFIG = JSON.stringify({
  provider: 'chat_completions',
  baseUrl: 'https://api.example.com/v1',
  model: 'gpt-x',
  apiKey: 'sk-super-secret-123'
})

describe('webVault session-only secrets', () => {
  it('keeps the llm-config apiKey out of storage but readable from memory', async () => {
    const { kv, store } = fakeKv()
    const vault = createWebVault(kv)
    await vault.storage.set('domino:llm-config', CONFIG)

    // Disk side: every NON-secret field persisted, the apiKey nowhere in it.
    const persisted = store.get('domino:llm-config')!
    expect(persisted).toBeDefined()
    expect(persisted).not.toContain('sk-super-secret-123')
    expect(JSON.parse(persisted).model).toBe('gpt-x')
    expect(JSON.parse(persisted).baseUrl).toBe('https://api.example.com/v1')

    // Read side: the merged config still carries the key for this session.
    const merged = JSON.parse((await vault.storage.get('domino:llm-config'))!)
    expect(merged.apiKey).toBe('sk-super-secret-123')
    expect(merged.model).toBe('gpt-x')
  })

  it('per-domino overrides split the apiKey the same way', async () => {
    const { kv, store } = fakeKv()
    const vault = createWebVault(kv)
    const key = 'domino:llm-config:CRM|https://x'
    await vault.storage.set(key, CONFIG)
    expect(store.get(key)).not.toContain('sk-super-secret-123')
    expect(JSON.parse((await vault.storage.get(key))!).apiKey).toBe('sk-super-secret-123')
  })

  it('tokens and session vars never reach storage', async () => {
    const { kv, store } = fakeKv()
    const vault = createWebVault(kv)
    await vault.storage.set('domino:token:CRM|https://x', 'jwt-abc')
    await vault.storage.set('domino:sessionvars:CRM|https://x', JSON.stringify({ plan: 'pro' }))
    expect(store.has('domino:token:CRM|https://x')).toBe(false)
    expect(store.has('domino:sessionvars:CRM|https://x')).toBe(false)
    expect(await vault.storage.get('domino:token:CRM|https://x')).toBe('jwt-abc')
    expect(await vault.storage.get('domino:sessionvars:CRM|https://x')).toBe(
      JSON.stringify({ plan: 'pro' })
    )
    await vault.storage.remove('domino:token:CRM|https://x')
    expect(await vault.storage.get('domino:token:CRM|https://x')).toBeNull()
  })

  it('non-secret keys pass straight through', async () => {
    const { kv, store } = fakeKv()
    const vault = createWebVault(kv)
    await vault.storage.set('domino:lang', 'ko')
    expect(store.get('domino:lang')).toBe('ko')
    expect(await vault.storage.get('domino:lang')).toBe('ko')
  })

  it('set() clears a previous key when the saved config has none', async () => {
    const { kv } = fakeKv()
    const vault = createWebVault(kv)
    await vault.storage.set('domino:llm-config', CONFIG)
    await vault.storage.set('domino:llm-config', JSON.stringify({ provider: 'anthropic', model: 'm' }))
    expect(await vault.storage.get('domino:llm-config')).not.toContain('sk-super-secret-123')
    expect(vault.controls.hasSecrets()).toBe(false)
  })

  it('a non-JSON set() of a secret-carrying key is dropped, never stored raw (#129)', async () => {
    const { kv, store } = fakeKv()
    const vault = createWebVault(kv)
    await vault.storage.set('domino:llm-config', CONFIG)
    // The old build stored an unparseable write WHOLE — a blob that may
    // spell a key out — while its comment promised no secret would survive
    // a reload. Behavior now matches the promise: the write is discarded,
    // exactly the way migration discards an unparseable stored config.
    await vault.storage.set('domino:llm-config', 'sk-super-secret-123 broken{')
    expect(store.has('domino:llm-config')).toBe(false)
    expect(await vault.storage.get('domino:llm-config')).toBeNull()
    expect(vault.controls.hasSecrets()).toBe(false)
  })
})

describe('webVault migration of plaintext left by older builds', () => {
  it('strips and removes, keeps non-secrets readable', async () => {
    const { kv, store } = fakeKv({
      'domino:llm-config': CONFIG,
      'domino:token:CRM|https://x': 'jwt-abc',
      'domino:sessionvars:CRM|https://x': '{"plan":"pro"}',
      'domino:lang': 'ko'
    })
    const vault = createWebVault(kv)
    await vault.storage.get('domino:lang') // any read runs the migration first

    // The stored config survives without the key; the token keys are gone.
    const persisted = store.get('domino:llm-config')!
    expect(persisted).not.toContain('sk-super-secret-123')
    expect(JSON.parse(persisted).provider).toBe('chat_completions')
    expect(store.has('domino:token:CRM|https://x')).toBe(false)
    expect(store.has('domino:sessionvars:CRM|https://x')).toBe(false)
    expect(store.get('domino:lang')).toBe('ko')

    // The moved values are readable for this session only.
    expect(JSON.parse((await vault.storage.get('domino:llm-config'))!).apiKey).toBe(
      'sk-super-secret-123'
    )
    expect(await vault.storage.get('domino:token:CRM|https://x')).toBe('jwt-abc')
    expect(vault.controls.hasSecrets()).toBe(true)

    // The notice is armed and fires exactly once.
    expect(await vault.consumeMigrationNotice()).toBe(true)
    expect(await vault.consumeMigrationNotice()).toBe(false)
    expect(store.has('domino:key-session-notice')).toBe(false)
  })

  it('drops an unparseable stored config instead of leaving it on disk', async () => {
    const { kv, store } = fakeKv({ 'domino:llm-config': '{"apiKey":"sk-x", broken' })
    const vault = createWebVault(kv)
    expect(await vault.storage.get('domino:llm-config')).toBeNull()
    expect(store.has('domino:llm-config')).toBe(false)
    expect(await vault.consumeMigrationNotice()).toBe(true)
  })

  it('nothing moved: no notice, untouched storage', async () => {
    const { kv, store } = fakeKv({ 'domino:lang': 'ko', 'domino:recents': '[]' })
    const vault = createWebVault(kv)
    await vault.storage.get('domino:lang')
    expect(await vault.consumeMigrationNotice()).toBe(false)
    expect(store.get('domino:lang')).toBe('ko')
  })
})

describe('webVault locking (idle + manual)', () => {
  it('lock wipes every secret and fires listeners once', async () => {
    const { kv } = fakeKv()
    const vault = createWebVault(kv)
    await vault.storage.set('domino:llm-config', CONFIG)
    await vault.storage.set('domino:token:CRM|https://x', 'jwt-abc')
    const onLocked = vi.fn()
    vault.controls.onLocked(onLocked)

    expect(vault.controls.lock()).toBe(true)
    expect(onLocked).toHaveBeenCalledTimes(1)
    const after = JSON.parse((await vault.storage.get('domino:llm-config'))!)
    expect(after.apiKey).toBeUndefined()
    expect(after.model).toBe('gpt-x') // the non-secret config stays readable
    expect(await vault.storage.get('domino:token:CRM|https://x')).toBeNull()

    // An empty vault does not fire again.
    expect(vault.controls.lock()).toBe(false)
    expect(onLocked).toHaveBeenCalledTimes(1)
  })

  it('the idle check wipes at the configured timeout and never when 0', async () => {
    const { kv, store } = fakeKv()
    const vault = createWebVault(kv)
    await vault.storage.set('domino:llm-config', CONFIG)
    vault.controls.setIdleMinutes(5)
    expect(store.get(KEY_IDLE_SETTING)).toBe('5')

    const t0 = Date.now()
    vault.checkIdle(t0 + 4 * 60_000)
    expect(vault.controls.hasSecrets()).toBe(true)
    vault.checkIdle(t0 + 5 * 60_000) // setIdleMinutes just stamped t0 as activity
    expect(vault.controls.hasSecrets()).toBe(false)

    vault.controls.setIdleMinutes(0) // 0 = never
    await vault.storage.set('domino:llm-config', CONFIG)
    vault.checkIdle(Date.now() + 10_000_000)
    expect(vault.controls.hasSecrets()).toBe(true)
  })

  it('storing a secret — apiKey or token — restarts the idle clock (#129)', async () => {
    vi.useFakeTimers({ now: Date.UTC(2026, 0, 1) })
    try {
      const { kv } = fakeKv()
      const vault = createWebVault(kv)
      vault.controls.setIdleMinutes(5)
      // Four quiet minutes, THEN the key is entered. The idle age counts
      // from the entry, not from the silence before it — the unfixed vault
      // read this key as already four minutes old and locked below.
      vi.advanceTimersByTime(4 * 60_000)
      await vault.storage.set('domino:llm-config', CONFIG)
      vi.advanceTimersByTime(4 * 60_000 + 59_000) // the key is 4:59 old, not 8:59
      vault.checkIdle()
      expect(vault.controls.hasSecrets()).toBe(true)
      // The token/sessionvars path is a secret store too, same clock rule.
      await vault.storage.set('domino:token:CRM|https://x', 'jwt-abc')
      vault.checkIdle()
      expect(vault.controls.hasSecrets()).toBe(true)
      // And it does expire the normal way: five quiet minutes lock it.
      vi.advanceTimersByTime(5 * 60_000)
      vault.checkIdle()
      expect(vault.controls.hasSecrets()).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('idle setting: default 10, junk falls back, valid values stick', () => {
    const { kv } = fakeKv()
    const vault = createWebVault(kv)
    expect(vault.controls.idleMinutes()).toBe(10)
    kv.setItem(KEY_IDLE_SETTING, 'not-a-number')
    expect(vault.controls.idleMinutes()).toBe(10)
    vault.controls.setIdleMinutes(30)
    expect(vault.controls.idleMinutes()).toBe(30)
    vault.controls.setIdleMinutes(Number.NaN)
    expect(vault.controls.idleMinutes()).toBe(10)
  })
})

describe('shouldLockVault', () => {
  it('fires at the timeout, not before; disabled never', () => {
    expect(shouldLockVault(0, 9 * 60_000 + 59_000, 10)).toBe(false)
    expect(shouldLockVault(0, 10 * 60_000, 10)).toBe(true)
    expect(shouldLockVault(0, 10 * 60_000, 0)).toBe(false)
    expect(shouldLockVault(0, 10 * 60_000, Number.NaN)).toBe(false)
    expect(shouldLockVault(0, -5, 10)).toBe(false)
  })
})

describe('webVault entries (storage audit)', () => {
  it('merges memory secrets back so sizes stay honest', async () => {
    const { kv, store } = fakeKv({
      'domino:llm-config': CONFIG,
      'domino:token:CRM|https://x': 'jwt-abc',
      'domino:lang': 'ko'
    })
    const vault = createWebVault(kv)
    const entries = new Map(await vault.storage.entries!())
    expect(store.has('domino:key-session-notice')).toBe(true) // armed…
    expect(entries.has('domino:key-session-notice')).toBe(false) // …but not "user data"
    expect(entries.get('domino:llm-config')).toContain('sk-super-secret-123')
    expect(entries.get('domino:token:CRM|https://x')).toBe('jwt-abc')
    expect(entries.get('domino:lang')).toBe('ko')
  })
})

describe('webVault mutation switch (domino:webkey-store=plain)', () => {
  // The switch is a TEST-BUILD affordance: only builds compiled with
  // VITE_WEBKEY_ALLOW_PLAIN=1 honor it. Stub that build flag for these
  // cases; the unstubbed suite (flag undefined) is the production case.
  beforeEach(() => vi.stubEnv('VITE_WEBKEY_ALLOW_PLAIN', '1'))
  afterEach(() => vi.unstubAllEnvs())

  it('persists exactly like the old plaintext build', async () => {
    const { kv, store } = fakeKv({ 'domino:webkey-store': 'plain' })
    const vault = createWebVault(kv)
    await vault.storage.set('domino:llm-config', CONFIG)
    expect(store.get('domino:llm-config')).toBe(CONFIG) // the key rides along
    expect(await vault.storage.get('domino:llm-config')).toBe(CONFIG)
    expect(vault.controls.lock()).toBe(false)
    expect(await vault.consumeMigrationNotice()).toBe(false)
  })

  it('a production bundle IGNORES the setting — always session-only', async () => {
    // #118 review R1: a hostile same-origin app sets the localStorage value
    // but the release build was compiled WITHOUT the flag — it must stay
    // session-only, never silently downgrade to the old plaintext persist.
    vi.stubEnv('VITE_WEBKEY_ALLOW_PLAIN', '') // compiled-out: empty, as in prod
    const { kv, store } = fakeKv({ 'domino:webkey-store': 'plain' })
    const vault = createWebVault(kv)
    await vault.storage.set('domino:llm-config', CONFIG)
    // The apiKey was stripped on the way to storage, exactly like a normal
    // session vault, despite the localStorage switch asking for plaintext.
    expect(store.get('domino:llm-config')).not.toContain('sk-super-secret-123')
    expect(JSON.parse(store.get('domino:llm-config')!).apiKey).toBeUndefined()
    expect(JSON.parse((await vault.storage.get('domino:llm-config'))!).apiKey).toBe(
      'sk-super-secret-123'
    )
  })

  it('a test build still needs the localStorage value: flag alone is not plaintext', async () => {
    // The compile flag only UNLOCKS the switch; the runtime value still has
    // to say plain, so an e2e run that forgets to seed it stays secure.
    const { kv, store } = fakeKv() // no domino:webkey-store set
    const vault = createWebVault(kv)
    await vault.storage.set('domino:llm-config', CONFIG)
    expect(store.get('domino:llm-config')).not.toContain('sk-super-secret-123')
  })
})
