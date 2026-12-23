import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'
import { stableNodeKey } from '../nodeKey'
import { pruneEdgesForPage, upsertAnswerEdge } from '../pageGraph'
import { changedNodeIds, streamView } from '../ui/streaming'
import type { CardNode, UiSpec } from '../spec'
import { answerEdge, planPress, writerKey, type PressInput } from './navigation'
import { actionCacheKey } from './turn'

/**
 * One synthetic edit turn against a live session, end to end through the pure
 * runtime pieces: a press warms its answer, its learned link, its writer
 * mark and its pre-generation key; the edit then rewrites EVERY node id while
 * the page's content stays; the same press (under a new id) must find every
 * one of those decisions again. The variant that also changes one button's
 * text must invalidate exactly that button and nothing else. (Device-side
 * churn percentages still come from the `[domino-churn]` probe line the same
 * churn prints here — measured on-device in a separate session.)
 */

const screen = (): UiSpec => ({
  version: 1,
  page: 'leads',
  nav: [
    { id: 'leads', label: 'Leads' },
    { id: 'stats', label: 'Stats' }
  ],
  pages: [
    {
      id: 'leads',
      name: 'Leads',
      layout: [
        {
          name: 'PageHeader',
          id: 'hdr',
          grid: { x: 0, y: 0, w: 12, h: 1 },
          props: { title: 'Leads' },
          children: [
            {
              name: 'Button',
              id: 'nl',
              props: { text: 'Add lead', to: 'lead-new' }
            }
          ]
        },
        { name: 'Table', id: 'tb', grid: { x: 0, y: 1, w: 12, h: 4 }, props: { rows: 8 } },
        { name: 'Button', id: 'st', grid: { x: 0, y: 5, w: 3, h: 1 }, props: { text: 'See stats' } }
      ]
    },
    { id: 'lead-new', name: 'New lead', layout: [] },
    { id: 'stats', name: 'Stats', layout: [] }
  ]
})

// The edit turn's re-render: every id re-drawn, content byte-identical.
const churn = (spec: UiSpec): UiSpec => {
  const walk = (nodes: CardNode[]): CardNode[] =>
    nodes.map((n) => ({
      ...n,
      ...(n.id !== undefined ? { id: `${n.id}-r2` } : {}),
      ...(n.children ? { children: walk(n.children) } : {})
    }))
  return { ...spec, pages: spec.pages.map((p) => ({ ...p, layout: walk(p.layout) })) }
}

const pressInput = (spec: UiSpec, nodeId: string, over: Partial<PressInput> = {}): PressInput => ({
  e: { event: 'click', nodeId },
  pageId: 'leads',
  spec,
  known: spec,
  nav: spec.nav ?? [],
  plan: [],
  edges: [],
  recordPages: new Map(),
  ...over
})

// The key dispatchToAgent computes for a press (nodeKey comes from its plan).
const pressKey = (input: PressInput, plan: ReturnType<typeof planPress>): string =>
  actionCacheKey({ ...input.e, nodeKey: plan.answer.nodeKey }, true)

