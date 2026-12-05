import { describe, expect, it } from 'vitest'
import {
  BAR_OVERFLOW_ITEMS,
  BAR_OVERFLOW_KEYS,
  BAR_OVERFLOW_MENU_KEY,
  barOverflowLabelsComplete
} from './runtimeOverflow'
import { MESSAGES, type Lang } from '../i18nMessages'

/**
 * The phone overflow is a review contract, not a wish list: exactly the three
 * actions the narrow bar hides (history · export · structure view), fully
 * translated, dispatched by the runtime's bar-menu handler.
 */
describe('phone bar overflow contract', () => {
  it('carries exactly history, export and structure view — in bar order', () => {
    expect(BAR_OVERFLOW_ITEMS.map((i) => i.key)).toEqual(['history', 'export', 'inspect'])
    expect(new Set(BAR_OVERFLOW_KEYS).size).toBe(BAR_OVERFLOW_KEYS.length)
  })

  it('names every row in every UI language, and the button too', () => {
    expect(barOverflowLabelsComplete()).toBe(true)
    for (const lang of Object.keys(MESSAGES) as Lang[]) {
      for (const item of BAR_OVERFLOW_ITEMS) {
        expect(MESSAGES[lang][item.labelKey], `${lang}/${item.labelKey}`).toBeTruthy()
      }
      expect(MESSAGES[lang][BAR_OVERFLOW_MENU_KEY], `${lang}/${BAR_OVERFLOW_MENU_KEY}`).toBeTruthy()
    }
  })
})
