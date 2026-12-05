/**
 * Local demo backend + mock LLM for the embedded ExampleCRM demo.
 *
 *   GET  /stats              → hit counters (used by the E2E check)
 *   POST /login              → { access_token } (email+password required)
 *   GET  /leads              → lead list
 *   POST /v1/chat/completions→ OpenAI-style SSE that emits render_ui /
 *                              call_api tool calls based on the conversation
 *   POST /mock-fail          → the next N chat calls answer with an HTTP status
 *   POST /mock-hang          → the next N chat calls stall after the first SSE
 *                              chunk (scope=pregen: background builds only).
 *                              A client that hangs up on one bumps `closed`.
 *   POST /mock-sparse        → the next N render_ui calls stream their
 *                              arguments as a few large bursts (a model-shaped
 *                              multi-KB spec) — the sparse-stream preview scenario
 *   POST /mock-reset         → clear all injections
 *   GET  /app.domino         → the ExampleCRM definition wired to this server
 *   GET  /perf.domino        → PerfGrid: the 200-row field-performance fixture
 *   GET  /perf-rows          → 200 table rows (the fixture's [data] source)
 *
 * Run: node samples/mock-server.mjs   (port 8787, or PORT=…)
 */
import { createServer } from 'node:http'

const PORT = Number(process.env.PORT ?? 8787)
const CHUNK_MS = Number(process.env.CHUNK_MS ?? 12)
const stats = { llm: 0, login: 0, leads: 0, edits: 0, fails: 0, hangs: 0, closed: 0 }

/** Serves of /changed.domino — the first fetch has no external, later ones do. */
let changedServes = 0

/* ----------------------- fault injection (QA harness) ----------------------
 * POST /mock-fail { status, calls, scope }  the next `calls` chat requests answer
 *   with that HTTP status (default 400 — non-retryable, so one press = one
 *   model call and call-counting stays exact; 503 exercises the engine's own
 *   transient retry; scope 'pregen'/'live' hit only background builds / only
 *   user-facing turns). POST /mock-hang { calls, scope } streams SSE headers +
 *   one delta then goes silent (the client's own idle/hard timeout decides
 *   when it lets go); scope 'pregen' hangs only background-build prompts.
 * POST /mock-reset clears both. GET /stats reports fails/hangs too.
 */
let failMode = null // { status, remaining }
let hangMode = null // { remaining, scope }
let sparseMode = null // { remaining, chunks, gapMs, rows, pad }

/** Background-build prompts: a page build or a read-only predicted click. */
/**
 * Pregen prompts carry their own markers ("Use exactly the page id", the
 * read-only line). The live history must never echo them — the engine appends
 * a marker-less "current state" message to every turn, so matching must scan
 * the messages, not just the last one. (Live press instructions say
 * "use exactly that page id" in lowercase, which cannot collide.)
 */
const isPregenPrompt = (text) =>
  /Use exactly the page id|read-only calls only/.test(text)
const isPregenCall = (messages) =>
  (messages ?? []).some((m) => m.role === 'user' && isPregenPrompt(String(m.content ?? '')))

const LEADS = [
  { id: 'lead-1', name: 'Ana Ruiz', title: 'Head of Ops', company: 'Northwind', stage: 'Qualified', owner: 'Luna Kim', value: '$12,400', email: 'ana@northwind.test', score: 82 },
  { id: 'lead-2', name: 'Ken Sato', title: 'CTO', company: 'Acme Co', stage: 'Proposal', owner: 'Jae Park', value: '$8,900', email: 'ken@acme.test', score: 74 },
  { id: 'lead-3', name: 'Lena Berg', title: 'Founder', company: 'Polaris', stage: 'New', owner: 'Luna Kim', value: '$3,200', email: 'lena@polaris.test', score: 41 },
  { id: 'lead-4', name: 'Mo Chen', title: 'VP Sales', company: 'Fabrikam', stage: 'Qualified', owner: 'Sam Lee', value: '$15,750', email: 'mo@fabrikam.test', score: 88 },
  { id: 'lead-5', name: 'Priya Nair', title: 'Procurement Lead', company: 'Litware', stage: 'Won', owner: 'Jae Park', value: '$22,000', email: 'priya@litware.test', score: 95 },
  { id: 'lead-6', name: 'Tom Weber', title: 'IT Manager', company: 'Contoso', stage: 'Proposal', owner: 'Sam Lee', value: '$6,300', email: 'tom@contoso.test', score: 63 },
  { id: 'lead-7', name: 'Sofia Rossi', title: 'COO', company: 'Tailspin', stage: 'New', owner: 'Luna Kim', value: '$4,800', email: 'sofia@tailspin.test', score: 37 },
  { id: 'lead-8', name: 'Diego Alvarez', title: 'Director', company: 'Woodgrove', stage: 'Lost', owner: 'Jae Park', value: '$9,100', email: 'diego@woodgrove.test', score: 22 }
]

// RowApp ([pages] rowAction -> memo): memos carry ids so the List renders
// real tappable rows, and GET /memos/:id answers the {selected} detail source.
const MEMOS = [
  { id: '901', title: 'Weekly sync notes', body: 'Shipped the row-open fast path.' },
  { id: '902', title: 'Retro: shipping week', body: 'Detail pages read the selection.' },
  { id: '903', title: 'Backlog grooming', body: 'Pick next quarter bets.' }
]

// PerfGrid (GET /perf.domino): the field-performance fixture — one state-bound
// Input and one Form over a 200-row table. The whole app rides the [screens]
// embed, so opening it costs zero LLM calls; the table reads a [data] source,
// so a poll can refresh it under a focused field. `sync` carries the fetch
// count: a changed cell proves a refresh landed. `?poll=Ns` sets the cadence.
const PERF_ROWS = Array.from({ length: 200 }, (_, i) => [
  `Row ${i + 1}`,
  i % 3 === 0 ? 'Priority' : 'Regular',
  `item-${String(i + 1).padStart(3, '0')}`,
  // Baked cells stay static in the grid page's baked table; the [data]
  // answer rewrites row 1 below, so only a live table can ever show sync>0.
  'baked',
  `$${(i * 17) % 997}`
])

/** Fetch counter: each /perf-rows answer stamps `sync <n>` into row 1. */
let perfFetches = 0
const perfRowsBody = () => ({
  records: PERF_ROWS.map((r, i) => (i === 0 ? [r[0], r[1], r[2], `sync ${perfFetches}`, r[4]] : r))
})

/* The embed must carry the fingerprint of the definition it ships in
 * (src/core/domino/fingerprint.ts) — mirror it so the embed is adopted
 * instead of judged stale. Same structure, same stableStringify, same cyrb53. */
