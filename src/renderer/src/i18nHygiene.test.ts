import * as ts from 'typescript'
import { describe, expect, it } from 'vitest'
import { MESSAGES } from './i18nMessages'

/**
 * Guard against a new Korean literal sneaking back into the UI surfaces.
 *
 * The dictionaries in i18nMessages.ts are the only place Korean UI text
 * belongs. This walks the JSX/TSX sources that render user-visible chrome and
 * flags Hangul inside string literals, template text and JSX text. Comments,
 * regex literals (the redaction patterns are Korean-aware on purpose) and the
 * dictionaries themselves are not literals, so they stay out of the way.
 *
 * Demo content and .domino sample text are data, not chrome, and are not
 * scanned — their language is chosen by the file, not by the UI.
 */
const rendererFiles = import.meta.glob<string>('./**/*.tsx', {
  query: '?raw',
  import: 'default',
  eager: true
})
const coreUiFiles = import.meta.glob<string>('../core/ui/**/*.tsx', {
  query: '?raw',
  import: 'default',
  eager: true
})

const HANGUL = /[\uAC00-\uD7A3]/

function hangulLiterals(file: string, source: string): string[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const found: string[] = []
  const visit = (node: ts.Node): void => {
    let text: string | undefined
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) text = node.text
    else if (
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node) ||
      ts.isJsxText(node)
    )
      text = node.text
    if (text && HANGUL.test(text)) {
      const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf))
      found.push(`${file}:${line + 1} ${JSON.stringify(text.trim().slice(0, 100))}`)
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return found
}

describe('i18n hygiene', () => {
  it('every dictionary carries every key, non-empty', () => {
    const keys = Object.keys(MESSAGES.ko).sort()
    for (const [lang, dict] of Object.entries(MESSAGES)) {
      expect(Object.keys(dict).sort(), lang).toEqual(keys)
      for (const key of keys) expect(dict[key].trim(), `${lang}:${key}`).not.toBe('')
    }
  })

  it('has no hardcoded Korean in the main UI surfaces', () => {
    const files = { ...rendererFiles, ...coreUiFiles }
    delete files['./i18n.tsx'] // native language names are intentionally literal
    expect(Object.keys(files).length).toBeGreaterThan(5)
    const found = Object.entries(files).flatMap(([file, source]) => hangulLiterals(file, source))
    expect(found, found.join('\n')).toEqual([])
  })
})
