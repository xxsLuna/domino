import { readFileSync } from 'node:fs'
import * as ts from 'typescript'
import { describe, expect, it } from 'vitest'
import { MESSAGES } from './i18nMessages'

/**
 * Guard against a new Korean literal sneaking back into the UI surfaces.
 *
 * The dictionaries in i18nMessages.ts are the only place Korean UI text
 * belongs. This walks the sources that can put text on screen and flags
 * Hangul inside string literals, template text and JSX text. Comments and
 * regex literals (the redaction patterns are Korean-aware on purpose) are
 * trivia to the AST walker, so they stay out of the way.
 *
 * The scan set is every file whose string literals can reach the user: all
 * of src/renderer/src (screens, chrome, error paths) and src/core/ui (the
 * components that draw app content), `.ts` modules as well as `.tsx`
 * components — a translated string handed to a component usually starts
 * life in a plain module. Test files are excluded: their assertions quote
 * expected translations but never render. Everything under src/core outside
 * ui/ is the engine — .domino parsing, LLM prompts, storage — where strings
 * are model-facing or data the user's own domino file dictates, not chrome.
 * Demo content and .domino sample text are data too: their language is
 * chosen by the file, not by the UI.
 */
const SCANNED: Record<string, string> = {}
for (const [file, source] of Object.entries(
  import.meta.glob<string>(
    ['./**/*.ts', './**/*.tsx', '../../core/ui/**/*.ts', '../../core/ui/**/*.tsx'],
    {
      query: '?raw',
      import: 'default',
      eager: true
    }
  )
)) {
  if (!/\.test\.tsx?$/.test(file)) SCANNED[file] = source
}

/**
 * Scanned files that may carry Hangul anyway, with the reason. Entries are
 * asserted to exist, so the allowlist cannot rot after a refactor, and none
 * of these may hold a sentence a user reads.
 */
const ALLOWLIST: Record<string, string> = {
  // The catalog itself: Korean UI text is supposed to live here.
  './i18nMessages.ts': 'the five-language catalog itself',
  // '한국어' / '日本語' must render in their own language in every UI language.
  './i18n.tsx': 'language names shown natively',
  // 'ExampleCRM (예시)' is the name of the embedded sample document.
  './demoDomino.ts': '.domino sample content — a document name, not chrome'
}

const HANGUL = /[\uAC00-\uD7A3]/