const stableStr = (value) => {
  if (Array.isArray(value)) return `[${value.map(stableStr).join(',')}]`
  if (value && typeof value === 'object')
    return `{${Object.keys(value)
      .filter((k) => value[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableStr(value[k])}`)
      .join(',')}}`
  return JSON.stringify(value ?? null)
}
function cyrb53(text) {
  let h1 = 0xdeadbeef
  let h2 = 0x41c6ce57
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i)
    h1 = Math.imul(h1 ^ ch, 2654435761)
    h2 = Math.imul(h2 ^ ch, 1597334677)
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909)
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909)
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36)
}

/** The [screens] `def` line: the fingerprint of the definition served below. */
function perfDef(baseUrl, allow, dataRows) {
  const structure = {
    home: 'grid',
    auth: {
      required: false,
      loginEndpoint: null,
      tokenKey: 'access_token',
      skipIfLoggedIn: true
    },
    api: { baseUrl, allow: [...allow].sort() },
    data: dataRows,
    actions: [],
    pages: [],
    guide: ''
  }
  return `d1-${cyrb53(stableStr(structure))}`
}

const perfSpec = (page = 'grid', alertMessage) => ({
  version: 1,
  page,
  state: { note: '' },
  nav: [
    { id: 'grid', label: 'Grid' },
    { id: 'form', label: 'Form' }
  ],
  pages: [
    {
      id: 'grid',
      name: 'Grid',
      layout: [
        {
          name: 'PageHeader',
          id: 'grid-header',
          grid: { x: 0, y: 0, w: 12, h: 1 },
          props: { title: 'PerfGrid', description: 'One field over a 200-row table' },
          children: []
        },
        {
          name: 'Input',
          id: 'f-note',
          grid: { x: 0, y: 1, w: 6, h: 1 },
          props: { label: 'Note', name: 'note', value: { $state: 'note' }, placeholder: 'Type here…' },
          children: []
        },
        {
          // Live echo of the state key: every node bound to the key follows
          // the field as the runtime applies the write (no model turn).
          name: 'Paragraph',
          id: 'note-echo',
          grid: { x: 6, y: 1, w: 6, h: 1 },
          props: { text: { $state: 'note' } },
          children: []
        },
        {
          // QA-shaped table: the rows are baked into the spec's props (that
          // is how a model-rendered page ships its data), so every keystroke
          // re-visits all 200 rows while the screen re-resolves its bindings.
          name: 'Table',
          id: 'grid-table',
          grid: { x: 0, y: 2, w: 12, h: 8 },
          props: {
            title: 'All rows',
            columns: ['Name', 'Kind', 'Ref', 'Sync', 'Value'],
            rows: PERF_ROWS
          },
          children: []
        }
      ]
    },
    {
      id: 'form',
      name: 'Form',
      layout: [
        {
          name: 'PageHeader',
          id: 'form-header',
          grid: { x: 0, y: 0, w: 12, h: 1 },
          props: { title: 'PerfForm' },
          children: []
        },
        {
          name: 'Form',
          id: 'perf-form',
          grid: { x: 2, y: 1, w: 8, h: 4 },
          props: { title: 'Create' },
          children: [
            { name: 'Input', id: 'pf-name', props: { label: 'Name', name: 'name', placeholder: 'What is it?' }, children: [] },
            { name: 'Textarea', id: 'pf-memo', props: { label: 'Memo', name: 'memo', rows: 3 }, children: [] },
            { name: 'Button', id: 'pf-save', props: { text: 'Save', type: 'submit', variant: 'primary' }, children: [] }
          ]
        },
        {
          // The polled [data] source on screen: its `sync <n>` cell proves a
          // refresh landed while a field is focused.
          name: 'Table',
          id: 'form-table',
          grid: { x: 0, y: 5, w: 12, h: 4 },
          props: {
            title: 'Live rows',
            columns: ['Name', 'Kind', 'Ref', 'Sync', 'Value'],
            rows: { $data: 'perf.records' }
          },
          children: []
        },
        ...(alertMessage
          ? [
              {
                name: 'Alert',
                id: 'perf-echo',
                grid: { x: 0, y: 9, w: 12, h: 1 },
                props: { title: 'Submitted', message: alertMessage, variant: 'success' },
                children: []
              }
            ]
          : [])
      ]
    }
  ]
})

const cors = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET,POST,OPTIONS',
  'access-control-allow-headers': 'content-type,authorization'
}

function json(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json', ...cors })
  res.end(JSON.stringify(body))
}

/* ------------------------------ spec library ------------------------------ */

// Primary navigation shared by every signed-in screen (6 items → phones show
// 4 tabs + "More", exercising the overflow path).
const NAV = [
  { id: 'main', label: 'Dashboard', icon: 'dashboard' },
  { id: 'leads', label: 'Leads', icon: 'users', badge: 3 },
  { id: 'deals', label: 'Deals', icon: 'briefcase' },
  { id: 'inbox', label: 'Inbox', icon: 'inbox', badge: 12 },
  { id: 'reports', label: 'Reports', icon: 'chart' },
  { id: 'settings', label: 'Settings', icon: 'settings' }
]

const STAGE_VARIANT = { New: 'info', Qualified: 'success', Proposal: 'warning', Won: 'accent', Lost: 'danger' }
const stageChip = (stage) => ({ text: stage, variant: STAGE_VARIANT[stage] ?? 'neutral' })
const page = (id, name, layout) => ({ version: 1, page: id, nav: NAV, pages: [{ id, name, layout }] })

const loginForm = (y) => ({
  name: 'Form',
  id: 'login-form',
  props: { title: 'Sign in to ExampleCRM', description: 'Use any email and password — this is the local demo.' },
  grid: { x: 4, y, w: 4, h: 6 },
  children: [
    { name: 'Input', id: 'login-email', props: { label: 'Email', name: 'email', type: 'email', placeholder: 'you@example.com', icon: 'mail', required: true } },
    { name: 'Input', id: 'login-password', props: { label: 'Password', name: 'password', type: 'password', placeholder: '••••••••', icon: 'lock', required: true } },
    { name: 'Checkbox', id: 'login-remember', props: { label: 'Remember me', name: 'remember', defaultChecked: true } },
    { name: 'Button', id: 'login-submit', props: { text: 'Sign in', variant: 'primary', fullWidth: true } }
  ]
})

const loginSpec = {
  version: 1,
  page: 'login',
  pages: [{ id: 'login', name: 'Sign in', layout: [loginForm(0)] }]
}

const loginFailedSpec = {
  version: 1,
  page: 'login',
  pages: [
    {
      id: 'login',
      name: 'Sign in',
      layout: [
        { name: 'Alert', id: 'login-error', props: { title: 'Sign-in failed', message: '이메일 또는 비밀번호가 올바르지 않습니다.', variant: 'danger' }, grid: { x: 4, y: 0, w: 4, h: 1 } },
        loginForm(1)
      ]
    }
  ]
}

const leadRows = (leads) => leads.map((l) => [l.name, l.company, stageChip(l.stage), l.owner, l.value])

const dashboardSpec = () => {
  const spec = page('main', 'Dashboard', [
    {
      name: 'PageHeader',
      id: 'main-header',
      props: { title: 'Dashboard', description: 'Pipeline overview · live mock API' },
      grid: { x: 0, y: 0, w: 12, h: 1 },
      children: [
        { name: 'Button', id: 'main-export', props: { text: 'Export', variant: 'secondary', icon: 'download' } },
        { name: 'Button', id: 'new-lead', props: { text: 'New lead', variant: 'primary', icon: 'plus' } }
      ]
    },
    { name: 'StatCard', id: 'stat-new', props: { label: 'New leads', value: '128', delta: '+12%', deltaGood: true, icon: 'users', description: 'vs. last week' }, grid: { x: 0, y: 1, w: 3, h: 2 } },
    { name: 'StatCard', id: 'stat-open', props: { label: 'Open deals', value: '42', delta: '+4%', deltaGood: true, icon: 'briefcase', description: 'vs. last week' }, grid: { x: 3, y: 1, w: 3, h: 2 } },
    { name: 'StatCard', id: 'stat-won', props: { label: 'Won this month', value: '9', delta: '-2%', deltaGood: false, icon: 'star', description: 'vs. last month' }, grid: { x: 6, y: 1, w: 3, h: 2 } },
    { name: 'StatCard', id: 'stat-revenue', props: { label: 'Revenue', value: '$84.2k', delta: '+8%', deltaGood: true, icon: 'wallet', description: 'quarter to date' }, grid: { x: 9, y: 1, w: 3, h: 2 } },
    {
      name: 'Table',
      id: 'main-table',
      props: { title: 'Recent leads', columns: ['Name', 'Company', 'Stage', 'Owner', 'Value'], rows: leadRows(LEADS.slice(0, 5)), rowAction: true },
      grid: { x: 0, y: 3, w: 8, h: 6 }
    },
    {
      name: 'Card',
      id: 'main-followups',
      props: { title: 'Follow-ups', description: '3 due today', icon: 'bell' },
      grid: { x: 8, y: 3, w: 4, h: 3 },
      children: [
        {
          name: 'List',
          id: 'followup-list',
          props: {
            items: [
              { id: 'f1', title: 'Call Ana Ruiz', description: 'Northwind · renewal terms', icon: 'phone', badge: 'Today', badgeVariant: 'warning' },
              { id: 'f2', title: 'Send proposal to Ken', description: 'Acme Co · $8,900', icon: 'send', badge: 'Today', badgeVariant: 'warning' },
              { id: 'f3', title: 'Intro meeting', description: 'Polaris · Lena Berg', icon: 'calendar', badge: 'Fri' }
            ]
          }
        }
      ]
    },
    {
      name: 'Card',
      id: 'main-pipeline',
      props: { title: 'Pipeline health', icon: 'chart' },
      grid: { x: 8, y: 6, w: 4, h: 3 },
      children: [
        { name: 'Progress', id: 'p-qualified', props: { label: 'Qualified → Proposal', value: 68, showValue: true } },
        { name: 'Progress', id: 'p-proposal', props: { label: 'Proposal → Won', value: 31, showValue: true } },
        { name: 'Progress', id: 'p-quota', props: { label: 'Quarterly quota', value: 84, showValue: true } }
      ]
    },
    // Second entry point for the SAME action as the header's "New lead"
    // button: identical id → one cache key, so the E2E can prove the second
    // press runs zero LLM calls.
    {
      name: 'Card',
      id: 'main-quick',
      props: { title: 'Quick actions', icon: 'plus' },
      grid: { x: 8, y: 9, w: 4, h: 2 },
      children: [
        { name: 'Button', id: 'new-lead', props: { text: 'New lead', variant: 'secondary', icon: 'plus' } }
      ]
    },
    // Client-side state widget: adjusting trash count must NOT hit the model.
    // The Select's change and the +/− buttons' clicks are applied locally by
    // the runtime (stateKey/delta), and every bound node re-renders at once.
    {
      name: 'Card',
      id: 'trash-card',
      props: { title: 'Trash count', icon: 'box' },
      grid: { x: 0, y: 9, w: 4, h: 2 },
      children: [
        { name: 'StatCard', id: 'stat-trash', props: { label: 'Items in trash', value: { $state: 'trashCount' }, icon: 'box' } },
        { name: 'Button', id: 'trash-minus', props: { text: '−', stateKey: 'trashCount', delta: -1 } },
        { name: 'Button', id: 'trash-plus', props: { text: '+', stateKey: 'trashCount', delta: 1 } },
        { name: 'Select', id: 'trash-select', props: { label: 'Trash count', name: 'trashCount', value: { $state: 'trashCount' }, options: ['1', '3', '5', '7', '9'] } }
      ]
    }
  ])
  // Declared so the runtime owns it: changes update locally (no LLM turn) and
  // the view snapshot persists it across reloads.
  spec.state = { trashCount: '3' }
  return spec
}

const leadsSpec = (opts = {}) => {
  const leads = opts.created ? [{ name: 'New Prospect', company: 'Contoso', stage: 'New', owner: 'You', value: '$2,100' }, ...LEADS] : LEADS
  const layout = [
    {
      name: 'PageHeader',
      id: 'leads-header',
      props: { title: 'Leads', description: `${leads.length} leads · sorted by last activity` },
      grid: { x: 0, y: 0, w: 12, h: 1 },
      children: [
        { name: 'Button', id: 'quick-contact', props: { text: 'Quick contact', variant: 'secondary' } },
        { name: 'Button', id: 'new-lead', props: { text: 'New lead', variant: 'primary', icon: 'plus' } }
      ]
    },
    { name: 'SearchField', id: 'leads-search', props: { name: 'q', placeholder: 'Search by name or company…' }, grid: { x: 0, y: 1, w: 8, h: 1 } },
    { name: 'Select', id: 'leads-stage', props: { name: 'stage', placeholder: 'All stages', options: ['All stages', 'New', 'Qualified', 'Proposal', 'Won'] }, grid: { x: 8, y: 1, w: 4, h: 1 } },
    {
      name: 'Table',
      id: 'leads-table',
      props: { columns: ['Name', 'Company', 'Stage', 'Owner', 'Value'], rows: leadRows(leads), rowAction: true },
      grid: { x: 0, y: 2, w: 12, h: 8 }
    },
    { name: 'Pagination', id: 'leads-pages', props: { page: 1, total: 3 }, grid: { x: 0, y: 10, w: 12, h: 1 } }
  ]
  if (opts.created) {
    layout.splice(1, 0, { name: 'Alert', id: 'leads-created', props: { title: 'Lead created', message: 'New Prospect (Contoso) was added to your pipeline.', variant: 'success' }, grid: { x: 0, y: 1, w: 12, h: 1 } })
    for (const n of layout.slice(2)) n.grid = { ...n.grid, y: n.grid.y + 1 }
  }
  return page('leads', 'Leads', layout)
}

const leadDetailSpec = (name) => {
  const lead = LEADS.find((l) => l.name === name) ?? LEADS[0]
  return page('lead', lead.name, [
    { name: 'Breadcrumbs', id: 'lead-crumbs', props: { items: [{ id: 'leads', label: 'Leads' }, { id: 'lead', label: lead.name }] }, grid: { x: 0, y: 0, w: 12, h: 1 } },
    {
      name: 'PageHeader',
      id: 'lead-header',
      props: { title: lead.name, description: `${lead.title} · ${lead.company}`, badge: lead.stage, badgeVariant: STAGE_VARIANT[lead.stage] },
      grid: { x: 0, y: 1, w: 12, h: 1 },
      children: [
        { name: 'Button', id: 'lead-delete', props: { text: 'Delete', variant: 'danger', icon: 'trash', confirm: `Delete ${lead.name}? This cannot be undone.` } },
        { name: 'Button', id: 'lead-edit', props: { text: 'Edit', variant: 'secondary', icon: 'edit' } },
        { name: 'Button', id: 'lead-convert', props: { text: 'Convert to deal', variant: 'primary' } }
      ]
    },
    {
      name: 'Card',
      id: 'lead-main',
      grid: { x: 0, y: 2, w: 8, h: 6 },
      children: [
        {
          name: 'Tabs',
          id: 'lead-tabs',
          props: { tabs: ['Overview', 'Activity', 'Notes'] },
          children: [
            {
              name: 'KeyValue',
              id: 'lead-facts',
              props: {
                columns: 2,
                items: [
                  { label: 'Company', value: lead.company },
                  { label: 'Email', value: lead.email },
                  { label: 'Deal value', value: lead.value },
                  { label: 'Stage', value: lead.stage },
                  { label: 'Owner', value: lead.owner },
                  { label: 'Source', value: 'Website form' }
                ]
              }
            },
            {
              name: 'List',
              id: 'lead-activity',
              props: {
                items: [
                  { title: 'Email opened', description: 'Proposal v2 · 2 hours ago', icon: 'mail' },
                  { title: 'Call logged', description: '12 min · yesterday', icon: 'phone' },
                  { title: 'Stage changed to ' + lead.stage, description: '3 days ago', icon: 'flag' }
                ]
              }
            },
            {
              name: 'Form',
              id: 'lead-notes',
              children: [
                { name: 'Textarea', id: 'lead-note', props: { label: 'Add a note', name: 'note', placeholder: 'What happened?', rows: 3 } },
                { name: 'Button', id: 'lead-note-save', props: { text: 'Save note', variant: 'primary' } }
              ]
            }
          ]
        }
      ]
    },
    {
      name: 'Card',
      id: 'lead-owner',
      props: { title: 'Owner' },
      grid: { x: 8, y: 2, w: 4, h: 3 },
      children: [
        { name: 'Avatar', id: 'lead-owner-avatar', props: { name: lead.owner, description: 'Account executive' } },
        { name: 'Divider' },
        { name: 'Progress', id: 'lead-score', props: { label: 'Lead score', value: lead.score, showValue: true } }
      ]
    },
    {
      name: 'Card',
      id: 'lead-next',
      props: { title: 'Next step' },
      grid: { x: 8, y: 5, w: 4, h: 3 },
      children: [
        { name: 'Paragraph', props: { text: 'Send the revised proposal and book a pricing review.', muted: true } },
        { name: 'Button', id: 'lead-schedule', props: { text: 'Schedule meeting', variant: 'secondary', icon: 'calendar', fullWidth: true } }
      ]
    }
  ])
}

const newLeadSpec = () =>
  page('new-lead', 'New lead', [
    { name: 'Breadcrumbs', id: 'new-crumbs', props: { items: [{ id: 'leads', label: 'Leads' }, { id: 'new-lead', label: 'New lead' }] }, grid: { x: 2, y: 0, w: 8, h: 1 } },
    {
      name: 'Form',
      id: 'new-lead-form',
      props: { title: 'New lead', description: 'Add a prospect to your pipeline.', columns: 2 },
      grid: { x: 2, y: 1, w: 8, h: 8 },
      children: [
        { name: 'Input', id: 'nl-name', props: { label: 'Full name', name: 'name', placeholder: 'Jane Doe', required: true } },
        { name: 'Input', id: 'nl-company', props: { label: 'Company', name: 'company', placeholder: 'Contoso' } },
        { name: 'Input', id: 'nl-email', props: { label: 'Email', name: 'email', type: 'email', placeholder: 'jane@contoso.com' } },
        { name: 'Input', id: 'nl-value', props: { label: 'Deal value', name: 'value', type: 'number', placeholder: '2100' } },
        { name: 'Select', id: 'nl-stage', props: { label: 'Stage', name: 'stage', options: ['New', 'Qualified', 'Proposal'], value: 'New' } },
        { name: 'RadioGroup', id: 'nl-source', props: { label: 'Source', name: 'source', options: ['Website', 'Referral', 'Event'], value: 'Website', orientation: 'horizontal' } },
        { name: 'Textarea', id: 'nl-notes', props: { label: 'Notes', name: 'notes', placeholder: 'Context for the team…', rows: 3 } },
        { name: 'Switch', id: 'nl-notify', props: { label: 'Notify the owner', name: 'notify', defaultChecked: true } },
        { name: 'Button', id: 'nl-cancel', props: { text: 'Cancel', variant: 'secondary' } },
        { name: 'Button', id: 'nl-save', props: { text: 'Create lead', variant: 'primary' } }
      ]
    }
  ])

// Short create form WITHOUT a submit button: the runtime must both inject the
// missing submit (auto "저장") and present the page as a full-screen sheet
// (few fields), then let Cancel close it without an LLM round trip.
const quickContactSpec = () =>
  page('quick-contact', 'Quick contact', [
    { name: 'Breadcrumbs', id: 'qc-crumbs', props: { items: [{ id: 'leads', label: 'Leads' }, { id: 'quick-contact', label: 'Quick contact' }] }, grid: { x: 2, y: 0, w: 8, h: 1 } },
    {
      name: 'Form',
      id: 'qc-form',
      props: { title: 'Quick contact', description: 'Name, company and a note — that is all.' },
      grid: { x: 3, y: 1, w: 6, h: 6 },
      children: [
        { name: 'Input', id: 'qc-name', props: { label: 'Name', name: 'name', required: true } },
        { name: 'Input', id: 'qc-company', props: { label: 'Company', name: 'company' } },
        { name: 'Textarea', id: 'qc-note', props: { label: 'Note', name: 'note', rows: 3 } },
        { name: 'Button', id: 'qc-cancel', props: { text: 'Cancel', variant: 'secondary' } }
      ]
    }
  ])

const settingsSpec = () =>
  page('settings', 'Settings', [
    { name: 'PageHeader', id: 'settings-header', props: { title: 'Settings', description: 'Workspace preferences for ExampleCRM' }, grid: { x: 0, y: 0, w: 12, h: 1 } },
    {
      name: 'Form',
      id: 'settings-form',
      props: { title: 'Workspace', columns: 2 },
      grid: { x: 0, y: 1, w: 8, h: 7 },
      children: [
        { name: 'Input', id: 's-name', props: { label: 'Workspace name', name: 'workspace', value: 'ExampleCRM' } },
        { name: 'Input', id: 's-email', props: { label: 'Billing email', name: 'billing', type: 'email', value: 'billing@example.com', description: 'Invoices are sent here.' } },
        { name: 'Select', id: 's-tz', props: { label: 'Time zone', name: 'tz', options: ['Asia/Seoul', 'UTC', 'America/New_York'], value: 'Asia/Seoul' } },
        { name: 'Select', id: 's-currency', props: { label: 'Currency', name: 'currency', options: [{ label: 'US Dollar', value: 'USD' }, { label: 'Korean Won', value: 'KRW' }], value: 'USD' } },
        { name: 'Switch', id: 's-email-notify', props: { label: 'Email notifications', name: 'notify', defaultChecked: true, description: 'Daily summary of lead activity' } },
        { name: 'Switch', id: 's-digest', props: { label: 'Weekly digest', name: 'digest' } },
        { name: 'Checkbox', id: 's-beta', props: { label: 'Join beta features', name: 'beta' } },
        { name: 'Button', id: 's-save', props: { text: 'Save changes', variant: 'primary' } }
      ]
    },
    {
      name: 'Card',
      id: 'settings-plan',
      props: { title: 'Plan', icon: 'card' },
      grid: { x: 8, y: 1, w: 4, h: 3 },
      children: [
        { name: 'KeyValue', id: 'plan-kv', props: { items: { Plan: 'Pro', Seats: '8 of 10', Renews: 'Nov 1, 2026' } } },
        { name: 'Button', id: 'plan-manage', props: { text: 'Manage plan', variant: 'secondary', fullWidth: true } }
      ]
    },
    {
      name: 'Card',
      id: 'settings-danger',
      props: { title: 'Danger zone', icon: 'warning' },
      grid: { x: 8, y: 4, w: 4, h: 3 },
      children: [
        { name: 'Paragraph', props: { text: 'Signing out clears the stored token on this device.', muted: true } },
        { name: 'Button', id: 'logout', props: { text: 'Sign out', variant: 'danger', icon: 'logout', confirm: 'Sign out of ExampleCRM?' } }
      ]
    }
  ])

const comingSoonSpec = (id) => {
  const item = NAV.find((n) => n.id === id) ?? { id, label: id }
  return page(id, item.label, [
    { name: 'PageHeader', id: `${id}-header`, props: { title: item.label }, grid: { x: 0, y: 0, w: 12, h: 1 } },
    {
      name: 'EmptyState',
      id: `${id}-empty`,
      props: { icon: item.icon ?? 'box', title: `No ${item.label.toLowerCase()} yet`, description: 'This area of the demo has no data. Real apps would load it with call_api.' },
      grid: { x: 0, y: 1, w: 12, h: 4 },
      children: [{ name: 'Button', id: 'back-dashboard', props: { text: 'Back to dashboard', variant: 'secondary' } }]
    }
  ])
}

/* RowApp: [pages] declares `rowAction -> memo`, so a row tap opens the memo
 * page ITSELF once built (fast path — no model turn), and while it is still
 * unbuilt the runtime asks for that exact page id (declared-target turn).
 * Either way the detail binds its fields to the {selected} source, so each
 * record shows its own title and body — never a frozen first record. */
const ROW_NAV = [
  { id: 'memos', label: 'Memos', icon: 'file' },
  { id: 'memo', label: 'Memo', icon: 'document' }
]
const memoListSpec = () => ({
  ...page('memos', 'Memos', [
    { name: 'PageHeader', id: 'memos-header', props: { title: 'Memos', description: 'Bound list, instant rows' }, grid: { x: 0, y: 0, w: 12, h: 1 } },
    { name: 'List', id: 'memo-list', props: { items: { $data: 'memos.memos' } }, grid: { x: 0, y: 1, w: 12, h: 6 } }
  ]),
  nav: ROW_NAV
})
const memoSpec = () => ({
  ...page('memo', 'Memo', [
    { name: 'PageHeader', id: 'memo-header', props: { title: { $data: 'memo.title' } }, grid: { x: 0, y: 0, w: 12, h: 1 } },
    { name: 'Paragraph', id: 'memo-body', props: { text: { $data: 'memo.body' }, size: 'md' }, grid: { x: 0, y: 1, w: 12, h: 4 } }
  ]),
  nav: ROW_NAV
})

/* ------------------------------ mock LLM -------------------------------- */

// Decide from the two latest user turns — the runtime pushes the raw event
// (ACTION …) then the turn prompt ("see ACTION above"), and older history can
// contain tool results that would poison a whole-conversation scan.
function latestUserText(messages) {
  const users = messages.filter((m) => m.role === 'user')
  return users
    .slice(-2)
    .map((m) => String(m.content ?? ''))
    .join('\n')
}

/** Parse the runtime's `ACTION <event> from <name>/<id> data {...}` line. */
function latestAction(text) {
  const m = /ACTION (\w+) from ([\w-]+)\/([\w-]+)(?: data (\{.*\}))?/.exec(text)
  if (!m) return null
  let data = {}
  try {
    data = m[4] ? JSON.parse(m[4].replace(/ \(page "[^"]*"\)$/, '')) : {}
  } catch {
    /* keep empty */
  }
  return { event: m[1], name: m[2], id: m[3], data }
}

function pickSpec(messages) {
  const last = latestUserText(messages)
  if (last.includes('Login attempt FAILED') || last.includes('AUTH FAILED')) return loginFailedSpec
  if (last.includes('INITIAL SCREEN') && last.includes('Logged in: no')) return loginSpec
  if (last.includes('Authentication SUCCEEDED')) return dashboardSpec()
  // Initial/boot turns and background pre-generation name their page directly:
  // `INITIAL SCREEN… Show the "X" page…` (no ACTION line to route on).
  const asked = /INITIAL SCREEN[\s\S]*?Show the "([^"]+)" page/.exec(last)
  if (asked) {
    const target = asked[1]
    if (target === 'main') return dashboardSpec()
    if (target === 'leads') return leadsSpec()
    if (target === 'settings') return settingsSpec()
    if (target === 'memos') return memoListSpec()
    if (target === 'memo') return memoSpec()
    return comingSoonSpec(target)
  }
  // Live edit: re-render the named page (a real model would apply the change
  // too; the demo just proves the edit loop re-renders the same screen). Each
  // edit tags the header so the diff is never empty — the E2E watches that
  // cell glow — and bumps /stats so the check can count edit turns.
  // The runtime's own turn prompt follows the request on the next line, so
  // scan only the user's words — that prompt names themes as an example and
  // must not self-trigger the app-wide branch.
  const editPart = last.split('The user asked to change')[0]
  const edited = /EDIT REQUEST \(page "([^"]+)"\):([\s\S]*)/.exec(editPart)
  if (edited) {
    stats.edits++
    const target = edited[1]
    const request = edited[2]
    const tag = (spec) => {
      for (const p of spec.pages) {
        const head = p.layout.find((n) => n.name === 'PageHeader')
        if (head?.props?.description) head.props.description += ` · edit ${stats.edits}`
      }
      return spec
    }
    // A "prettier" draft that stops reading the page's own [data] source:
    // the runtime must refuse it and leave the records on screen (e2e/editguard).
    if (/REMOVE[- ]THE[- ]LIST|목록을? (?:지워|빼|삭제)/i.test(request)) {
      const bare = page(target, 'Memos', [
        {
          name: 'PageHeader',
          id: `${target}-header`,
          props: { title: 'Much prettier', description: 'a header and nothing else' },
          grid: { x: 0, y: 0, w: 12, h: 1 }
        }
      ])
      return { ...bare, nav: ROW_NAV }
    }
    // The subtler draft: the source is still "read" (a header binding), yet the
    // component that drew the rows is gone — the records left the screen anyway.
    if (/KEEP[- ]THE[- ]HEADER/i.test(request)) {
      const bare = page(target, 'Memos', [
        {
          name: 'PageHeader',
          id: `${target}-header`,
          props: {
            title: 'Much prettier',
            description: { $data: 'memos.memos' },
            badge: { $data: 'memos.memos' }
          },
          grid: { x: 0, y: 0, w: 12, h: 1 }
        }
      ])
      return { ...bare, nav: ROW_NAV }
    }
    const builders = { main: dashboardSpec, leads: leadsSpec, settings: settingsSpec }
    // An app-wide request ("red theme everywhere") comes back as EVERY page
    // changed — that multi-page result is what the runtime merges.
    const appWide = /전역|전체|모든|테마|빨강|theme|everywhere|all pages/i.test(request)
    if (appWide && builders[target]) {
      const specs = Object.values(builders).map((build) => build())
      return tag({ ...specs.find((s) => s.page === target), pages: specs.flatMap((s) => s.pages) })
    }
    if (target === 'main') return tag(dashboardSpec())
    if (target === 'leads') return tag(leadsSpec())
    if (target === 'settings') return tag(settingsSpec())
    return comingSoonSpec(target)
  }
  const action = latestAction(last)
  if (action) {
    const { event, id, data } = action
    if (event === 'navigate') {
      const target = data.page ?? id
      if (target === 'main') return dashboardSpec()
      if (target === 'leads') return leadsSpec()
      if (target === 'settings') return settingsSpec()
      return comingSoonSpec(target)
    }
    // RowApp's declared rowAction target: the detail's own fields come from
    // the {selected} source, so one generic memoSpec answers every row.
    if (event === 'select' && id === 'memo-list') return memoSpec()
    if (event === 'select') {
      const name = data.row?.Name ?? data.title
      if (name && LEADS.some((l) => l.name === name)) return leadDetailSpec(name)
      return leadDetailSpec(LEADS[0].name)
    }
    if (event === 'submit' && id === 'new-lead-form') return leadsSpec({ created: true })
    // PerfGrid's form: echo the collected payload back into the rendered
    // Alert, so the E2E can read the submit data off the screen.
    if (event === 'submit' && id === 'perf-form') {
      const pairs = Object.entries(data)
        .map(([k, v]) => `${k}=${v}`)
        .join(' ')
      return perfSpec('form', `payload: ${pairs}`)
    }
    if (event === 'click' && id === 'new-lead') return newLeadSpec()
    if (event === 'click' && id === 'quick-contact') return quickContactSpec()
    if (event === 'click' && (id === 'nl-cancel' || id === 'back-dashboard')) return id === 'nl-cancel' ? leadsSpec() : dashboardSpec()
    if (event === 'click' && id === 'logout') return loginSpec
    if (event === 'search' || event === 'change' || event === 'page') return leadsSpec()
  }
  return dashboardSpec()
}

function planToolCalls(messages) {
  const last = latestUserText(messages)
  // Fresh data after login: one /leads call, then render. The guard is
  // call_api-specific — render_ui results from earlier turns already put
  // tool messages in history and used to suppress this forever.
  // On the wire a tool result is {role, tool_call_id, content}; call_api
  // results serialize {status, data, …} first, so that prefix identifies them.
  const apiCalled = messages.some(
    (m) => m.role === 'tool' && typeof m.content === 'string' && m.content.startsWith('{"status"')
  )
  if (last.includes('Authentication SUCCEEDED') && !apiCalled) {
    return [{ name: 'call_api', args: { path: '/leads', method: 'GET' } }]
  }
  return [{ name: 'render_ui', args: { spec: pickSpec(messages) } }]
}

/* ---------------------------- mock domino maker --------------------------- */

/** The maker asks one round of questions, then writes a file from the answers. */
function planMakerCalls(messages) {
  const users = messages.filter((m) => m.role === 'user').map((m) => String(m.content ?? ''))
  const description = users[0] ?? ''
  const answers = users.find((u) => u.startsWith('Answers:'))
  if (!answers) {
    return [
      {
        name: 'ask_user',
        args: {
          intro: `요청을 이해했습니다: "${description.slice(0, 60)}${description.length > 60 ? '…' : ''}"`,
          questions: [
            { id: 'base_url', question: 'API 서버 주소가 무엇인가요?', why: '앱이 호출할 수 있는 주소를 정해야 합니다.', placeholder: 'https://api.example.com', options: ['아직 없음'] },
            { id: 'login', question: '사용자가 로그인해야 하나요?', options: ['예', '아니요'] }
          ]
        }
      }
    ]
  }
  const pick = (q) => (new RegExp(`${q}[^\\n]*\\n\\s*→ ([^\\n]*)`).exec(answers)?.[1] ?? '').trim()
  const base = pick('API 서버 주소') || 'https://api.example.com'
  const login = /^예|yes/i.test(pick('로그인'))
  const content = [
    '[meta]',
    'name = Requests',
    'description = 요청을 등록하고 승인하는 사내 앱',
    'home = main',
    '',
    ...(login
      ? ['[auth]', 'required = true', 'login_endpoint = /login', 'token_key = access_token', 'skip_if_logged_in = true', '']
      : []),
    '[api]',
    `base_url = ${/^https?:/.test(base) ? base : 'https://api.example.com'}`,
    `allow = ${login ? '/login, ' : ''}/requests, /requests/*`,
    '',
    '[ui]',
    'theme = auto',
    '',
    '[script]',
    login ? 'when not logged_in -> goto login' : 'when not logged_in -> goto main',
    ...(login ? ['when logged_in -> goto main'] : []),
    '',
    '[guide]',
    description,
    '',
    'GET /requests → [{id, title, requester, status}] 목록을 표로 보여 준다.',
    'POST /requests {title, reason} → 새 요청을 만든다. 성공하면 목록으로 돌아가 알림을 띄운다.'
  ].join('\n')
  return [
    {
      name: 'write_domino',
      args: {
        name: 'requests',
        content,
        summary: '요청 목록, 새 요청 작성, 승인 화면을 가진 사내 요청 관리 앱입니다.',
        assumptions: ['테마는 시스템 설정을 따릅니다', 'API 응답 필드는 설명을 바탕으로 추정했습니다']
      }
    }
  ]
}

/** Emit node keys in the order the system prompt asks for (grid before props). */
const NODE_KEYS = ['name', 'id', 'grid', 'props', 'children']
function nodeKeyOrder(_key, value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || typeof value.name !== 'string' || !('props' in value || 'grid' in value)) return value
  const ordered = {}
  for (const k of NODE_KEYS) if (k in value) ordered[k] = value[k]
  for (const k of Object.keys(value)) if (!(k in ordered)) ordered[k] = value[k]
  return ordered
}

