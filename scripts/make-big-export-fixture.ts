/**
 * Regenerate e2e/fixtures/big-export.domino:
 *
 *   npx vite-node scripts/make-big-export-fixture.ts
 *
 * A definition carrying a built-app [screens] embed — the shape a real
 * "export with the app" file has — at the size the #115 share-link guard was
 * measured on (~88.7 KB). The share link for a file this big (~150 KB) is
 * exactly what the guard refuses, and the embed-stripped definition is what
 * the fallback offers instead, so the e2e spec needs the file in this shape.
 * The filler is a fixed-seed PRNG: rerunning rewrites the fixture byte for
 * byte.
 */
import { writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { dominoFingerprint } from '../src/core/domino/fingerprint'
import { parseDomino } from '../src/core/domino/parse'
import { withScreensSection } from '../src/core/domino/sections'
import { tryValidateUiSpec, type UiSpec } from '../src/core/spec'

const OUT = resolve(__dirname, '../e2e/fixtures/big-export.domino')
const TARGET_BYTES = 88_700

/** Deterministic PRNG (mulberry32) so the fixture never drifts between runs. */
function prng(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const WORDS =
  'lead pipeline owner quarter revenue segment forecast churn region contact account deal stage ' +
  'summary report metric cohort retention funnel target margin channel signup trial upgrade renew ' +
  'note thread assign follow schedule digest weekly monthly board review export import archive'
    .split(' ')
    .map((w) => w.trim())
    .filter(Boolean)

/** A filler sentence: ~12 words, the same sentence style on every page. */
function sentence(rand: () => number): string {
  const words: string[] = []
  for (let i = 0; i < 12; i++) words.push(WORDS[Math.floor(rand() * WORDS.length)])
  const s = words.join(' ')
  return s.charAt(0).toUpperCase() + s.slice(1) + '.'
}

const PAGE_COUNT = 40

/** The definition WITHOUT [screens] — the part the "definition only" fallback ships. */
function definitionText(): string {
  const pages = ['main = Main | the lead board | nav']
  for (let i = 1; i <= PAGE_COUNT; i++) pages.push(`report-${i} = Report ${i} | report ${i} | nav`)
  return [
    '; BigExport — a generated fixture: a real definition with a built-app',
    '; [screens] embed at the size that outgrows a share link (#115).',
    '; Regenerate with: npx vite-node scripts/make-big-export-fixture.ts',
    '[meta]',
    'name = BigExport',
    'description = Lead tracking with a large embedded app',
    'home = main',
    '[api]',
    'base_url = http://127.0.0.1:8790',
    'allow = /leads',
    '[ui]',
    'theme = light',
    '[pages]',
    ...pages,
    '[guide]',
    'The app lists leads on the board and opens a generated report per lead.'
  ].join('\n')
}

/** Pages + filler cards, grown card by card until the file reaches its size. */
function buildSpec(baseText: string): UiSpec {
  const rand = prng(115)
  const pages: unknown[] = [
    {
      id: 'main',
      name: 'Main',
      layout: [
        {
          name: 'Card',
          id: 'main-board',
          props: {
            title: 'Leads',
            body: sentence(rand) + ' ' + sentence(rand) + ' ' + sentence(rand)
          }
        }
      ]
    }
  ]
  for (let i = 1; i <= PAGE_COUNT; i++) {
    pages.push({
      id: `report-${i}`,
      name: `Report ${i}`,
      layout: [
        {
          name: 'Card',
          id: `report-${i}-summary`,
          props: {
            title: `Report ${i} summary`,
            body: sentence(rand) + ' ' + sentence(rand)
          }
        }
      ]
    })
  }
  const spec = { version: 1, page: 'main', pages }

  // Pad with whole filler pages (Report N) until the full file would reach
  // the target; each card is a few hundred bytes, so the line lands close.
  const wrap = (specObj: unknown): string =>
    withScreensSection(baseText, { spec: specObj, def: '' }, [
      'Exported with the built app — the pages below are embedded.',
      'Anyone opening this file can run the app as-is, with no LLM or API key.'
    ])
  let filler = 0
  const sizeOf = (): number => Buffer.byteLength(wrap(spec), 'utf8')
  let size = sizeOf()
  while (size < TARGET_BYTES) {
    filler++
    pages.push({
      id: `report-${PAGE_COUNT + filler}`,
      name: `Report ${PAGE_COUNT + filler}`,
      layout: [
        {
          name: 'Card',
          id: `report-${PAGE_COUNT + filler}-fill`,
          props: {
            title: `Report ${PAGE_COUNT + filler} appendix`,
            body: sentence(rand) + ' ' + sentence(rand) + ' ' + sentence(rand)
          }
        }
      ]
    })
    size = sizeOf()
  }
  return spec as unknown as UiSpec
}

function main(): void {
  const base = definitionText()
  const parsed = parseDomino(base)
  if (!parsed.ok || !parsed.domino) {
    throw new Error(`fixture definition does not parse: ${parsed.errors[0]?.message}`)
  }
  const spec = buildSpec(base)
  if (!tryValidateUiSpec(spec)) throw new Error('fixture spec failed validation')

  const text = withScreensSection(base, { spec, def: dominoFingerprint(parsed.domino) }, [
    'Exported with the built app — the pages below are embedded.',
    'Anyone opening this file can run the app as-is, with no LLM or API key.'
  ])
  const check = parseDomino(text)
  if (!check.ok || !check.domino?.screens) {
    throw new Error(`fixture embed did not parse: ${check.errors[0]?.message}`)
  }
  const link = `domino://BigExport?c=${encodeURIComponent(text)}`
  writeFileSync(OUT, text, 'utf8')
  console.log(`wrote ${OUT} bytes=${Buffer.byteLength(text, 'utf8')} full_link=${link.length}`)
}

main()
