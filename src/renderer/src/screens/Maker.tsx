import { useRef, useState } from 'react'
import { Button, Card, Chip, Label, Spinner, TextArea, TextField, Tooltip } from '@heroui/react'
import { createAdapter, needsApiKey, type ChatMessage, type LLMConfig } from '@core/llm'
import { formatAnswers, runMakerTurn, type MakerQuestion, type MakerStep } from '@core/maker/maker'
import { Alert } from '@core/ui/components'
import type { BannerError } from '../llmError'
import { Icon } from '@core/ui/icons'
import { t } from '../i18n'
import { saveDominoFile, DominoSaveError } from '../exportDomino'

interface MakerProps {
  config: LLMConfig
  onBack: () => void
  onOpenSettings: () => void
  /** Open the finished file in the runtime. */
  onOpenDomino: (text: string) => void
}

type Phase =
  | { kind: 'compose' }
  | { kind: 'working'; draft?: string }
  | { kind: 'failed' }
  | { kind: 'questions'; step: Extract<MakerStep, { type: 'questions' }> }
  | { kind: 'result'; step: Extract<MakerStep, { type: 'domino' }> }

/** A catalog message, or English text while the key is not in the catalog yet. */
const tr = (key: string, fallback: string): string => {
  const msg = t(key)
  return msg === key ? fallback : msg
}

interface Round {
  questions: MakerQuestion[]
  answers: Record<string, string>
}

/**
 * One-tap starting points: a rich, well-specified description beats a blank
 * textarea — picking a tile drops a complete brief into the composer.
 */
const TEMPLATES: Array<{ key: string; icon: string }> = [
  { key: 't1', icon: 'list' },
  { key: 't2', icon: 'inbox' },
  { key: 't3', icon: 'chart' },
  { key: 't4', icon: 'file' },
  { key: 't5', icon: 'users' },
  { key: 't6', icon: 'check' }
]