/* ------------------------- sparse-chunk injection ---------------------------
 * The on-device defect: a real provider streamed render_ui's arguments as
 * ~11 large chunks over ~34 s, in the key order the MODEL chose (layout
 * before the page's id, `pages` before `page`, props before grid), and no
 * prefix until nearly the last byte looked like a valid spec — so the user
 * watched a status line for half a minute and then a one-swap page. The
 * 90-char prompt-ordered stream the suite streamed before could never show
 * that. POST /mock-sparse arms this: the next N live render_ui calls send a
 * model-shaped, table-inflated spec (tens of KB) in `chunks` bursts `gapMs`
 * apart, and the E2E asserts the page assembles WHILE it arrives.
 *
 * NOTE: this shape is an EMULATION of the observed stream, not evidence —
 * burst sizes and key order are knobs for the browser scenarios here. The
 * real bytes are captured: e2e/fixtures/stream-2026-12-05.sse, replayed
 * verbatim through the real reader and engine by
 * src/core/agent/captureReplay.test.ts. Read the mock as interaction;
 * read that fixture as proof.
 */
function modelNode(n) {
  if (!n || typeof n !== 'object') return n
  const o = {}
  if ('name' in n) o.name = n.name
  if ('id' in n) o.id = n.id
  if ('props' in n) o.props = n.props // props before grid: how models deviate
  if ('grid' in n) o.grid = n.grid
  if ('children' in n) o.children = (n.children ?? []).map(modelNode)
  for (const k of Object.keys(n)) if (!(k in o)) o[k] = n[k]
  return o
}