function hangulLiterals(file: string, source: string): string[] {
  // Report repo-relative paths so the failure message points straight at
  // the file, no matter where the glob key started.
  const display = file.replace(/^\.\//, 'src/renderer/src/').replace(/^\.\.\/\.\.\//, 'src/')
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
      const { line, character } = sf.getLineAndCharacterOfPosition(node.getStart(sf))
      found.push(
        `${display}:${line + 1}:${character + 1}: ${JSON.stringify(text.trim().slice(0, 100))}`
      )
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return found
}

/**
 * The same bug class in English: a static `aria-label` or `title` string is
 * chrome text no language switch can ever translate. Only fully-static
 * attribute values are flagged — expressions (t('…'), item.label) and empty
 * strings (aria-label="" hides from AT) pass — so the rule needs no allowlist.
 */
function literalA11yNames(file: string, source: string): string[] {
  const display = file.replace(/^\.\//, 'src/renderer/src/').replace(/^\.\.\/\.\.\//, 'src/')
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const staticText = (node: ts.Node | undefined): string | undefined => {
    if (!node) return undefined
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text
    if (ts.isJsxExpression(node)) return staticText(node.expression)
    return undefined
  }
  const found: string[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isJsxAttribute(node) && /^(aria-label|title)$/.test(node.name.getText(sf))) {
      const text = staticText(node.initializer)
      if (text !== undefined && text.trim() !== '') {
        const { line, character } = sf.getLineAndCharacterOfPosition(node.getStart(sf))
        found.push(`${display}:${line + 1}:${character + 1}: ${JSON.stringify(text)}`)
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return found
}

/**
 * The general form of both bugs fixed here: a t('key')/translate('key')
 * literal whose key no dictionary carries renders as the raw key itself.
 * Every static key literal in the scanned sources must exist in the catalog;
 * dynamic keys (expressions, template holes) are the caller's business.
 */
function staticTranslateKeys(file: string, source: string): string[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const keys: string[] = []
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      (node.expression.text === 't' || node.expression.text === 'translate') &&
      node.arguments.length > 0
    ) {
      const first = node.arguments[0]
      if (ts.isStringLiteral(first) || ts.isNoSubstitutionTemplateLiteral(first)) keys.push(first.text)
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return keys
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
    for (const [file, reason] of Object.entries(ALLOWLIST)) {
      // A stale entry is dead weight that invites the next one: fail it.
      expect(
        SCANNED[file],
        `stale allowlist entry ${file} (${reason}) — it matches no scanned file`
      ).not.toBeUndefined()
    }
    const scannable = Object.entries(SCANNED).filter(([file]) => !Object.hasOwn(ALLOWLIST, file))
    // A mistyped relative glob matches nothing and fails silently (this
    // file's core/ui pattern did exactly that once), so require both UI
    // surfaces to be represented among the files actually scanned.
    expect(
      scannable.some(([f]) => f.includes('/screens/')),
      'no renderer screen files were scanned'
    ).toBe(true)
    expect(
      scannable.some(([f]) => f.startsWith('../../core/ui/')),
      'no core/ui files were scanned'
    ).toBe(true)
    expect(scannable.length).toBeGreaterThan(5)

    const found = scannable.flatMap(([file, source]) => hangulLiterals(file, source))
    expect(
      found,
      'Korean UI text belongs in the i18n catalog: add a key to src/renderer/src/i18nMessages.ts under ' +
        'the prefix of its surface (common/welcome/app/up/maker/set/graph/rt/crash/load/ui.…), ' +
        `translate it in ko/en/zh/ja/ru, and render it with t('key').\n${found.join('\n')}`
    ).toEqual([])
  })

  it('names every dialog close control in the UI language', () => {
    // HeroUI's CloseButton hardcodes the English name "Close"; every close
    // control the app renders must override it with a catalog label, in all
    // five languages (the ticket: a Korean UI must not shout "Close").
    for (const lang of ['ko', 'en', 'zh', 'ja', 'ru'] as const) {
      expect(MESSAGES[lang]['common.close'].trim(), lang).not.toBe('')
      expect(MESSAGES[lang]['ui.searchClear'].trim(), lang).not.toBe('')
    }
    expect(MESSAGES.ko['common.close']).toBe('닫기')
    expect(MESSAGES.en['common.close']).toBe('Close')
    for (const file of ['./screens/Runtime.tsx', './screens/Settings.tsx', './screens/PageGraphDialog.tsx']) {
      const source = readFileSync(new URL(file, import.meta.url), 'utf8')
      const bare = (source.match(/<Modal\.CloseTrigger(\s*)\/>/g) ?? []).length
      const labeled = (
        source.match(/<Modal\.CloseTrigger aria-label=\{t\('common\.close'\)} \/>/g) ?? []
      ).length
      expect(bare, `${file} keeps an unlabelled Modal.CloseTrigger`).toBe(0)
      expect(labeled, `${file} labels its Modal.CloseTrigger`).toBeGreaterThan(0)
    }
  })

  it('has no hardcoded aria-label or title strings in scanned UI sources', () => {
    const scannable = Object.entries(SCANNED).filter(([file]) => !Object.hasOwn(ALLOWLIST, file))
    const found = scannable.flatMap(([file, source]) => literalA11yNames(file, source))
    expect(
      found,
      'Accessible names are UI text too — a literal here stays English in every language. ' +
        'Add a key to src/renderer/src/i18nMessages.ts (ko/en/zh/ja/ru) and render it with ' +
        `t('key') / translate('key').\n${found.join('\n')}`
    ).toEqual([])
  })

  it('every static translate()/t() key literal exists in the catalog', () => {
    const keys = Object.values(SCANNED).flatMap((source) => staticTranslateKeys('scan.tsx', source))
    // If the walk ever misses the call sites, a green test would mean nothing.
    expect(new Set(keys).size).toBeGreaterThan(100)
    const missing = [...new Set(keys)].filter((key) => !Object.hasOwn(MESSAGES.ko, key))
    expect(
      missing,
      'A key no dictionary carries renders as the raw key itself — add it to ' +
        `src/renderer/src/i18nMessages.ts in all five languages.\n${missing.join('\n')}`
    ).toEqual([])
  })
})