describe('an edit-turn id churn against the live decisions', () => {
  let log: MockInstance

  beforeEach(() => {
    log = vi.spyOn(console, 'log').mockImplementation(() => {})
  })
  afterEach(() => {
    log.mockRestore()
  })

  it('keeps every press decision through a churn, and probes the episode', () => {
    const before = screen()
    const cache = new Map<string, UiSpec>()
    const writers = new Set<string>()

    // — A plain press warms its answer and its observed edge.
    const input1 = pressInput(before, 'st')
    const plan1 = planPress(input1)
    const key1 = pressKey(input1, plan1)
    const edge1 = answerEdge(plan1.answer, 'stats', false)
    expect(edge1).not.toBeNull()
    let edges = upsertAnswerEdge([], edge1!)
    cache.set(key1, { ...before, page: 'stats' })

    // — An opener press lands as a LEARNED link (a pure switch: no mark yet).
    const input2 = pressInput(before, 'nl', { edges })
    const plan2 = planPress(input2)
    expect(plan2.answer.learn).toBe('lead-new')
    const learned = answerEdge(plan2.answer, 'lead-new', false, true)
    expect(learned).toMatchObject({ reused: true })
    edges = upsertAnswerEdge(edges, learned!)

    // — A background pre-build remembers this button under its click key.
    const pregenKey = actionCacheKey(
      { nodeId: 'nl', event: 'click', nodeKey: stableNodeKey(before.pages[0], 'nl') },
      true
    )
    const pregenMarks = new Set([`pregen-click::${pregenKey}`])

    // — The edit lands: ids all re-drawn, content identical. Invalidate the
    //   edited page (the runtime's invalidateEdited tail) against the churn.
    const after = churn(before)
    edges = pruneEdgesForPage(edges, after.pages[0])
    expect(log).not.toHaveBeenCalled() // pruning never logs

    // ① The same press under its new id is still ONE key: warm reuse.
    const input3 = pressInput(after, 'st-r2', { edges })
    const plan3 = planPress(input3)
    expect(plan3.answer.nodeKey).toBe(plan1.answer.nodeKey)
    const key3 = pressKey(input3, plan3)
    expect(key3).toBe(key1)
    expect(cache.get(key3)).toBeDefined() // the cached answer replays: no model
    expect(plan3.switchTo).toBe('stats') // …and the observed edge auto-switches
    //   The learned opener still auto-switches with no turn: its edge
    //   survived the prune (content proved identical) under its new id.
    const input4 = pressInput(after, 'nl-r2', { edges, writers })
    const plan4 = planPress(input4)
    expect(plan4.switchTo).toBe('lead-new')
    //   If it later writes, the mark (kept under its fingerprint) still
    //   blocks learning across the churn — its answer reuses the built page.
    writers.add(writerKey(plan2.answer))
    const plan4b = planPress(input4)
    expect(plan4b.answer.writes).toBe(true)
    expect(plan4b.answer.learn).toBeUndefined()
    expect(plan4b.switchTo).toBeNull()
    expect(plan4b.reuse).toBe('lead-new')
    //   The pre-generation mark is found under the SAME key, so the churned
    //   button is not pre-built a second time.
    expect(
      pregenMarks.has(
        `pregen-click::${actionCacheKey(
          { nodeId: 'nl-r2', event: 'click', nodeKey: stableNodeKey(after.pages[0], 'nl-r2') },
          true
        )}`
      )
    ).toBe(true)

    // The highlight does not glow the churn itself.
    expect(changedNodeIds(before, after)).toEqual(new Set())

    // ③ The dev churn probe reports the episode once (device % evidence).
    streamView(before, after)
    expect(log).toHaveBeenCalledTimes(1)
    expect(log).toHaveBeenCalledWith(expect.stringContaining('[domino-churn] page=leads'))
  })

  it('a churn that also edits one button invalidates exactly that button', () => {
    const before = screen()
    const input1 = pressInput(before, 'st')
    const plan1 = planPress(input1)
    const key1 = pressKey(input1, plan1)
    const edges = upsertAnswerEdge([], answerEdge(plan1.answer, 'stats', false)!)

    // The edit re-draws every id AND relabels the stats button.
    const after = churn(before)
    after.pages[0] = {
      ...after.pages[0],
      layout: after.pages[0].layout.map((n) =>
        n.id === 'st-r2' ? { ...n, props: { text: 'Dashboard' } } : n
      )
    }
    const kept = pruneEdgesForPage(edges, after.pages[0])
    // Its widget (id and content) left the page: the edge is gone.
    expect(kept).toEqual([])

    // The press now keys differently → the warm copy cannot answer it.
    const input2 = pressInput(after, 'st-r2', { edges: kept })
    const plan2 = planPress(input2)
    expect(plan2.answer.nodeKey).not.toBe(plan1.answer.nodeKey)
    expect(pressKey(input2, plan2)).not.toBe(key1)
    expect(plan2.guidedTo).toBeNull() // no stale guidance either: it goes to the model

    // Only the relabeled cell glows; the untouched ones do not.
    expect(changedNodeIds(before, after)).toEqual(new Set(['st-r2']))
  })
})