/** A call's arguments as a real model writes them, with a big table. */
function sparseArgs(call) {
  const spec = call?.spec
  if (!spec || !Array.isArray(spec.pages)) return JSON.stringify(call, nodeKeyOrder)
  for (const p of spec.pages) {
    for (const n of p.layout ?? []) {
      const rows = n?.props?.rows
      if (Array.isArray(rows) && rows.length > 0) {
        const base = rows[0]
        const width = Math.max(1, base.length)
        for (let r = rows.length; r < sparseMode.rows; r++) {
          rows.push(
            base.map((c, i) =>
              i === 0 ? `Lead ${r + 1}` : i === width - 1 ? `$${(r * 137) % 977}` : c
            )
          )
        }
      }
    }
  }
  const pages = spec.pages.map((p) => ({ layout: (p.layout ?? []).map(modelNode), id: p.id, name: p.name }))
  // pad KB: a model that front-loads `state`/`meta` writes tens of KB before
  // `pages` even opens. No prefix then holds a pages array, so neither strict
  // nor draft validation can recover a screen — only the received-byte count
  // moves. The padding is the honest worst case for the preview path.
  const pad = sparseMode.pad > 0 ? ' '.repeat(sparseMode.pad * 1024) : ''
  const out = pad
    ? { version: spec.version, nav: spec.nav, page: spec.page, state: { ...spec.state, pad }, pages }
    : { version: spec.version, nav: spec.nav, pages, page: spec.page }
  if (!pad && spec.state) out.state = spec.state // state last: another common reorder
  for (const k of Object.keys(spec)) if (!(k in out)) out[k] = spec[k]
  return JSON.stringify(out)
}

