/**
 * Translation bridge for core UI components.
 *
 * The dictionaries and the active language live in the renderer (`i18n.tsx`);
 * core must not import renderer code. The renderer installs its `t()` here at
 * boot, and components call `translate()`. Until it is installed (unit tests,
 * a bare component render) the key itself is returned, which keeps rendering
 * total and makes a missing install obvious rather than crashing.
 */
export type Translator = (key: string, params?: Record<string, string | number>) => string

let translator: Translator = (key) => key

export function setTranslator(fn: Translator): void {
  translator = fn
}

export function translate(key: string, params?: Record<string, string | number>): string {
  return translator(key, params)
}
