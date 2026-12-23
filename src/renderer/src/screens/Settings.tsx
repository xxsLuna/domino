import { useEffect, useRef, useState, type CSSProperties } from 'react'
import type { UpdateCheckOutcome } from './UpdateDialog'
import {
  Button,
  Description,
  InputGroup,
  Input,
  Label,
  ListBox,
  Modal,
  Select,
  Switch,
  TextField
} from '@heroui/react'
import { PROVIDER_META, type LLMConfig, type ProviderId } from '@core/llm/types'
import {
  keyFormat,
  keyTestIdentity,
  testCooldownBlocked,
  testLlmConnection,
  type KeyFormat,
  type KeyTestErrorClass,
  type KeyTestResult
} from '@core/llm/connectionTest'
import {
  REASONING_LEVELS,
  anthropicOmitsTemperature,
  isOpenAIReasoningModel,
  isReasoningLevel,
  type ReasoningLevel
} from '@core/llm/reasoning'
import {
  DEFAULT_TOKEN_WARN,
  clearDominoLlmConfig,
  loadDominoLlmConfig,
  saveDominoLlmConfig,
  defaultLlmConfig,
  loadTokenWarn,
  saveLlmConfig,
  saveTokenWarn,
  type DominoSource
} from '@core/session/prefs'
import { clearConsent, lookupConsent, recordConsent } from '@core/session/openConsent'
import type { LoadedOpenConsent } from '../loadDomino'
import {
  clearAllDominoData,
  clearDominoData,
  clearTextCache,
  readStorageAudit,
  type DominoStorage,
  type StorageAudit
} from '@core/session/storageAudit'
import { ErrorDetails } from '@core/ui/components'
import { Icon } from '@core/ui/icons'
import { ModalDialog } from '../dialogModal'
import type { BannerError } from '../llmError'
import {
  getKeyStorageStatus,
  getStorage,
  getWebKeyControls,
  isElectron,
  type KeyStorageStatus
} from '../platform'
import { t, useI18n, LANGUAGES, type LangPref } from '../i18n'
import type { MessageKey } from '../i18nMessages'

declare const __APP_VERSION__: string

interface SettingsProps {
  config: LLMConfig
  /** Open domino — enables the per-domino LLM override section. */
  dominoId?: string | null
  /**
   * The open-consent answer for the open file (foreign opens only) — enables
   * the external-access consent section when the file declared `external`.
   */
  openConsent?: LoadedOpenConsent | null
  /** The open file's source: consent (per file) is keyed to it. */
  consentSource?: DominoSource | null
  onSaved: (config: LLMConfig) => void
  /** Called after the per-domino override is saved or cleared. */
  onDominoChanged?: () => void
  /** Consent just flipped to allow: reopen the open file with external on. */
  onConsentAllowed?: () => void
  /**
   * Desktop/phone shells: enables the info/update row. The callback re-runs
   * the updater check and opens the update dialog when something is new
   * (even a version "later" skipped); resolving false means nothing new.
   */
  updateCheck?: () => Promise<UpdateCheckOutcome>
  onClose: () => void
}

/** The reasoning select's label for a level ('default' = leave it to the runtime). */
function reasoningLabel(level: ReasoningLevel | 'default'): string {
  switch (level) {
    case 'default':
      return t('set.reasoningDefault')
    case 'none':
      return t('set.reasoningNone')
    case 'low':
      return t('set.reasoningLow')
    case 'medium':
      return t('set.reasoningMedium')
    case 'high':
      return t('set.reasoningHigh')
  }
}