async function streamChat(res, body) {
  stats.llm++
  const dbg = (body.messages ?? []).map((m) => `${m.role}: ${String(m.content ?? '').slice(0, 160)}`)
  console.log(`\n[mock] llm call #${stats.llm}\n${dbg.join('\n')}`)
  if (failMode && failMode.remaining > 0) {
    const pregen = isPregenCall(body.messages)
    if (failMode.scope === 'pregen' && pregen) {
      failMode.remaining--
      stats.fails++
      return json(res, failMode.status, { error: { message: `mock injected failure #${stats.fails}` } })
    }
    if (failMode.scope === 'live' && !pregen) {
      failMode.remaining--
      stats.fails++
      return json(res, failMode.status, { error: { message: `mock injected failure #${stats.fails}` } })
    }
    if (failMode.scope === 'all') {
      failMode.remaining--
      stats.fails++
      return json(res, failMode.status, { error: { message: `mock injected failure #${stats.fails}` } })
    }
  }
  const pregen = isPregenCall(body.messages)
  if (hangMode && hangMode.remaining > 0 && (hangMode.scope === 'all' || (hangMode.scope === 'pregen' && pregen))) {
    hangMode.remaining--
    stats.hangs++
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      ...cors
    })
    res.write(`data: ${JSON.stringify({ id: 'mock', choices: [{ index: 0, delta: { role: 'assistant', content: '' } }] })}\n\n`)
    // Silent from here: the client's idle window decides. Nothing to clean up
    // when it goes — a 90s timer releases the socket if the client never does.
    const timer = setTimeout(() => res.end(), 90_000)
    timer.unref?.()
    res.on('close', () => {
      clearTimeout(timer)
      // The client hung up before the server was done (a cancel or a
      // superseded turn): the request ENDED then, and `closed` timestamps
      // that — the QA probe measures press-to-close from it.
      if (!res.writableEnded) stats.closed++
    })
    return
  }
  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    ...cors
  })
  res.on('close', () => {
    if (!res.writableEnded) stats.closed++
  })
  const isMaker = (body.tools ?? []).some((t) => (t.function?.name ?? t.name) === 'write_domino')
  const calls = isMaker ? planMakerCalls(body.messages ?? []) : planToolCalls(body.messages ?? [])
  // Sparse injection applies to live render_ui turns only (background builds
  // keep their normal shape so pregen specs stay fast and deterministic).
  let sparseLeft = sparseMode && !isPregenCall(body.messages) ? sparseMode.remaining : 0
  const send = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`)
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

  send({ id: 'mock', choices: [{ index: 0, delta: { role: 'assistant', content: '' } }] })
  await sleep(80)

  // Stream like a real model (~90 chars every CHUNK_MS) so the runtime's
  // progressive render is exercised; CHUNK_MS=0 sends everything at once.
  for (const [callIndex, call] of calls.entries()) {
    send({
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              { index: callIndex, id: `call_${callIndex}`, type: 'function', function: { name: call.name, arguments: '' } }
            ]
          }
        }
      ]
    })
    let args = JSON.stringify(call.args, nodeKeyOrder)
    let size = 90
    let gapMs = CHUNK_MS
    if (call.name === 'render_ui' && sparseLeft > 0) {
      sparseLeft--
      sparseMode.remaining--
      args = sparseArgs(call.args)
      size = Math.max(1, Math.ceil(args.length / sparseMode.chunks))
      gapMs = sparseMode.gapMs
    }
    for (let i = 0; i < args.length; i += size) {
      send({
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [{ index: callIndex, function: { arguments: args.slice(i, i + size) } }]
            }
          }
        ]
      })
      if (gapMs > 0) await sleep(gapMs)
    }
  }

  await sleep(80)
  send({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })
  res.write('data: [DONE]\n\n')
  res.end()
}

/* ------------------------------- http server ------------------------------ */

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`)
  if (req.method === 'OPTIONS') {
    res.writeHead(204, cors)
    res.end()
    return
  }

  if (url.pathname === '/stats' && req.method === 'GET') return json(res, 200, stats)

  if (url.pathname === '/app.domino' && req.method === 'GET') {
    const origin = `http://127.0.0.1:${PORT}`
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', ...cors })
    res.end(
      [
        '; ExampleCRM served by the mock backend (login → dashboard → leads/detail/settings).',
        '[meta]',
        'name = ExampleCRM',
        'home = main',
        '[auth]',
        'required = true',
        `login_endpoint = ${origin}/login`,
        'token_key = access_token',
        'skip_if_logged_in = true',
        '[api]',
        `base_url = ${origin}`,
        'allow = /login, /leads, /leads/*, /me',
        // The consent spec's private-base + external fixture: the same app,
        // opting into outbound calls.
        ...(url.searchParams.has('external') ? ['external = https'] : []),
        '[ui]',
        `theme = ${url.searchParams.get('theme') ?? 'auto'}`,
        `primary = ${url.searchParams.get('primary') ?? '#4f46e5'}`,
        `density = ${url.searchParams.get('density') ?? 'comfortable'}`,
        ...(url.searchParams.get('style') ? [`style = ${url.searchParams.get('style')}`] : []),
        '[script]',
        'when not logged_in -> goto login',
        'when logged_in -> goto main',
        ''
      ].join('\n')
    )
    return
  }

  // RowApp: the [pages] `rowAction -> memo` fixture for the row-open spec.
  if (url.pathname === '/rowapp.domino' && req.method === 'GET') {
    const origin = `http://127.0.0.1:${PORT}`
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', ...cors })
    res.end(
      [
        '; RowApp: tapping a row opens the declared detail page (rowAction -> memo).',
        '[meta]',
        'name = RowApp',
        'home = memos',
        '[api]',
        `base_url = ${origin}`,
        'allow = /memos, /memos/*',
        '[ui]',
        'theme = light',
        '[pages]',
        'memos = Memos | List of memos bound to the memos source, rowAction -> memo opens one | nav',
        'memo = Memo | PageHeader with the bound memo title and the memo body | nav',
        '[data]',
        'memos = GET /memos',
        'memo = GET /memos/{selected}',
        '',
        '[guide]',
        'Tapping a List row opens the memo page; bind its title/body to {"$data":"memo.title"} / {"$data":"memo.body"} — the runtime parks the record id in {selected} itself.'
      ].join('\n')
    )
    return
  }

  // ChangedCRM: the open-consent fixture. The FIRST fetch has no `external`;
  // every later one serves the same definition with it added — the file that
  // silently gains external must be asked about again. POST /changed-reset
  // rewinds it, so a reused server still starts a fresh story.
  if (url.pathname === '/changed-reset' && req.method === 'POST') {
    changedServes = 0
    return json(res, 200, { changedServes })
  }

  if (url.pathname === '/changed.domino' && req.method === 'GET') {
    const origin = `http://127.0.0.1:${PORT}`
    changedServes++
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', ...cors })
    res.end(
      [
        `; ChangedCRM serve ${changedServes}: external appears from the second fetch on.`,
        '[meta]',
        'name = ChangedCRM',
        'home = main',
        '[api]',
        `base_url = ${origin}`,
        'allow = /leads',
        ...(changedServes > 1 ? ['external = https'] : []),
        '[ui]',
        'theme = light',
        ''
      ].join('\n')
    )
    return
  }

  if (url.pathname === '/memos' && req.method === 'GET') return json(res, 200, { memos: MEMOS })

  // PerfGrid: the fixture definition (embedded [screens]: opening costs no
  // LLM call) and its 200-row source. `?poll=Ns` gives the source a poll
  // cadence; without it the source is fetched once at boot.
  if (url.pathname === '/perf.domino' && req.method === 'GET') {
    const origin = `http://127.0.0.1:${PORT}`
    const poll = /^([5-9]|[1-9]\d{1,2})s?$/i.exec(url.searchParams.get('poll') ?? '')
    const pollSec = poll ? Math.min(600, Math.max(5, Number(poll[1]))) : 0
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', ...cors })
    res.end(
      [
        '; PerfGrid: one state-bound field over a 200-row table (perf fixture).',
        '[meta]',
        'name = PerfGrid',
        'home = grid',
        '[api]',
        `base_url = ${origin}`,
        'allow = /perf-rows',
        '[ui]',
        'theme = light',
        '[data]',
        `perf = GET /perf-rows${pollSec ? ` every ${pollSec}s` : ''}`,
        '[screens]',
        `def = ${perfDef(origin, ['/perf-rows'], [['perf', 'GET', '/perf-rows', pollSec]])}`,
        `spec = ${JSON.stringify(perfSpec())}`,
        ''
      ].join('\n')
    )
    return
  }

  if (url.pathname === '/perf-rows' && req.method === 'GET') {
    perfFetches++
    return json(res, 200, perfRowsBody())
  }

  const memoMatch = url.pathname.match(/^\/memos\/([\w-]+)$/)
  if (memoMatch && req.method === 'GET') {
    const memo = MEMOS.find((m) => m.id === memoMatch[1])
    return memo ? json(res, 200, memo) : json(res, 404, { error: 'memo not found' })
  }

  if (url.pathname === '/login' && req.method === 'POST') {
    stats.login++
    let raw = ''
    for await (const chunk of req) raw += chunk
    try {
      const body = JSON.parse(raw || '{}')
      if (body.email && body.password) return json(res, 200, { access_token: 'demo-token-123', user: body.email })
      return json(res, 401, { error: 'invalid credentials' })
    } catch {
      return json(res, 400, { error: 'bad json' })
    }
  }

  if (url.pathname === '/leads' && req.method === 'GET') {
    stats.leads++
    return json(res, 200, { leads: LEADS.map(({ id, name, company, stage, value, owner }) => ({ id, name, company, stage, value, owner })) })
  }

  // Detail/create/profile endpoints so a real model has data for every CRM screen.
  const leadMatch = url.pathname.match(/^\/leads\/([\w-]+)$/)
  if (leadMatch && req.method === 'GET') {
    const lead = LEADS.find((l) => l.id === leadMatch[1])
    return lead ? json(res, 200, { lead }) : json(res, 404, { error: 'lead not found' })
  }

  if (url.pathname === '/leads' && req.method === 'POST') {
    let raw = ''
    for await (const chunk of req) raw += chunk
    try {
      const body = JSON.parse(raw || '{}')
      if (!body.name || !body.company) return json(res, 422, { error: 'name and company are required' })
      const lead = { stage: 'New', owner: 'Luna Kim', value: '$0', score: 50, ...body, id: `lead-${LEADS.length + 1}` }
      LEADS.push(lead)
      return json(res, 201, { lead })
    } catch {
      return json(res, 400, { error: 'bad json' })
    }
  }

  if (url.pathname === '/me' && req.method === 'GET') {
    return json(res, 200, { name: 'Luna Kim', email: 'luna@example.test', role: 'Sales lead', plan: 'Team', notifications: { email: true, weeklyDigest: false } })
  }

  if (url.pathname === '/v1/chat/completions' && req.method === 'POST') {
    let raw = ''
    for await (const chunk of req) raw += chunk
    try {
      return await streamChat(res, JSON.parse(raw))
    } catch (err) {
      return json(res, 400, { error: String(err) })
    }
  }

  /* --------------------------- fault-injection API -------------------------- */

  if (url.pathname === '/mock-fail' && req.method === 'POST') {
    let raw = ''
    for await (const chunk of req) raw += chunk
    try {
      const body = JSON.parse(raw || '{}')
      const calls = Number(body.calls ?? 1)
      failMode = {
        status: Number(body.status ?? 400),
        remaining: Number.isFinite(calls) && calls > 0 ? calls : Infinity,
        scope: body.scope === 'pregen' || body.scope === 'live' ? body.scope : 'all'
      }
      return json(res, 200, { ok: true })
    } catch (err) {
      return json(res, 400, { error: String(err) })
    }
  }

  if (url.pathname === '/mock-hang' && req.method === 'POST') {
    let raw = ''
    for await (const chunk of req) raw += chunk
    try {
      const body = JSON.parse(raw || '{}')
      const calls = Number(body.calls ?? 1)
      const scope = body.scope === 'pregen' ? 'pregen' : 'all'
      hangMode = {
        scope,
        remaining: Number.isFinite(calls) && calls > 0 ? calls : Infinity
      }
      return json(res, 200, { ok: true })
    } catch (err) {
      return json(res, 400, { error: String(err) })
    }
  }

  if (url.pathname === '/mock-sparse' && req.method === 'POST') {
    let raw = ''
    for await (const chunk of req) raw += chunk
    try {
      const body = JSON.parse(raw || '{}')
      const calls = Number(body.calls ?? 1)
      const chunks = Number(body.chunks ?? 11)
      const gapMs = Number(body.gapMs ?? 2500)
      const rows = Number(body.rows ?? 150)
      const pad = Number(body.pad ?? 0)
      sparseMode = {
        remaining: Number.isFinite(calls) && calls > 0 ? calls : Infinity,
        chunks: Number.isFinite(chunks) && chunks >= 2 ? chunks : 11,
        gapMs: Number.isFinite(gapMs) && gapMs >= 0 ? gapMs : 2500,
        rows: Number.isFinite(rows) && rows >= 0 ? rows : 150,
        pad: Number.isFinite(pad) && pad >= 0 ? pad : 0
      }
      return json(res, 200, { ok: true })
    } catch (err) {
      return json(res, 400, { error: String(err) })
    }
  }

  if (url.pathname === '/mock-reset' && req.method === 'POST') {
    failMode = null
    hangMode = null
    sparseMode = null
    return json(res, 200, { ok: true })
  }

  json(res, 404, { error: 'not found' })
})

server.listen(PORT, '127.0.0.1', () => {
  console.log(`mock backend + LLM listening on http://127.0.0.1:${PORT}`)
})
