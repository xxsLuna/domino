import { MESSAGES, type Lang } from '../i18nMessages'

/**
 * The phone overflow contract.
 *
 * The wide app bar shows every runtime action as a button; a phone-width bar
 * hides them all (`.hide-phone`). The overflow (⋯) menu that replaces them on
 * phones carries EXACTLY the actions the audit called unreachable — history,
 * export, structure view — one-for-one, nothing invented. The unit test pins
 * this set and its translated labels so a later change cannot silently grow
 * the menu or drop a language.
 */
export interface BarOverflowItem {
  /** onAction key; must match a branch of the bar menu's dispatcher. */
  key: 'history' | 'export' | 'inspect'
  /** Label key shown in the row (inspect flips app/inspect wording at render). */
  labelKey: 'rt.history' | 'rt.export' | 'rt.inspectOn'
  /** Icon from the runtime icon registry, same as the wide-bar button. */
  icon: 'history' | 'download' | 'layers'
}

/** Ordered exactly as the wide bar shows them (history, export, inspect). */
export const BAR_OVERFLOW_ITEMS: BarOverflowItem[] = [
  { key: 'history', labelKey: 'rt.history', icon: 'history' },
  { key: 'export', labelKey: 'rt.export', icon: 'download' },
  { key: 'inspect', labelKey: 'rt.inspectOn', icon: 'layers' }
]

/** The overflow button's own accessible-name key. */
export const BAR_OVERFLOW_MENU_KEY = 'rt.overflowMenu'

/** Every key the menu can emit — the dispatcher must handle each one. */
export const BAR_OVERFLOW_KEYS: string[] = BAR_OVERFLOW_ITEMS.map((i) => i.key)

/** True when every language dictionary carries a non-empty label for every
 *  row plus the menu button itself (guard for the render, mirrored by a test). */
export function barOverflowLabelsComplete(): boolean {
  const langs = Object.keys(MESSAGES) as Lang[]
  return (
    langs.length > 0 &&
    langs.every((lang) =>
      [...BAR_OVERFLOW_ITEMS.map((i) => i.labelKey), BAR_OVERFLOW_MENU_KEY].every(
        (key) => typeof MESSAGES[lang]?.[key] === 'string' && MESSAGES[lang][key].length > 0
      )
    )
  )
}