export function Maker({
  config,
  onBack,
  onOpenSettings,
  onOpenDomino
}: MakerProps): React.JSX.Element {
  const [description, setDescription] = useState('')
  const [phase, setPhase] = useState<Phase>({ kind: 'compose' })
  const [answers, setAnswers] = useState<Record<string, string>>({})
  const [rounds, setRounds] = useState<Round[]>([])
  const [refine, setRefine] = useState('')
  const [error, setError] = useState<BannerError | null>(null)
  const [copied, setCopied] = useState(false)
  const history = useRef<ChatMessage[]>([])
  const run = useRef(0)

  const needsKey = needsApiKey(config)

  const step = async (userMessage: string): Promise<void> => {
    const mine = ++run.current
    setError(null)
    setPhase({ kind: 'working' })
    history.current.push({ role: 'user', content: userMessage })
    // Without this catch a network/provider failure leaves the UI wedged on
    // "working" and the rejection goes unhandled.
    try {
      const result = await runMakerTurn({
        adapter: createAdapter(config),
        history: history.current,
        onProgress: (p) => {
          if (run.current === mine && p.draft) setPhase({ kind: 'working', draft: p.draft })
        }
      })
      if (run.current !== mine) return
      if (result.type === 'questions') {
        setAnswers({})
        setPhase({ kind: 'questions', step: result })
      } else if (result.type === 'domino') {
        setRefine('')
        setPhase({ kind: 'result', step: result })
      } else {
        setError({ message: result.message })
        setPhase(
          history.current.some((m) => m.role === 'assistant')
            ? { kind: 'failed' }
            : { kind: 'compose' }
        )
      }
    } catch (err) {
      if (run.current !== mine) return
      setError({ message: (err as Error).message })
      setPhase(
        history.current.some((m) => m.role === 'assistant')
          ? { kind: 'failed' }
          : { kind: 'compose' }
      )
    }
  }

  const start = (): void => {
    history.current = []
    setRounds([])
    void step(description.trim())
  }

  const submitAnswers = (questions: MakerQuestion[]): void => {
    setRounds((r) => [...r, { questions, answers }])
    void step(formatAnswers(questions, answers))
  }

  /** Skip the questions: every blank already means "알아서" — send them all. */
  const decideAll = (questions: MakerQuestion[]): void => {
    setRounds((r) => [...r, { questions, answers: {} }])
    void step(formatAnswers(questions, {}))
  }

  const reset = (): void => {
    run.current++
    history.current = []
    setRounds([])
    setError(null)
    setPhase({ kind: 'compose' })
  }

  /** Save the finished file; on Android this shares it out of the app (see exportDomino). */
  const save = (name: string, content: string): void => {
    void saveDominoFile(name, content).catch((err: unknown) =>
      setError(
        err instanceof DominoSaveError && err.phase === 'share'
          ? { message: t('maker.shareFail'), detail: err.reason }
          : { message: t('maker.saveFail') }
      )
    )
  }

  const copy = async (content: string): Promise<void> => {
    try {
      await navigator.clipboard.writeText(content)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch {
      setError({ message: t('maker.clipboardFail') })
    }
  }

  return (
    <div className="welcome">
      <header className="flex items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2">
          <Tooltip delay={600}>
            <Button isIconOnly variant="ghost" aria-label={t('maker.home')} onPress={onBack}>
              <Icon name="back" size={18} />
            </Button>
            <Tooltip.Content>{t('maker.home')}</Tooltip.Content>
          </Tooltip>
          <div className="min-w-0">
            <h1 className="text-xl font-semibold tracking-tight">domino maker</h1>
            <p className="text-sm text-muted">{t('maker.subtitle')}</p>
          </div>
        </div>
        <Tooltip delay={600}>
          <Button
            isIconOnly
            variant="secondary"
            aria-label={t('common.settings')}
            onPress={onOpenSettings}
          >
            <Icon name="settings" size={18} />
          </Button>
          <Tooltip.Content>{t('common.settings')}</Tooltip.Content>
        </Tooltip>
      </header>

      {needsKey ? (
        <Card>
          <Card.Content className="flex flex-col gap-3 sm:flex-row sm:items-center">
            <p className="flex-1 text-sm">{t('maker.needKey')}</p>
            <Button variant="secondary" onPress={onOpenSettings}>
              <Icon name="key" />
              {t('maker.openSettings')}
            </Button>
          </Card.Content>
        </Card>
      ) : null}

      {error ? (
        <Alert
          variant="danger"
          title={t('maker.failTitle')}
          message={error.message}
          details={error.detail}
          onClose={() => setError(null)}
        />
      ) : null}

      {phase.kind === 'compose' ? (
        <Card>
          <Card.Header>
            <Card.Title>{t('maker.composeTitle')}</Card.Title>
            <Card.Description>{t('maker.composeDesc')}</Card.Description>
          </Card.Header>
          <Card.Content className="flex flex-col gap-3">
            <TextField
              value={description}
              onChange={setDescription}
              aria-label={t('maker.descAria')}
              fullWidth
            >
              <TextArea rows={9} placeholder={t('maker.composePlaceholder')} />
            </TextField>
            <div className="maker-templates" aria-label={t('maker.templatesAria')}>
              {TEMPLATES.map((tpl) => (
                <button
                  key={tpl.key}
                  type="button"
                  className="maker-template"
                  onClick={() =>
                    setDescription(
                      `${t(`maker.${tpl.key}.prompt`)}\n\n${t('maker.templateLangNote')}`
                    )
                  }
                  title={t(`maker.${tpl.key}.prompt`)}
                >
                  <Icon name={tpl.icon} size={18} />
                  <span className="maker-template-text">
                    <strong>{t(`maker.${tpl.key}.title`)}</strong>
                    <span>{t(`maker.${tpl.key}.desc`)}</span>
                  </span>
                </button>
              ))}
            </div>
            <div className="flex justify-end">
              <Button onPress={start} isDisabled={!description.trim() || needsKey}>
                <Icon name="rocket" />
                {t('maker.make')}
              </Button>
            </div>
          </Card.Content>
        </Card>
      ) : (
        <Card>
          <Card.Content className="flex flex-col gap-3">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <p className="text-xs font-medium text-muted">{t('maker.summaryLabel')}</p>
                <p className="mt-1 line-clamp-3 whitespace-pre-line text-sm">{description}</p>
              </div>
              <Button size="sm" variant="ghost" onPress={reset}>
                {t('maker.reset')}
              </Button>
            </div>
            {rounds.map((round, i) => (
              <div key={i} className="border-t border-separator pt-3">
                <p className="text-xs font-medium text-muted">{t('maker.answers', { n: i + 1 })}</p>
                <ul className="mt-1 flex flex-col gap-1 text-sm">
                  {round.questions.map((q) => (
                    <li key={q.id}>
                      <span className="text-muted">{q.question}</span>{' '}
                      <span>{round.answers[q.id]?.trim() || t('maker.anyAnswer')}</span>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </Card.Content>
        </Card>
      )}

      {phase.kind === 'working' ? (
        <Card>
          <Card.Content className="flex flex-col gap-3">
            <p className="flex items-center gap-2 text-sm text-muted" role="status">
              <Spinner size="sm" />
              {phase.draft ? t('maker.workingWrite') : t('maker.workingRead')}
            </p>
            {phase.draft ? <pre className="maker-code">{phase.draft}</pre> : null}
          </Card.Content>
        </Card>
      ) : null}

      {phase.kind === 'failed' ? (
        <div className="flex justify-end gap-2">
          <Button variant="secondary" onPress={reset}>
            {t('maker.reset')}
          </Button>
          <Button onPress={() => void step('Please continue from where you stopped.')}>
            <Icon name="refresh" />
            {t('maker.retry')}
          </Button>
        </div>
      ) : null}

      {phase.kind === 'questions' ? (
        <Card>
          <Card.Header>
            <Card.Title>{t('maker.questionsTitle')}</Card.Title>
            {phase.step.intro ? <Card.Description>{phase.step.intro}</Card.Description> : null}
          </Card.Header>
          <Card.Content>
            <form
              className="flex flex-col gap-5"
              onSubmit={(e) => {
                e.preventDefault()
                submitAnswers(phase.step.questions)
              }}
            >
              {phase.step.questions.map((q) => (
                <div key={q.id} className="flex flex-col gap-2">
                  <TextField
                    value={answers[q.id] ?? ''}
                    onChange={(v) => setAnswers((a) => ({ ...a, [q.id]: v }))}
                    variant="secondary"
                    fullWidth
                  >
                    <Label>{q.question}</Label>
                    <TextArea
                      rows={2}
                      placeholder={q.placeholder ?? t('maker.answerPlaceholder')}
                    />
                  </TextField>
                  {q.why ? <p className="text-xs text-muted">{q.why}</p> : null}
                  {q.options?.length ? (
                    <div className="flex flex-wrap gap-2">
                      {q.options.map((o) => (
                        <button
                          key={o}
                          type="button"
                          className="cursor-pointer"
                          onClick={() => setAnswers((a) => ({ ...a, [q.id]: o }))}
                        >
                          <Chip
                            size="sm"
                            variant={answers[q.id] === o ? 'primary' : 'soft'}
                            color="accent"
                          >
                            {o}
                          </Chip>
                        </button>
                      ))}
                    </div>
                  ) : null}
                </div>
              ))}
              <div className="flex flex-wrap justify-end gap-2">
                <Button
                  type="button"
                  variant="secondary"
                  onPress={() => decideAll(phase.step.questions)}
                >
                  {t('maker.decideAll')}
                </Button>
                <Button type="submit">
                  <Icon name="send" />
                  {t('maker.sendAnswers')}
                </Button>
              </div>
            </form>
          </Card.Content>
        </Card>
      ) : null}

      {phase.kind === 'result' ? (
        <Card>
          <Card.Header>
            <div className="flex flex-wrap items-center gap-2">
              <Card.Title>{phase.step.name}.domino</Card.Title>
              <Chip size="sm" variant="soft" color="success">
                <Icon name="check" size={12} />
                <Chip.Label>{t('maker.validated')}</Chip.Label>
              </Chip>
            </div>
            {phase.step.summary ? <Card.Description>{phase.step.summary}</Card.Description> : null}
          </Card.Header>
          <Card.Content className="flex flex-col gap-4">
            {phase.step.assumptions.length ? (
              <div className="rounded-2xl bg-default p-3 text-sm">
                <p className="mb-1 font-medium">{t('maker.assumptions')}</p>
                <ul className="list-disc pl-5 text-muted">
                  {phase.step.assumptions.map((a, i) => (
                    <li key={i}>{a}</li>
                  ))}
                </ul>
              </div>
            ) : null}
            {phase.step.warnings.length ? (
              // Consistency problems the repair round could not fix: the file
              // runs, but these parts may not behave as described.
              <div className="rounded-2xl bg-warning-soft p-3 text-sm" role="note">
                <p className="mb-1 flex items-center gap-1 font-medium text-warning-soft-foreground">
                  <Icon name="alert" size={14} />
                  {tr('maker.warnings', 'Parts that may not work as described')}
                </p>
                <ul className="list-disc pl-5 text-muted">
                  {phase.step.warnings.map((w, i) => (
                    <li key={i}>{w.replace(/^line \d+: /, '')}</li>
                  ))}
                </ul>
              </div>
            ) : null}
            <pre className="maker-code">{phase.step.content}</pre>
            <div className="flex flex-wrap justify-end gap-2">
              <Button variant="secondary" onPress={() => void copy(phase.step.content)}>
                <Icon name={copied ? 'check' : 'copy'} />
                {copied ? t('common.copied') : t('common.copy')}
              </Button>
              <Button variant="secondary" onPress={() => save(phase.step.name, phase.step.content)}>
                <Icon name="download" />
                {t('maker.saveFile')}
              </Button>
              <Button onPress={() => onOpenDomino(phase.step.content)}>
                <Icon name="rocket" />
                {t('maker.runNow')}
              </Button>
            </div>
            <form
              className="flex flex-col gap-2 border-t border-separator pt-4"
              onSubmit={(e) => {
                e.preventDefault()
                if (refine.trim()) void step(refine.trim())
              }}
            >
              <TextField value={refine} onChange={setRefine} variant="secondary" fullWidth>
                <Label>{t('maker.refineLabel')}</Label>
                <TextArea rows={2} placeholder={t('maker.refinePlaceholder')} />
              </TextField>
              <div className="flex justify-end">
                <Button type="submit" variant="secondary" isDisabled={!refine.trim()}>
                  {t('maker.refineSubmit')}
                </Button>
              </div>
            </form>
          </Card.Content>
        </Card>
      ) : null}
    </div>
  )
}