function fmtBytes(n: number): string {
  if (n >= 1_048_576) return `${(n / 1_048_576).toFixed(1)} MB`
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${n} B`
}

function fmtWhen(at: number | null): string {
  if (!at) return ''
  return new Date(at).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  })
}

/** The stored key's format verdict, rendered as one short status line. */
const KEY_STATUS: Record<KeyFormat, { icon: string; cls: string; label: MessageKey }> = {
  registered: { icon: 'check', cls: 'text-success', label: 'set.keyStatusRegistered' },
  none: { icon: 'key', cls: 'text-muted', label: 'set.keyStatusNone' },
  invalid: { icon: 'alert', cls: 'text-warning', label: 'set.keyStatusInvalid' }
}

/** One human sentence per failure kind a connection test can hit. */
const KEY_TEST_FAIL: Record<KeyTestErrorClass, MessageKey> = {
  auth: 'set.keyTestAuth',
  model: 'set.keyTestModel',
  network: 'set.keyTestNetwork',
  rate_limit: 'set.keyTestRateLimit',
  server: 'set.keyTestServer',
  timeout: 'set.keyTestTimeout',
  unknown: 'set.keyTestUnknown'
}

/**
 * Destructive actions confirm in place: the first press arms the button for
 * 4s (label flips to 확인), the second press runs — no nested modal inside
 * the settings dialog, no accidental one-tap data loss.
 */
function DangerConfirm({
  label,
  onConfirm,
  busy
}: {
  label: string
  onConfirm: () => Promise<void> | void
  busy?: boolean
}): React.JSX.Element {
  const [armed, setArmed] = useState(false)
  useEffect(() => {
    if (!armed) return
    const t = window.setTimeout(() => setArmed(false), 4_000)
    return () => window.clearTimeout(t)
  }, [armed])
  return (
    <Button
      size="sm"
      variant={armed ? 'danger' : 'secondary'}
      isDisabled={busy}
      onPress={() => {
        if (armed) {
          setArmed(false)
          void onConfirm()
        } else {
          setArmed(true)
        }
      }}
    >
      {armed ? t('common.confirm') : label}
    </Button>
  )
}

function DominoRow({
  domino,
  busy,
  onCleared
}: {
  domino: DominoStorage
  busy: boolean
  onCleared: () => Promise<void> | void
}): React.JSX.Element {
  const host = domino.id.split('|')[1] || ''
  const parts = Object.entries(domino.parts)
  return (
    <div className="storage-row">
      <div className="storage-row-main">
        <div className="storage-row-title">
          <strong>{domino.name}</strong>
          {host ? <span className="text-xs text-muted">{host}</span> : null}
        </div>
        <div className="storage-parts">
          {parts.map(([part]) => (
            <span key={part} className="storage-part">
              {t(`set.part${part[0].toUpperCase()}${part.slice(1)}` as MessageKey)}
            </span>
          ))}
          <span className="storage-size">{fmtBytes(domino.bytes)}</span>
          {domino.lastUsed ? (
            <span className="text-xs text-muted">
              {t('set.lastUsed', { when: fmtWhen(domino.lastUsed) })}
            </span>
          ) : null}
        </div>
      </div>
      <DangerConfirm label={t('set.mgmtClear')} onConfirm={onCleared} busy={busy} />
    </div>
  )
}

export function Settings({
  config,
  dominoId,
  openConsent,
  consentSource,
  onSaved,
  onDominoChanged,
  onConsentAllowed,
  updateCheck,
  onClose
}: SettingsProps): React.JSX.Element {
  const [draft, setDraft] = useState<LLMConfig>({ ...config })
  const [saved, setSaved] = useState(false)
  const [saveError, setSaveError] = useState<BannerError | null>(null)
  const [showKey, setShowKey] = useState(false)
  const [tokenWarn, setTokenWarn] = useState<number>(DEFAULT_TOKEN_WARN)
  const [audit, setAudit] = useState<StorageAudit | null>(null)
  const [busy, setBusy] = useState(false)
  // Update row: the check lives in the update dialog; this row only runs it
  // and leaves one quiet line when the app is already on the newest build (a
  // failed check is the dialog's toast, never this line — B1).
  const [updateChecking, setUpdateChecking] = useState(false)
  const [updateNote, setUpdateNote] = useState<string | null>(null)
  // The version row shows the app process's own version; off desktop (no
  // bridge) or before the answer lands, the build-time constant stands in.
  const [appVersion, setAppVersion] = useState<string | null>(null)
  useEffect(() => {
    void window.dominoBridge?.update?.version?.()
      .then(setAppVersion)
      .catch(() => undefined)
  }, [])
  // Desktop secret-persistence warning: the keychain can't encrypt (a save
  // then lives for this session only), or an older build left a key on disk
  // unencrypted. Null off desktop, where neither case exists.
  const [keyStatus, setKeyStatus] = useState<KeyStorageStatus | null>(null)
  // Connection test: one minimal request through the real provider path.
  // Only the verdict is kept — the key itself never renders or logs.
  const [testing, setTesting] = useState(false)
  const [testResult, setTestResult] = useState<KeyTestResult | null>(null)
  // The verdict belongs to the config it was earned against: edit the key,
  // switch provider, model or URL and the result (and "last checked") reads
  // as not-yet-checked instead of falsely green for the new value.
  const [testedIdentity, setTestedIdentity] = useState<string | null>(null)
  // When the last run finished; a press right after it is the same tap again.
  const lastTestEndRef = useRef(0)
  // Per-domino override: independent draft so saving the global tab never
  // accidentally rewrites the override (and vice versa).
  const [useOverride, setUseOverride] = useState(false)
  const [ovDraft, setOvDraft] = useState<LLMConfig | null>(null)
  /**
   * The open file's recorded consent for its CURRENT definition: true allowed,
   * false refused, null no answer on record (the next open asks again).
   */
  const [consentAllowed, setConsentAllowed] = useState<boolean | null>(null)
  const consentVisible =
    openConsent?.externalDeclared === true && consentSource !== null && consentSource !== undefined
  const meta = PROVIDER_META[draft.provider]
  const { pref, setPref } = useI18n()
  // Web (#118): the session-key controls — null on desktop/Android, where
  // secrets sit in the keyring/Keystore and this whole section is moot.
  const webKeys = getWebKeyControls()
  const [keyIdle, setKeyIdle] = useState(0)

  // A wipe while this dialog is open: the draft's key line reads empty
  // again, exactly like the stored config the app now holds.
  useEffect(() => {
    if (!webKeys) return
    return webKeys.onLocked(() => {
      setDraft((d) => ({ ...d, apiKey: '' }))
      setSaved(false)
    })
  }, [webKeys])

  useEffect(() => {
    const storage = getStorage()
    setKeyIdle(webKeys?.idleMinutes() ?? 0)
    void (async () => {
      setTokenWarn(await loadTokenWarn(storage))
      setAudit(await readStorageAudit(storage))
      setKeyStatus(await getKeyStorageStatus())
      if (dominoId) {
        const existing = await loadDominoLlmConfig(storage, dominoId)
        if (existing) {
          setUseOverride(true)
          setOvDraft(existing)
        } else {
          setOvDraft({ ...config })
        }
      }
    })()
    // Only when the dialog (re)opens for a domino — config edits don't re-read.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dominoId])

  // Open consent for the file's CURRENT definition: the stored answer shows
  // its real state (a changed definition reads as "no answer", which it is).
  useEffect(() => {
    if (!consentVisible || !openConsent || !consentSource) return
    let live = true
    void lookupConsent(getStorage(), consentSource, openConsent.hash)
      .then((entry) => live && setConsentAllowed(entry ? entry.a === 'allow' : null))
      .catch(() => live && setConsentAllowed(null))
    return () => {
      live = false
    }
  }, [consentVisible, openConsent, consentSource])

  const toggleOverride = (on: boolean): void => {
    setUseOverride(on)
    if (!dominoId) return
    if (on) {
      setOvDraft((d) => d ?? { ...config })
      return
    }
    void (async () => {
      await clearDominoLlmConfig(getStorage(), dominoId)
      onDominoChanged?.()
    })()
  }

  const saveOverride = async (): Promise<void> => {
    if (!dominoId || !ovDraft) return
    setSaveError(null)
    try {
      await saveDominoLlmConfig(getStorage(), dominoId, ovDraft)
      onDominoChanged?.()
      setSaved(true)
      setKeyStatus(await getKeyStorageStatus())
      window.setTimeout(() => setSaved(false), 2_000)
    } catch (err) {
      setSaveError({ message: t('set.saveFail'), detail: (err as Error).message })
    }
  }

  const refreshAudit = async (): Promise<void> => {
    setAudit(await readStorageAudit(getStorage()))
  }

  const runMaintenance = async (fn: () => Promise<void>): Promise<void> => {
    setBusy(true)
    try {
      await fn()
      await refreshAudit()
    } finally {
      setBusy(false)
    }
  }

  const pickProvider = (provider: ProviderId): void => {
    const p = PROVIDER_META[provider]
    setDraft((d) => ({
      ...d,
      provider,
      baseUrl: p.defaultBaseUrl,
      model: p.defaultModel || d.model
    }))
    setSaved(false)
  }

  const edit = (patch: Partial<LLMConfig>): void => {
    setDraft((d) => ({ ...d, ...patch }))
    setSaved(false)
  }

  // What the STORED key looks like (a format read, no network): the saved
  // value, not the draft — after a save the parent hands back the new
  // config and this line follows. The test below runs on the draft, so an
  // unsaved key can be tried before committing to it.
  const savedKey = keyFormat(config.apiKey)

  const runKeyTest = async (): Promise<void> => {
    // The button is disabled while running; this catches the second tap of a
    // double-tap landing just after the run finished, so one intent never
    // spends two billed requests.
    if (testing || testCooldownBlocked(lastTestEndRef.current, Date.now())) return
    setTesting(true)
    setTestResult(null)
    const identity = keyTestIdentity(draft)
    try {
      const res = await testLlmConnection(draft)
      setTestResult(res)
      setTestedIdentity(identity)
      // The one log line this feature has: status, provider, error class.
      console.info(
        `[key-test] provider=${draft.provider} ${res.ok ? 'ok' : `fail:${res.errorClass}`}`
      )
    } finally {
      lastTestEndRef.current = Date.now()
      setTesting(false)
    }
  }
  // Show the verdict only while the draft still matches what it tested; any
  // key/provider/model/URL edit drops it (and the "last checked" stamp).
  const shownResult =
    testResult && testedIdentity === keyTestIdentity(draft) ? testResult : null

  // One warning block, shown wherever a key is saved. Desktop only (the
  // status query answers null elsewhere): without an OS keyring a saved key
  // is kept for this session only, a legacy `plain:` value on disk is
  // readable until the user saves again, a locked keyring only holds the
  // stored values until it unlocks, and bytes that will not open (a moved
  // machine, a reset keychain) need one re-save and are kept until then.
  const keyWarning =
    keyStatus === null ? null : (
      <>
        {!keyStatus.encryptionAvailable ? (
          <p className="-mt-2 flex items-start gap-1 text-xs text-warning" role="alert">
            <Icon name="key" size={12} />
            <span>{t('set.keySessionOnly')}</span>
          </p>
        ) : null}
        {keyStatus.temporarilyLocked && keyStatus.encryptionAvailable ? (
          <p className="-mt-2 flex items-start gap-1 text-xs text-warning" role="alert">
            <Icon name="key" size={12} />
            <span>{t('set.keyTemporarilyLocked')}</span>
          </p>
        ) : null}
        {keyStatus.undecryptableKeys.length > 0 ? (
          <p className="-mt-2 flex items-start gap-1 text-xs text-warning" role="alert">
            <Icon name="alert" size={12} />
            <span>{t('set.keyUndecryptable')}</span>
          </p>
        ) : null}
        {keyStatus.unencryptedKeys.length > 0 ? (
          <p className="-mt-2 flex items-start gap-1 text-xs text-warning" role="alert">
            <Icon name="alert" size={12} />
            <span>{t('set.keyLegacyPlain')}</span>
          </p>
        ) : null}
      </>
    )

  const save = async (): Promise<void> => {
    setSaveError(null)
    try {
      await saveLlmConfig(getStorage(), draft)
      onSaved(draft)
      setSaved(true)
      // A re-read may clear the legacy warning (the new save encrypted it);
      // the session-only line must reflect what the store just did.
      setKeyStatus(await getKeyStorageStatus())
    } catch (err) {
      // e.g. a corrupt secure store refuses to be overwritten
      setSaveError({ message: t('set.saveFail'), detail: (err as Error).message })
    }
  }

  return (
    <Modal.Backdrop isOpen onOpenChange={(open) => !open && onClose()} variant="blur">
      <Modal.Container size="md" placement="auto" scroll="inside">
        {/* .modal__dialog--settings: the header/scroll-body seam treatment —
            a fixed header band, a hairline and a top fade at the body edge,
            and a scroll-margin on the fields (styles.css #113). */}
        <ModalDialog aria-label={t('common.settings')} className="modal__dialog--settings">
          <Modal.CloseTrigger aria-label={t('common.close')} />
          <Modal.Header>
            <Modal.Heading>{t('common.settings')}</Modal.Heading>
            <p className="text-sm text-muted">
              LLM Provider (BYOK) — {isElectron() ? t('set.llmDescElectron') : t('set.llmDescWeb')}{' '}
              {t('set.llmDescTail')}
            </p>
          </Modal.Header>
          <Modal.Body className="flex flex-col gap-4">
            <Select
              value={draft.provider}
              onChange={(key) => key && pickProvider(key as ProviderId)}
              fullWidth
            >
              <Label>{t('set.provider')}</Label>
              <Select.Trigger>
                <Select.Value>{({ selectedText }) => selectedText}</Select.Value>
                <Select.Indicator />
              </Select.Trigger>
              <Description>{t(meta.noteKey)}</Description>
              <Select.Popover>
                <ListBox>
                  {(Object.keys(PROVIDER_META) as ProviderId[]).map((id) => (
                    <ListBox.Item key={id} id={id} textValue={t(PROVIDER_META[id].labelKey)}>
                      <span className="flex flex-col">
                        <span>{t(PROVIDER_META[id].labelKey)}</span>
                        <span className="text-xs text-muted">{PROVIDER_META[id].endpoint}</span>
                      </span>
                      <ListBox.ItemIndicator />
                    </ListBox.Item>
                  ))}
                </ListBox>
              </Select.Popover>
            </Select>

            <TextField value={draft.baseUrl ?? ''} onChange={(v) => edit({ baseUrl: v })} fullWidth>
              <Label>{t('set.baseUrl')}</Label>
              <Input placeholder={meta.defaultBaseUrl} />
            </TextField>
            <p className="-mt-2 text-xs text-muted">{t('set.baseUrlNote')}</p>

            <TextField value={draft.model} onChange={(v) => edit({ model: v })} fullWidth>
              <Label>{t('set.model')}</Label>
              <Input placeholder={meta.defaultModel} />
            </TextField>

            <Select
              value={draft.reasoning ?? 'default'}
              onChange={(key) => {
                const v = String(key)
                edit({ reasoning: isReasoningLevel(v) ? v : undefined })
              }}
              fullWidth
            >
              <Label>{t('set.reasoning')}</Label>
              <Select.Trigger>
                <Select.Value>{({ selectedText }) => selectedText}</Select.Value>
                <Select.Indicator />
              </Select.Trigger>
              <Description>{t('set.reasoningNote')}</Description>
              <Select.Popover>
                <ListBox>
                  {(['default', ...REASONING_LEVELS] as const).map((level) => (
                    <ListBox.Item key={level} id={level} textValue={reasoningLabel(level)}>
                      {reasoningLabel(level)}
                      <ListBox.ItemIndicator />
                    </ListBox.Item>
                  ))}
                </ListBox>
              </Select.Popover>
            </Select>

            {/* OpenAI reasoning models (o-series, gpt-5) and the newer Claude
                models (Opus 4.7+, Sonnet 5+, Haiku 5.5, Fable) reject a
                temperature: the adapters never send one, so the slider would
                only lie. */}
            {isOpenAIReasoningModel(draft.model) ||
            (draft.provider === 'anthropic' && anthropicOmitsTemperature(draft.model)) ? (
              <p className="text-xs text-muted">{t('set.tempReasoning')}</p>
            ) : (
              <div className="flex flex-col gap-1">
                <span className="text-sm">
                  {t('set.temp')}{' '}
                  <span className="text-muted">({(draft.temperature ?? 0.7).toFixed(1)})</span>
                </span>
                <input
                  type="range"
                  min={0}
                  max={2}
                  step={0.1}
                  value={draft.temperature ?? 0.7}
                  onChange={(e) => edit({ temperature: Number(e.target.value) })}
                  aria-label={t('set.temp')}
                  className="range-44 w-full cursor-pointer"
                  style={
                    {
                      // The filled run of the custom-drawn track (.range-44).
                      '--range-fill': `${((draft.temperature ?? 0.7) / 2) * 100}%`
                    } as CSSProperties
                  }
                />
                <span className="text-xs text-muted">{t('set.tempNote')}</span>
              </div>
            )}

            <TextField
              type={showKey ? 'text' : 'password'}
              value={draft.apiKey ?? ''}
              onChange={(v) => edit({ apiKey: v })}
              autoComplete="off"
              fullWidth
            >
              <Label>{t('set.apiKey')}</Label>
              <InputGroup fullWidth>
                <InputGroup.Prefix>
                  <Icon name="key" className="text-muted" />
                </InputGroup.Prefix>
                <InputGroup.Input placeholder={meta.keyHint} />
                <InputGroup.Suffix>
                  <Button
                    isIconOnly
                    size="sm"
                    variant="ghost"
                    aria-label={showKey ? t('set.hideKey') : t('set.showKey')}
                    onPress={() => setShowKey((v) => !v)}
                  >
                    <Icon name="eye" />
                  </Button>
                </InputGroup.Suffix>
              </InputGroup>
            </TextField>
            {keyWarning}

            {/* The key line: what the stored value looks like, and a one-request
                "does it actually work" check. The key text never renders here —
                only its status, the model, the latency and when it was checked. */}
            <div className="-mt-2 flex flex-wrap items-center gap-2">
              <span
                className={`flex items-center gap-1 text-xs ${KEY_STATUS[savedKey].cls}`}
                role="status"
              >
                <Icon name={KEY_STATUS[savedKey].icon} size={12} />
                {t(KEY_STATUS[savedKey].label)}
              </span>
              <Button size="sm" variant="secondary" isDisabled={testing} onPress={() => void runKeyTest()}>
                {testing ? t('set.keyTesting') : t('set.keyTest')}
              </Button>
              {shownResult ? (
                <span className="ms-auto text-xs text-muted">
                  {t('set.keyTestChecked', { when: fmtWhen(shownResult.at) })}
                </span>
              ) : null}
            </div>
            {shownResult ? (
              shownResult.ok ? (
                <p className="-mt-1 flex items-center gap-1 text-xs text-success" role="status">
                  <Icon name="check" size={12} />
                  {t('set.keyTestOk', { model: shownResult.model, ms: shownResult.latencyMs })}
                </p>
              ) : (
                <div className="-mt-1 flex flex-col gap-0.5" role="alert">
                  <p className="flex items-start gap-1 text-xs text-danger">
                    <Icon name="alert" size={12} />
                    <span>{t(KEY_TEST_FAIL[shownResult.errorClass])}</span>
                  </p>
                  <p className="ps-4 text-[11px] break-all text-muted">{shownResult.detail}</p>
                </div>
              )
            ) : null}

            {/* Web only (#118): keys are session memory here — no "remember
                on this device" opt-in until a wrapped store exists (P1), so
                the honest controls are the idle wipe and a manual one. */}
            {webKeys ? (
              <section aria-label={t('set.webKeyTitle')} className="storage-section">
                <h4 className="storage-heading">{t('set.webKeyTitle')}</h4>
                <p className="text-xs text-muted">{t('set.webKeyNote')}</p>
                <TextField
                  value={String(keyIdle)}
                  onChange={(v) => {
                    const n = Number(v)
                    if (Number.isFinite(n) && n >= 0) {
                      setKeyIdle(n)
                      webKeys.setIdleMinutes(n)
                    }
                  }}
                  fullWidth
                >
                  <Label>{t('set.keyIdle')}</Label>
                  <Input type="number" min={0} step={1} />
                  <Description>{t('set.keyIdleNote')}</Description>
                </TextField>
                <div className="flex justify-end">
                  <Button size="sm" variant="secondary" onPress={() => webKeys.lock()}>
                    {t('set.keyLock')}
                  </Button>
                </div>
              </section>
            ) : null}

            <Select value={pref} onChange={(key) => key && setPref(key as LangPref)} fullWidth>
              <Label>{t('set.lang')}</Label>
              <Select.Trigger>
                <Select.Value>{({ selectedText }) => selectedText}</Select.Value>
                <Select.Indicator />
              </Select.Trigger>
              <Description>{t('set.langNote')}</Description>
              <Select.Popover>
                <ListBox>
                  <ListBox.Item key="auto" id="auto" textValue={t('set.langAuto')}>
                    <span>{t('set.langAuto')}</span>
                    <ListBox.ItemIndicator />
                  </ListBox.Item>
                  {LANGUAGES.map((l) => (
                    <ListBox.Item key={l.id} id={l.id} textValue={l.label}>
                      <span>{l.label}</span>
                      <ListBox.ItemIndicator />
                    </ListBox.Item>
                  ))}
                </ListBox>
              </Select.Popover>
            </Select>

            <TextField
              value={String(tokenWarn)}
              onChange={(v) => {
                const n = Number(v)
                if (Number.isFinite(n) && n >= 0) {
                  setTokenWarn(Math.round(n))
                  // A guard setting must never wait for another 저장 press.
                  void saveTokenWarn(getStorage(), Math.round(n))
                }
              }}
              fullWidth
            >
              <Label>{t('set.tokenWarn')}</Label>
              <Input type="number" min={0} step={10000} />
              <Description>{t('set.tokenWarnNote')}</Description>
            </TextField>

            {dominoId ? (
              <section aria-label={t('set.dominoLlmTitle')} className="storage-section">
                <Switch
                  isSelected={useOverride}
                  onChange={toggleOverride}
                  aria-label={t('set.dominoLlmTitle')}
                >
                  <Switch.Content className="flex w-full items-center justify-between gap-4">
                    <span className="flex min-w-0 flex-col">
                      <span className="text-sm font-medium">{t('set.dominoLlmTitle')}</span>
                      <span className="text-xs text-muted">{t('set.dominoLlmNote')}</span>
                    </span>
                    <Switch.Control>
                      <Switch.Thumb />
                    </Switch.Control>
                  </Switch.Content>
                </Switch>
                {useOverride && ovDraft ? (
                  <div className="storage-row storage-row--override">
                    <Select
                      value={ovDraft.provider}
                      onChange={(key) =>
                        key && setOvDraft((d) => d && { ...d, provider: key as ProviderId })
                      }
                      fullWidth
                    >
                      <Label>{t('set.provider')}</Label>
                      <Select.Trigger>
                        <Select.Value>{({ selectedText }) => selectedText}</Select.Value>
                        <Select.Indicator />
                      </Select.Trigger>
                      <Select.Popover>
                        <ListBox>
                          {(Object.keys(PROVIDER_META) as ProviderId[]).map((id) => (
                            <ListBox.Item key={id} id={id} textValue={t(PROVIDER_META[id].labelKey)}>
                              <span>{t(PROVIDER_META[id].labelKey)}</span>
                              <ListBox.ItemIndicator />
                            </ListBox.Item>
                          ))}
                        </ListBox>
                      </Select.Popover>
                    </Select>
                    <TextField
                      value={ovDraft.baseUrl ?? ''}
                      onChange={(v) => setOvDraft((d) => d && { ...d, baseUrl: v })}
                      fullWidth
                    >
                      <Label>{t('set.baseUrl')}</Label>
                      <Input placeholder={PROVIDER_META[ovDraft.provider].defaultBaseUrl} />
                    </TextField>
                    <TextField
                      value={ovDraft.model}
                      onChange={(v) => setOvDraft((d) => d && { ...d, model: v })}
                      fullWidth
                    >
                      <Label>{t('set.model')}</Label>
                      <Input placeholder={PROVIDER_META[ovDraft.provider].defaultModel} />
                    </TextField>
                    <TextField
                      value={ovDraft.apiKey ?? ''}
                      onChange={(v) => setOvDraft((d) => d && { ...d, apiKey: v })}
                      type="password"
                      autoComplete="off"
                      fullWidth
                    >
                      <Label>{t('set.apiKey')}</Label>
                      <Input placeholder={t('set.ovKeyHint')} />
                    </TextField>
                    <div className="flex justify-end">
                      <Button size="sm" onPress={() => void saveOverride()}>
                        {t('set.dominoLlmSave')}
                      </Button>
                    </div>
                  </div>
                ) : null}
              </section>
            ) : null}

            {/* --------------------- open consent (external) --------------------- */}
            {consentVisible && openConsent && consentSource ? (
              <section aria-label={t('set.consentTitle')} className="storage-section">
                <h4 className="storage-heading">{t('set.consentTitle')}</h4>
                <p className="text-xs text-muted" role="status">
                  {consentAllowed === null
                    ? t('set.consentAsk')
                    : consentAllowed
                      ? t('set.consentAllowed')
                      : t('set.consentDenied')}
                </p>
                <p className="text-xs text-muted">{t('set.consentNote')}</p>
                <div className="flex justify-end">
                  {consentAllowed ? (
                    <Button
                      size="sm"
                      variant="secondary"
                      onPress={() =>
                        void clearConsent(getStorage(), consentSource).then(() =>
                          setConsentAllowed(null)
                        )
                      }
                    >
                      {t('set.consentRevoke')}
                    </Button>
                  ) : (
                    <Button
                      size="sm"
                      onPress={() =>
                        void recordConsent(getStorage(), consentSource, openConsent.hash, 'allow').then(
                          () => {
                            setConsentAllowed(true)
                            onConsentAllowed?.()
                          }
                        )
                      }
                    >
                      {t('set.consentAllow')}
                    </Button>
                  )}
                </div>
              </section>
            ) : null}

            {/* ------------------------- info section -------------------------- */}
            {updateCheck ? (
              <section aria-label={t('up.infoTitle')} className="storage-section">
                <h4 className="storage-heading">{t('up.infoTitle')}</h4>
                {/* Version row: what the app process itself reports. */}
                <div className="storage-row">
                  <div className="storage-row-main">
                    <div className="storage-row-title">
                      <strong>{t('up.versionRow')}</strong>
                    </div>
                  </div>
                  <span className="text-xs font-mono">v{appVersion ?? __APP_VERSION__}</span>
                </div>
                {/* Update row: the dialog opens only on a successful check;
                    "latest" is one quiet line, failure is the dialog's own
                    toast — never this line, never a fake up-to-date claim. */}
                <div className="storage-row">
                  <div className="storage-row-main">
                    <div className="storage-row-title">
                      <strong>{t('up.updateRow')}</strong>
                    </div>
                    {updateNote ? (
                      <span className="text-xs text-muted" role="status">
                        {updateNote}
                      </span>
                    ) : null}
                  </div>
                  <Button
                    size="sm"
                    variant="secondary"
                    isDisabled={updateChecking}
                    onPress={() => {
                      setUpdateChecking(true)
                      setUpdateNote(null)
                      void updateCheck()
                        .then((outcome) => {
                          if (outcome === 'latest') setUpdateNote(t('up.latest'))
                        })
                        .finally(() => setUpdateChecking(false))
                    }}
                  >
                    {updateChecking ? t('up.checking') : t('up.checkNow')}
                  </Button>
                </div>
              </section>
            ) : null}

            {/* ------------------------ domino 관리 ------------------------ */}
            <section aria-label={t('set.mgmtTitle')} className="storage-section">
              <h4 className="storage-heading">{t('set.mgmtTitle')}</h4>
              <p className="text-xs text-muted">{t('set.mgmtDesc')}</p>

              {audit === null ? (
                <p className="text-xs text-muted">{t('set.mgmtUnsupported')}</p>
              ) : audit.dominoes.length === 0 ? (
                <p className="text-xs text-muted">{t('set.mgmtNone')}</p>
              ) : (
                <>
                  <p className="storage-summary">
                    <Icon name="box" size={14} />{' '}
                    {t('set.mgmtSummary', {
                      n: audit.dominoes.length,
                      size: fmtBytes(audit.totalBytes)
                    })}
                  </p>
                  {audit.dominoes.map((d) => (
                    <DominoRow
                      key={d.id}
                      domino={d}
                      busy={busy}
                      onCleared={() => runMaintenance(() => clearDominoData(getStorage(), d.id))}
                    />
                  ))}
                </>
              )}

              {audit && (audit.texts.keys > 0 || audit.dominoes.length > 0) ? (
                <div className="storage-row storage-row--maintenance">
                  <div className="storage-row-main">
                    <div className="storage-row-title">
                      <strong>{t('set.textsTitle')}</strong>
                      <span className="storage-size">{fmtBytes(audit.texts.bytes)}</span>
                    </div>
                    <span className="text-xs text-muted">
                      {t('set.textsDesc', { n: audit.texts.keys })}
                    </span>
                  </div>
                  <DangerConfirm
                    label={t('set.textsClear')}
                    onConfirm={() => runMaintenance(() => clearTextCache(getStorage()))}
                    busy={busy}
                  />
                </div>
              ) : null}

              {audit && audit.dominoes.length > 0 ? (
                <div className="storage-row storage-row--maintenance">
                  <div className="storage-row-main">
                    <div className="storage-row-title">
                      <strong>{t('set.allTitle')}</strong>
                    </div>
                    <span className="text-xs text-muted">{t('set.allDesc')}</span>
                  </div>
                  <DangerConfirm
                    label={t('set.allBtn')}
                    onConfirm={() => runMaintenance(() => clearAllDominoData(getStorage()))}
                    busy={busy}
                  />
                </div>
              ) : null}
            </section>
          </Modal.Body>
          <Modal.Footer className="flex flex-wrap items-center justify-between gap-2">
            <Button
              variant="tertiary"
              onPress={() => {
                setDraft({ ...defaultLlmConfig(), provider: draft.provider })
                setSaved(false)
              }}
            >
              {t('set.restore')}
            </Button>
            <div className="flex items-center gap-3">
              {saveError ? (
                <span className="flex items-center gap-2">
                  <span className="text-sm text-danger" role="alert">
                    {saveError.message}
                  </span>
                  {/* The store's own words stay out of the sentence — they are
                      the collapsed technical line under it. */}
                  {saveError.detail ? <ErrorDetails text={saveError.detail} /> : null}
                </span>
              ) : null}
              {saved ? (
                <span className="flex items-center gap-1 text-sm text-success" role="status">
                  <Icon name="check" /> {t('set.saved')}
                </span>
              ) : null}
              <Button onPress={() => void save()}>{t('set.save')}</Button>
            </div>
          </Modal.Footer>
        </ModalDialog>
      </Modal.Container>
    </Modal.Backdrop>
  )
}
