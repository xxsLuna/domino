import { Component, type ReactNode } from 'react'
import { t } from './i18n'

/** The boundary must survive whatever crashed the tree, i18n included: a
 *  failed lookup falls back to plain English rather than throwing again. */
function safeT(key: string, fallback: string): string {
  try {
    const msg = t(key)
    return msg === key ? fallback : msg
  } catch {
    return fallback
  }
}

/**
 * Last line of defense against the white screen.
 *
 * A component that throws while rendering used to take the WHOLE app down —
 * React unmounts the tree and nothing is left to click (verified: one deeply
 * nested prop value → RangeError → dead page). Boundaries keep the blast
 * radius where it belongs: one page shows an apology, the rest of the app —
 * navigation, sidebar, edit — stays alive.
 *
 * The boundary is keyed by page version by its users: navigating or editing
 * remounts it, so a fixed screen comes back without a reload. Text goes
 * through a guarded translator (see safeT) so a crash in i18n itself cannot
 * take the last-resort screen down with it.
 */

interface Props {
  children: ReactNode
  /** Shown above the message — which part of the app caught the error. */
  label?: string
  /** Called on every caught error (console + the app's own diagnostics). */
  onCrash?: (error: Error) => void
}

interface State {
  error: Error | null
}

export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null }

  static getDerivedStateFromError(error: Error): State {
    return { error }
  }

  componentDidCatch(error: Error): void {
    console.error('[domino] caught a render error:', error)
    this.props.onCrash?.(error)
  }

  render(): ReactNode {
    const { error } = this.state
    if (!error) return this.props.children
    const detail = `${error.name}: ${String(error.message ?? '')}`.slice(0, 240)
    return (
      <div
        style={{
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          gap: 10,
          padding: '48px 20px',
          textAlign: 'center'
        }}
      >
        {this.props.label ? (
          <div style={{ fontWeight: 700, fontSize: 15 }}>{this.props.label}</div>
        ) : null}
        <div style={{ fontSize: 14, opacity: 0.9 }}>
          {safeT('crash.title', 'Something went wrong while drawing this screen')}
          <br />
          <span style={{ opacity: 0.7 }}>
            {safeT('crash.desc', 'This screen failed, but the rest of the app still works.')}
          </span>
        </div>
        <div
          style={{
            fontSize: 11,
            fontFamily: 'ui-monospace, monospace',
            opacity: 0.55,
            maxWidth: 420,
            wordBreak: 'break-word'
          }}
        >
          {detail}
        </div>
        <div style={{ display: 'flex', gap: 8, marginTop: 6 }}>
          <button
            type="button"
            onClick={() => this.setState({ error: null })}
            style={{ padding: '8px 14px', borderRadius: 8, cursor: 'pointer' }}
          >
            {safeT('rt.retry', 'Retry')}
          </button>
          <button
            type="button"
            onClick={() => window.location.reload()}
            style={{ padding: '8px 14px', borderRadius: 8, cursor: 'pointer' }}
          >
            {safeT('crash.reload', 'Reload app')}
          </button>
        </div>
      </div>
    )
  }
}
