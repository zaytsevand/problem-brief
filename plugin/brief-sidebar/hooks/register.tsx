import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, RenderChildren } from 'claude-code'

import type { BriefView, Entry, Evidence, Group, HeldReply, Option } from '../types'

import { judgeTurn } from './turn'
import type { Stamps } from './turn'

const PANE = 'brief-sidebar'
const TITLE = 'Open questions'
// openBrief holds a slug, '' for "the first of this session's", or NONE once the person folded everything.
const NONE = '-'
const INLINE_REFUSAL =
  'The brief sidebar needs the fullscreen layout, docked beside the transcript, and a terminal at least 110 columns wide. ' +
  'Above the prompt it cannot scroll or take replies. Restart with CLAUDE_CODE_NO_FLICKER=1 (tmux defaults to the main screen).'

const briefs = atom({ plugin: 'brief-sidebar', key: 'briefs' } as const, [])
const sessionSlug = atom({ plugin: 'brief-sidebar', key: 'sessionSlug' } as const, '')
const inPlay = atom({ plugin: 'brief-sidebar', key: 'inPlay' } as const, [])
const paths = atom({ plugin: 'brief-sidebar', key: 'paths' } as const, [])
const openBrief = atom({ plugin: 'brief-sidebar', key: 'openBrief' } as const, '')
const folded = atom({ plugin: 'brief-sidebar', key: 'folded' } as const, [])
const sent = atom({ plugin: 'brief-sidebar', key: 'sent' } as const, {})
const upkeep = atom(
  { plugin: 'brief-sidebar', key: 'upkeep' } as const,
  { turnsWithWork: 0, lastWriteAt: null },
)

// A bare file name counts too: a command run from inside the briefs folder names only the file.
const BRIEF_PATH = /([A-Za-z0-9._-]+)\.brief\.json/g
// An absolute or ~ path to `<slug>.brief.json` or `<slug>/brief.json`, anywhere on disk.
const BRIEF_FILE = /(?<=^|[\s"'=(])(?:~|\/)[^\s"'`\\]*?\/(?:[A-Za-z0-9._-]+\.)?brief\.json/g
const WRITES_FILE = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit'])
const SHELL_WORK = /\bgit (commit|push|merge)\b|\bgh pr (create|merge|edit)\b/

// The published page's order of attention and its own words for each group.
const GROUPS: { key: Group; heading: string }[] = [
  { key: 'blocks', heading: 'Blocks the goal' },
  { key: 'awaiting', heading: 'Awaiting your ruling' },
  { key: 'escalated', heading: 'Escalated, not blocking' },
]

type Raw = Record<string, unknown>

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined
}

function list(v: unknown): Raw[] {
  return Array.isArray(v) ? (v as Raw[]) : []
}

function obj(v: unknown): Raw {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Raw) : {}
}

// Same rule as the page: never a bare id, so cut the title at a word boundary when there is no short label.
function labelOf(raw: Raw): string {
  const short = str(raw.short)
  if (short) return short
  const title = str(raw.title) ?? '(untitled)'
  if (title.length <= 40) return title
  const cut = title.slice(0, 40)

  return `${cut.slice(0, Math.max(cut.lastIndexOf(' '), 20))}…`
}

function groupOf(raw: Raw): Group {
  if (raw.bearing === 'blocks-goal') return 'blocks'
  if (raw.bearing === 'escalated') return 'escalated'

  return 'awaiting'
}

function toOption(s: Raw): Option {
  const cost = obj(s.cost)

  return {
    label: str(s.label) ?? '',
    recommended: s.recommended === true,
    irreversible: s.reversible === false,
    summary: str(s.summary),
    work: str(cost.work),
    risk: str(cost.risk),
    forecloses: str(cost.forecloses),
  }
}

function toEntry(raw: Raw, unblocks: number, isNew: boolean): Entry {
  const unwound = obj(raw.unwound)
  const evidence: Evidence[] = list(raw.evidence)
    .map(ev => ({ ref: str(ev.ref) ?? '', note: str(ev.note) }))
    .filter(ev => ev.ref !== '')

  return {
    id: str(raw.id) ?? '?',
    title: str(raw.title) ?? '(untitled)',
    label: labelOf(raw),
    group: groupOf(raw),
    problem: str(raw.problem),
    brief: str(raw.brief),
    reason: str(raw.bearingReason),
    evidence,
    now: str(unwound.now),
    whyWrong: str(unwound.whyWrong),
    target: str(unwound.target),
    options: list(raw.solutions)
      .map(toOption)
      .filter(o => o.label !== '')
      .sort((a, b) => Number(b.recommended) - Number(a.recommended)),
    unblocks,
    isNew,
  }
}

function toBrief(slug: string, path: string, raw: Raw): BriefView {
  const entries = list(raw.decisions)
  const waiting = list(raw.outstanding).filter(o => o.state !== 'done')
  const raised = new Set(list(raw.changes).filter(c => c.kind === 'raised').map(c => str(c.id)))
  const open = entries
    .filter(d => (d.status ?? 'open') === 'open')
    .map(d => {
      const id = str(d.id)
      return toEntry(d, waiting.filter(o => o.blockedBy === id).length, raised.has(id))
    })
    // The ruling that frees the most other work goes first, as on the page.
    .sort((a, b) => b.unblocks - a.unblocks)

  return {
    slug,
    path,
    title: str(raw.title) ?? slug,
    url: str(raw.url),
    goal: str(raw.goal),
    updated: str(raw.updated),
    open,
    decided: entries.filter(d => d.status === 'decided').length,
  }
}

// `$.store` is shared by every session here: each brief's last writer, so any sidebar's reply goes back to it.
const authorKey = (path: string) => `author:${path}`

// Slugs the person closed, kept in `$.store` so a close holds in every session, not only the one it was pressed in.
// A brief comes back only when some session writes it again.
const CLOSED = 'closed'

async function closedSlugs($: EngineInterface): Promise<string[]> {
  const v = await $.store.get(CLOSED).catch(() => undefined)
  return Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string') : []
}

async function markAuthor($: EngineInterface, slugs: string[]): Promise<void> {
  if (slugs.length === 0) return
  const me = await $.session.id()
  for (const b of await read($, briefs)) if (slugs.includes(b.slug)) await $.store.set(authorKey(b.path), me)
}

// Replies held for an owner that was not running, by brief path, until that session starts again.
const PENDING = 'pending:'
type Pending = HeldReply
const held = atom({ plugin: 'brief-sidebar', key: 'held' } as const, {})

// Mirrors the held replies into the pane; written only when they changed, so the 3 s tick causes no redraw.
async function refreshHeld($: EngineInterface): Promise<void> {
  const map: Record<string, Pending[]> = {}
  for (const key of await $.store.keys()) {
    if (!key.startsWith(PENDING)) continue
    const waiting = list(await $.store.get(key)) as Pending[]
    if (waiting.length > 0) map[key.slice(PENDING.length)] = waiting
  }
  if (JSON.stringify(map) !== JSON.stringify(await read($, held))) await update($, held, () => map)
}

// Takes one held reply out of the queue, matched by owner and text: the owner may have taken others meanwhile.
async function unhold($: EngineInterface, path: string, p: Pending): Promise<boolean> {
  const waiting = list(await $.store.get(PENDING + path)) as Pending[]
  const at = waiting.findIndex(w => w.owner === p.owner && w.text === p.text)
  if (at >= 0) waiting.splice(at, 1)
  await (waiting.length > 0 ? $.store.set(PENDING + path, waiting) : $.store.delete(PENDING + path))
  await refreshHeld($)
  return at >= 0
}

// A brief's owner: its last writer's session id, else the session it is named after (`session-<id prefix>`).
async function ownerOf($: EngineInterface, b: BriefView): Promise<string | undefined> {
  const author = await $.store.get(authorKey(b.path)).catch(() => undefined)
  if (typeof author === 'string' && author !== '') return author
  return /^session-[0-9a-f]{8}$/.test(b.slug) ? b.slug : undefined
}

async function hold($: EngineInterface, path: string, p: Pending): Promise<void> {
  const waiting = list(await $.store.get(PENDING + path)) as Pending[]
  await $.store.set(PENDING + path, [...waiting, p])
  await refreshHeld($)
}

// The owner's side: a session that starts or ends a turn takes the replies held for it and its briefs.
async function deliverHeld($: EngineInterface): Promise<void> {
  const me = await $.session.id()
  const own = await read($, sessionSlug)
  for (const key of await $.store.keys()) {
    if (!key.startsWith(PENDING)) continue
    const path = key.slice(PENDING.length)
    const held = list(await $.store.get(key)) as Pending[]
    const ours = held.filter(p => p.owner === me || p.owner === own || slugOf(path) === own)
    if (ours.length === 0) continue
    const rest = held.filter(p => !ours.includes(p))
    await (rest.length > 0 ? $.store.set(key, rest) : $.store.delete(key))
    await update($, inPlay, l => [...new Set([...l, slugOf(path)])])
    for (const p of ours) {
      await $.prompt.submit({ text: `${p.text}\n\n(Sent from the brief sidebar while this session was not running.)`, asUser: true })
    }
  }
  await refreshHeld($)
}

function slugOf(path: string): string {
  const parts = path.split('/')
  const name = parts.pop() ?? ''
  if (name !== 'brief.json') return name.slice(0, -'.brief.json'.length)
  // A spec's brief sits at `<spec>/brief/brief.json`: named after the spec, or every spec's brief would be "brief".
  const parent = parts.pop() ?? ''
  return parent === 'brief' ? (parts.pop() ?? parent) : parent
}

function filesIn(text: string, home: string): string[] {
  return [...text.matchAll(BRIEF_FILE)].map(m => (m[0].startsWith('~') ? home + m[0].slice(1) : m[0]))
}

function slugsIn(text: string): string[] {
  const named = [...text.matchAll(BRIEF_PATH)].map(m => m[1] ?? '')
  return [...new Set([...named, ...filesIn(text, '').map(slugOf)])].filter(Boolean)
}

function countsLine(b: BriefView): string {
  const n = (g: Group) => b.open.filter(q => q.group === g).length
  const parts = [
    n('blocks') && `${n('blocks')} blocking`,
    n('awaiting') && `${n('awaiting')} awaiting`,
    n('escalated') && `${n('escalated')} escalated`,
  ].filter(Boolean)

  return parts.join(', ') || 'nothing waiting on you'
}

function commentPrompt(brief: BriefView, q: Entry, text: string): string {
  return [
    `Comment on ${q.id} ("${q.title}") in the problem brief "${brief.title}":`,
    '',
    text,
    '',
    `Record this in ${brief.path} this turn (on ${q.id}: decision, status or a ruling,`,
    "with the skill's brief.mjs commands, never a hand edit), act on it if this session owns the brief, and republish the brief page.",
  ].join('\n')
}

function rulingPrompt(brief: BriefView, q: Entry, o: Option): string {
  return [
    `Ruling on ${q.id} ("${q.title}") in the problem brief "${brief.title}": take "${o.label}".`,
    '',
    `Record it in ${brief.path} this turn with the skill's brief.mjs: decide ${brief.path} ${q.id} --chose <that option's id>,`,
    'then carry it out if this session owns the brief, as the problem-brief skill says, and republish the brief page.',
  ].join('\n')
}

let dir = ''
// The folder's names, sizes and times when last read: a change in any of them means a brief moved.
let seen = ''
// Briefs kept outside the folder, from the list brief.mjs adds to on every write (`.paths` in the folder).
let listed: string[] = []

async function readListed($: EngineInterface, listing: readonly { name: string }[]): Promise<string[]> {
  if (!listing.some(f => f.name === '.paths')) return []
  const text = await $.fs.read(`${dir}/.paths`).catch(() => '')
  return [...new Set(text.split('\n').map(l => l.trim()).filter(l => l.startsWith('/')))]
}

function signature(listing: readonly { name: string; size: number; mtimeMs: number }[]): string {
  return listing.map(f => `${f.name}:${f.size}:${f.mtimeMs}`).sort().join('|')
}

// Cheap enough to run every few seconds: one listing, and a full read only when something changed.
async function refreshIfChanged($: EngineInterface): Promise<void> {
  if (!dir) return reload($)
  if ((await diskSignature($)) !== seen) await reload($)
}

// The scanned folder plus each kept or listed path's own entry in its folder.
async function diskSignature($: EngineInterface): Promise<string> {
  const listing = await $.fs.list(dir).catch(() => [])
  const kept = [...new Set([...(await read($, paths)), ...listed])]
  const parts = [signature(listing)]
  for (const path of kept) {
    const at = path.lastIndexOf('/')
    const entry = (await $.fs.list(path.slice(0, at)).catch(() => [])).filter(f => f.name === path.slice(at + 1))
    parts.push(`${path}=${signature(entry)}`)
  }
  return parts.join('#')
}

async function reload($: EngineInterface): Promise<void> {
  if (!dir) {
    dir = `${(await $.env.get('HOME')) ?? ''}/.claude/problem-brief/briefs`
  }
  const listing = await $.fs.list(dir).catch(() => [])
  listed = await readListed($, listing)
  seen = await diskSignature($)
  const found = listing
    .filter(f => f.kind === 'file' && f.name.endsWith('.brief.json'))
    .map(f => `${dir}/${f.name}`)
  const loaded: BriefView[] = []
  const shut = await closedSlugs($)
  for (const path of [...new Set([...found, ...listed, ...(await read($, paths))])]) {
    const slug = slugOf(path)
    if (shut.includes(slug)) continue
    try {
      const raw = JSON.parse(await $.fs.read(path)) as Raw
      if (!raw.retired) loaded.push(toBrief(slug, path, raw))
    } catch {
      // A brief mid-write or malformed: skip it until the next refresh.
    }
  }
  loaded.sort((a, b) => (b.updated ?? '').localeCompare(a.updated ?? ''))
  // Every write redraws the pane, and a redraw pulls its window back to the focused element:
  // write only when something changed, so the pane can scroll and a reply field keeps focus.
  const before = await read($, briefs)
  if (JSON.stringify(before) !== JSON.stringify(loaded)) await update($, briefs, () => loaded)
  await refreshHeld($).catch(() => undefined)
  await refreshStatus($)
}

// Add to a list only what it lacks, so a repeat leaves the pane undrawn (see reload).
// One per atom: the engine's scan needs each read and update to name its atom.
const lacks = (have: readonly string[], items: string[]) => items.some(i => !have.includes(i))
const withAll = (items: string[]) => (l: readonly string[]) => [...new Set([...l, ...items])]

async function addInPlay($: EngineInterface, items: string[]): Promise<void> {
  if (lacks(await read($, inPlay), items)) await update($, inPlay, withAll(items))
}

async function addPaths($: EngineInterface, items: string[]): Promise<void> {
  if (lacks(await read($, paths), items)) await update($, paths, withAll(items))
}

// This session's briefs: the one named after the session, then those it wrote or answered.
async function ownSlugs($: EngineInterface): Promise<string[]> {
  const own = await read($, sessionSlug)
  const rest = await read($, inPlay)

  return [...new Set([own, ...rest].filter(Boolean))]
}

async function refreshStatus($: EngineInterface): Promise<void> {
  const mine = await ownSlugs($)
  const ours = (await read($, briefs)).filter(b => mine.includes(b.slug))
  if (ours.length === 0) {
    $.ui.status(undefined)
    return
  }
  const blocking = ours.reduce((n, b) => n + b.open.filter(q => q.group === 'blocks').length, 0)
  const open = ours.reduce((n, b) => n + b.open.length, 0)
  const { turnsWithWork } = await read($, upkeep)
  const head = blocking > 0 ? `brief: ${blocking} blocking, ${open} open` : `brief: ${open} open`
  const stale = turnsWithWork > 0 ? `, not updated for ${turnsWithWork} turn(s)` : ''
  $.ui.status(head + stale)
}

async function upkeepNote($: EngineInterface): Promise<string | null> {
  const mine = await ownSlugs($)
  const all = await read($, briefs)
  const ours = all.filter(b => mine.includes(b.slug))
  if (ours.length === 0) return null
  const others = all.filter(b => !mine.includes(b.slug))

  const { turnsWithWork } = await read($, upkeep)
  const lines = [
    'Problem-brief upkeep (brief-sidebar mod). Briefs in play this session:',
    ...ours.map(b => {
      const open = b.open.map(q => `${q.id} (${q.label})`).join(', ') || 'none'
      return `- ${b.title}: ${b.path}; open: ${open}`
    }),
    'If this message answers, rules on or comments on any entry, record it in that brief this turn,',
    'and record any new finding, decision or question there rather than only in chat.',
  ]
  if (others.length > 0) {
    lines.push(
      `Other sessions' briefs: ${others.map(b => b.title).join('; ')}.`,
      'These belong to their own sessions: do not edit or republish them here. The sidebar sends a reply on one to its',
      'session and holds it until that session runs; for a reply typed in chat, say which session owns that brief.',
    )
  }
  if (turnsWithWork > 0) {
    lines.push(
      `The last ${turnsWithWork} turn(s) changed code or git state without touching a brief:`,
      'check whether an entry moved (decided to complete, new finding) and update the brief.',
    )
  }

  return lines.join('\n')
}

function stampsOf(list: readonly BriefView[]): Stamps {
  return Object.fromEntries(list.map(b => [b.slug, b.updated ?? '']))
}

// Claude Code announces a page comment only once the turn has ended. While one runs, look for comments the person
// sent on this session's own briefs since it began, and hand each over at the turn's next step.
// A pick made with the page's own button is not in this list: Claude Code does not count it as the person's words.
const COMMENTS_EVERY = 20_000
type Thread = { id?: string; sent_by_user?: boolean; awaiting_reply?: boolean; last_comment_at?: string }

async function handOverComments($: EngineInterface, since: number, told: Set<string>): Promise<void> {
  const me = await $.session.id()
  const own = await read($, sessionSlug)
  for (const b of await read($, briefs)) {
    const owner = b.url ? await ownerOf($, b) : undefined
    if (!b.url || (owner !== me && owner !== own)) continue
    const r = await $.mcp.call('claude-artifacts', 'read_comments', { slug: b.url })
    if (r.isError) continue
    const last = r.content[r.content.length - 1] as { text?: string } | undefined
    for (const t of list((JSON.parse(last?.text ?? '{}') as Raw).threads) as Thread[]) {
      const key = `${t.id} ${t.last_comment_at}`
      if (!t.sent_by_user || !t.awaiting_reply || told.has(key)) continue
      // Whole seconds on the server's side: allow the second the turn began in.
      if (Date.parse(t.last_comment_at ?? '') < since - 1_000) continue
      told.add(key)
      await $.prompt.submit({
        text: [
          `A comment sent to you on the problem brief "${b.title}" is waiting: thread ${t.id} on ${b.url}.`,
          `Read it now, before the next step of your task. Record any ruling, answer or judgement it holds in ${b.path},`,
          'republish the page, reply in the thread, then go on with the task, changed if the comment changes it.',
        ].join('\n'),
        wait: false,
      })
    }
  }
}

export const register: Register = on => {
  // When the main turn began, while it runs; a subagent's turns come and go inside it.
  let mainSince: number | null = null
  const toldComments = new Set<string>()
  let stampsAtStart: Stamps = {}
  let startedAt = 0
  let named = new Set<string>()
  let didWork = false

  on('turn.start', async ($, e, next) => {
    await reload($).catch(() => undefined)
    stampsAtStart = stampsOf(await read($, briefs))
    startedAt = await $.clock.now()
    if (!e.agentId) mainSince = startedAt
    named = new Set()
    didWork = false

    return next(e)
  })

  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'brief-sidebar',
      description: 'Show the problem briefs\' open questions in a sidebar',
    })
    const id = await $.session.id().catch(() => '')
    await update($, sessionSlug, () => (id ? `session-${id.slice(0, 8)}` : ''))
    await reload($)
    await deliverHeld($).catch(() => undefined)
    // Held replies live in the store, not on disk: another session taking one shows here within a tick.
    $.clock.every(3_000, () => void refreshIfChanged($).then(() => refreshHeld($)).catch(() => undefined))
    // A session without the artifacts server cannot look; its comments wait for the turn to end, as before.
    $.clock.every(COMMENTS_EVERY, () => {
      if (mainSince !== null) void handOverComments($, mainSince, toldComments).catch(() => undefined)
    })
    void $.ui.open({ id: PANE, title: TITLE })

    return next(e)
  })

  on('command.run', { command: 'brief-sidebar' }, async ($, e) => {
    if (!e.presentation.isFullscreen) return { text: INLINE_REFUSAL }
    await reload($)
    await $.ui.open({ id: PANE, title: TITLE })

    return { text: 'Open-questions sidebar opened.' }
  })

  on('tool.call', async ($, e, next) => {
    const text = JSON.stringify(e)
    const raw = e as unknown as Raw
    // A file tool touches only its target: a brief named in its content (a fixture, a note) is neither written nor found (#37).
    const target = WRITES_FILE.has(e.tool) ? String(raw.file_path ?? raw.notebook_path ?? '') : text
    const touched = slugsIn(target)
    const files = filesIn(target, (await $.env.get('HOME').catch(() => undefined)) ?? '')
    const isShell = e.tool === 'Bash'
    const command = isShell ? String((e as unknown as Raw).command ?? '') : ''

    try {
      await addPaths($, files)
      touched.forEach(slug => named.add(slug))
      // A file tool aimed at a brief is a certain write; a shell command waits for the stamp check at turn end.
      if (touched.length > 0 && WRITES_FILE.has(e.tool)) {
        await addInPlay($, touched)
        const shut = await closedSlugs($)
        if (shut.some(s => touched.includes(s))) await $.store.set(CLOSED, shut.filter(s => !touched.includes(s)))
      } else if (touched.length === 0 && (WRITES_FILE.has(e.tool) || (isShell && SHELL_WORK.test(command)))) {
        didWork = true
      }
    } catch {
      // Bookkeeping only: never let it stand in the tool call's way.
    }

    const result = await next(e)
    if (touched.length > 0) await reload($).catch(() => undefined)
    if (WRITES_FILE.has(e.tool)) await markAuthor($, touched).catch(() => undefined)

    return result
  })

  on('turn.complete', async ($, e, next) => {
    if (!e.agentId) mainSince = null
    await reload($).catch(() => undefined)
    const verdict = judgeTurn(stampsAtStart, stampsOf(await read($, briefs)), named, await ownSlugs($), startedAt)
    if (verdict.claimed.length > 0) {
      await addInPlay($, verdict.claimed)
      await markAuthor($, verdict.claimed).catch(() => undefined)
    }
    if (verdict.wrote) {
      const now = await $.clock.now()
      await update($, upkeep, () => ({ turnsWithWork: 0, lastWriteAt: now }))
    } else if (didWork) {
      await update($, upkeep, u => ({ ...u, turnsWithWork: u.turnsWithWork + 1 }))
    }
    didWork = false
    await refreshStatus($)
    // An owner already running but unreachable when the reply was sent picks it up here.
    await deliverHeld($).catch(() => undefined)

    return next(e)
  })

  // The nudge: every prompt carries the briefs in play and, when work outran the brief, a reminder.
  on('prompt.submit', async ($, e, next) => {
    const lines = await upkeepNote($).catch(() => null)

    return lines ? next({ ...e, context: [...(e.context ?? []), lines] }) : next(e)
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const els = $.ui.resolve(e)
    const { Box, Text, Button, Link, Markdown } = els
    // The mobile surface has no text field: questions show, replies go through the chat there.
    const Input = 'Input' in els ? els.Input : null
    // Above the terminal's prompt the pane can neither scroll nor take typing: say so instead of drawing a dead brief.
    if (e.surface === 'terminal' && e.props.placement === 'inline') {
      return (
        <Text color="red" bold>
          {INLINE_REFUSAL}
        </Text>
      )
    }

    const all = await read($, briefs)
    const own = await read($, sessionSlug)
    const mine = await ownSlugs($)
    const chosen = await read($, openBrief)
    const shut = await read($, folded)
    const notes = await read($, sent)
    const waitingAll = await read($, held)

    const ours = all
      .filter(b => mine.includes(b.slug))
      .sort((a, b) => Number(b.slug === own) - Number(a.slug === own))
    const others = all
      .filter(b => !mine.includes(b.slug) && b.open.length > 0)
      .sort((a, b) => {
        const blocks = (x: BriefView) => x.open.filter(q => q.group === 'blocks').length
        return blocks(b) - blocks(a)
      })
    const quiet = all.filter(b => !mine.includes(b.slug) && b.open.length === 0).length
    const shown = [...ours, ...others]
    // One brief open at a time: the one pressed last, else the first of this session's.
    const current =
      chosen === NONE ? '' : shown.some(b => b.slug === chosen) ? chosen : (ours[0]?.slug ?? '')

    const toggleBrief = (slug: string) =>
      void update($, openBrief, () => (slug === current ? NONE : slug))
    const toggleQuestion = (k: string) =>
      void update($, folded, l => (l.includes(k) ? l.filter(x => x !== k) : [...l, k]))

    const close = (b: BriefView) =>
      void (async () => {
        await $.store.set(CLOSED, [...new Set([...(await closedSlugs($)), b.slug])])
        await update($, inPlay, l => l.filter(s => s !== b.slug))
        await update($, paths, l => l.filter(p => p !== b.path))
        await reload($)
      })().catch(err => $.ui.toast(`Brief not closed: ${String(err)}`))

    const send = (brief: BriefView, k: string, prompt: string, shownText: string) =>
      void (async () => {
        const at = await $.clock.now()
        // Counted inside the write, so two quick sends each see the thread their own write made.
        let count = 0
        await update($, sent, m => {
          const thread = [...(m[k] ?? []), { text: shownText, at }]
          count = thread.length
          return { ...m, [k]: thread }
        })
        // The field is keyed by the thread's length, so the send drew a fresh, empty one: hand it the ring.
        void $.ui.focus({ requestId: PANE, key: `c:${k}:${count}` }).catch(() => undefined)
        const owner = await ownerOf($, brief)
        const me = await $.session.id()
        // Another session's brief: the reply reaches that session or waits for it, never this one.
        if (owner && owner !== me && owner !== own) {
          let why = 'it is not running'
          if (owner !== brief.slug) {
            const r = await $.session.send({ to: { sessionId: owner }, text: prompt })
            if (r.isDelivered) return void (await $.ui.toast(`Reply sent to session ${owner}, which owns this brief`))
            why = r.reason ?? why
          }
          await hold($, brief.path, { owner, text: prompt, entry: k.slice(k.indexOf('#') + 1), said: shownText })
          return void (await $.ui.toast(`Session ${owner} not reached (${why}); the reply waits for it and arrives when it runs`))
        }
        await addInPlay($, [brief.slug])
        await $.prompt.submit({ text: prompt, asUser: true })
      })().catch(err => $.ui.toast(`Reply not sent: ${String(err)}`))

    const withdraw = (brief: BriefView, p: Pending) =>
      void unhold($, brief.path, p)
        .then(took => $.ui.toast(took ? 'Reply withdrawn' : `Session ${p.owner} already took that reply`))
        .catch(err => $.ui.toast(`Not withdrawn: ${String(err)}`))

    // Your explicit choice to hand a stuck reply to this session, marked so the model records it, not adopts it.
    const sendHere = (brief: BriefView, p: Pending) =>
      void (async () => {
        if (!(await unhold($, brief.path, p))) return void (await $.ui.toast(`Session ${p.owner} already took that reply`))
        await $.prompt.submit({
          text: `${p.text}\n\n(Sent here by hand from the brief sidebar: the brief belongs to session ${p.owner}, which had not picked this reply up. Record it as the problem-brief skill says for a brief this session does not own.)`,
          asUser: true,
        })
      })().catch(err => $.ui.toast(`Not sent: ${String(err)}`))

    // Laid out like the Claude app's own sidebar: grey section labels, a fixed icon column, and every
    // child aligned to its parent's text column, so each level of the brief sits one step further in.
    const ICON = 2

    const label = (text: string, key?: string) => (
      <Text key={key} dimColor>
        {text}
      </Text>
    )

    // A row with a glyph in the icon column; what follows the row hangs from the text column.
    const item = (key: string, icon: RenderChildren, head: RenderChildren, body?: RenderChildren) => (
      <Box key={key} flexDirection="column">
        <Box>
          <Box width={ICON} flexShrink={0}>
            {icon}
          </Box>
          <Box flexGrow={1}>{head}</Box>
        </Box>
        {body ? (
          <Box flexDirection="column" marginLeft={ICON}>
            {body}
          </Box>
        ) : null}
      </Box>
    )

    const section = (key: string, heading: string, body?: string) =>
      body ? (
        <Box key={key} flexDirection="column" marginTop={1}>
          {label(heading)}
          <Markdown text={body} />
        </Box>
      ) : null

    const option = (brief: BriefView, q: Entry, k: string, o: Option, i: number) =>
      item(
        `o:${k}:${i}`,
        <Text color={o.recommended ? 'cyan' : undefined} dimColor={!o.recommended}>
          {o.recommended ? '●' : '○'}
        </Text>,
        <Text bold>{o.label}</Text>,
        <Box flexDirection="column" marginBottom={1}>
          {o.recommended && <Text color="cyan">Recommended</Text>}
          {o.irreversible && <Text color="yellow">Cannot be undone</Text>}
          {o.summary && <Markdown text={o.summary} />}
          {o.work && <Text dimColor>Work: {o.work}</Text>}
          {o.risk && <Text dimColor>Risk: {o.risk}</Text>}
          {o.forecloses && <Text dimColor>Rules out: {o.forecloses}</Text>}
          <Box marginTop={1}>
            <Button
              key={`r:${k}:${i}`}
              label="Take this option"
              variant={o.recommended ? 'primary' : 'secondary'}
              onPress={() => send(brief, k, rulingPrompt(brief, q, o), `Took "${o.label}"`)}
            />
          </Box>
        </Box>,
      )

    const question = (brief: BriefView, q: Entry) => {
      // Keyed by path, not slug: two briefs may share a slug, and every control needs its own key.
      const k = `${brief.path}#${q.id}`
      const isOpen = !shut.includes(k)
      const thread = notes[k] ?? []
      const last = thread[thread.length - 1]
      // A brief cached by an older load of the mod may lack these lists until the next reload.
      const evidence = q.evidence ?? []
      const options = q.options ?? []
      const isBlocking = q.group === 'blocks'
      const waiting = (waitingAll[brief.path] ?? []).filter(p => p.entry === q.id)

      const head = (
        <Box>
          <Button
            key={`x:${k}`}
            plain
            label={`${q.id}  ${isOpen ? q.title : q.label}`}
            onPress={() => toggleQuestion(k)}
          />
          {q.isNew && <Text color="cyan"> new</Text>}
          {q.unblocks > 0 && <Text dimColor> unblocks {q.unblocks}</Text>}
        </Box>
      )
      const body = (
        <Box flexDirection="column">
          {isOpen && q.reason && (
            <Text dimColor italic>
              {q.reason}
            </Text>
          )}
          {isOpen && section(`p:${k}`, 'The problem', q.problem)}
          {isOpen && section(`b:${k}`, 'Why it matters', q.brief)}
          {isOpen && section(`n:${k}`, 'How it works today', q.now)}
          {isOpen && section(`w:${k}`, 'Why that is wrong', q.whyWrong)}
          {isOpen && section(`t:${k}`, 'Where it should end up', q.target)}
          {isOpen && evidence.length > 0 && (
            <Box flexDirection="column" marginTop={1}>
              {label('Evidence')}
              {evidence.map((ev, i) =>
                item(
                  `e:${k}:${i}`,
                  <Text dimColor>•</Text>,
                  ev.note ? <Text>{ev.note}</Text> : <Text dimColor>{ev.ref}</Text>,
                  ev.note ? <Text dimColor>{ev.ref}</Text> : undefined,
                ),
              )}
            </Box>
          )}
          {isOpen && options.length > 0 && (
            <Box flexDirection="column" marginTop={1}>
              {label('Options')}
              {options.map((o, i) => option(brief, q, k, o, i))}
            </Box>
          )}
          {last && (
            <Text dimColor italic wrap="truncate-end">
              You said: {last.text}
              {thread.length > 1 ? ` (and ${thread.length - 1} earlier)` : ''}
            </Text>
          )}
          {waiting.map((p, i) => (
            <Box key={`h:${k}:${i}`} flexDirection="column" marginTop={1}>
              <Text color="yellow" wrap="truncate-end">
                Waiting for session {p.owner}: {p.said ?? 'a reply'}
              </Text>
              <Box gap={1}>
                <Button key={`hw:${k}:${i}`} label="Withdraw" variant="secondary" onPress={() => withdraw(brief, p)} />
                <Button key={`hs:${k}:${i}`} label="Send here instead" variant="secondary" onPress={() => sendHere(brief, p)} />
              </Box>
            </Box>
          ))}
          {Input && (
            <Box width="100%" borderStyle="round" borderDimColor paddingX={1}>
              <Input
                key={`c:${k}:${thread.length}`}
                placeholder={`Reply on ${q.id}`}
                submitLabel="send"
                onSubmit={(text: string) => {
                  const reply = text.trim()
                  if (reply) send(brief, k, commentPrompt(brief, q, reply), reply)
                }}
              />
            </Box>
          )}
        </Box>
      )

      return (
        <Box key={`q:${k}`} flexDirection="column" marginTop={1}>
          {item(
            `qi:${k}`,
            <Text color={isBlocking ? 'red' : undefined} dimColor={!isBlocking}>
              {isBlocking ? '●' : '○'}
            </Text>,
            head,
            body,
          )}
        </Box>
      )
    }

    const briefBody = (b: BriefView) => (
      <Box flexDirection="column">
        {b.goal && <Text dimColor>Goal: {b.goal}</Text>}
        {b.url && <Link href={b.url} label="Open the brief's page" />}
        <Box>
          <Button key={`k:${b.slug}`} label="Close this brief" variant="secondary" onPress={() => close(b)} />
        </Box>
        {GROUPS.map(g => {
          const qs = b.open.filter(q => q.group === g.key)
          if (qs.length === 0) return null
          return (
            <Box key={`g:${b.path}:${g.key}`} flexDirection="column" marginTop={1}>
              {label(`${g.heading}  ${qs.length}`)}
              {qs.map(q => question(b, q))}
            </Box>
          )
        })}
        {b.decided > 0 && (
          <Box marginTop={1}>
            <Text dimColor>{b.decided} ruled, being carried out</Text>
          </Box>
        )}
      </Box>
    )

    const briefRow = (b: BriefView) => {
      const isOpen = b.slug === current
      const blocks = b.open.some(q => q.group === 'blocks')
      return (
        <Box key={`b:${b.path}`} flexDirection="column" marginTop={isOpen ? 1 : 0}>
          {item(
            `bi:${b.path}`,
            <Text dimColor>{isOpen ? '⌄' : '›'}</Text>,
            <Box justifyContent="space-between">
              <Button key={`f:${b.path}`} plain label={b.title} onPress={() => toggleBrief(b.slug)} />
              {!isOpen && (
                <Text color={blocks ? 'red' : undefined} dimColor={!blocks}>
                  {countsLine(b)}
                </Text>
              )}
            </Box>,
            isOpen ? briefBody(b) : undefined,
          )}
        </Box>
      )
    }

    return (
      <Box flexDirection="column" paddingX={1} gap={1}>
        <Box flexDirection="column">
          {label('This session')}
          {ours.length === 0 && (
            <Text dimColor>No brief yet. One appears once the session writes a brief or you reply in one.</Text>
          )}
          {ours.map(briefRow)}
        </Box>
        {others.length > 0 && (
          <Box flexDirection="column">
            {label("Other sessions' briefs")}
            {others.map(briefRow)}
            {quiet > 0 && <Text dimColor>{quiet} more with nothing waiting on you</Text>}
          </Box>
        )}
      </Box>
    )
  })
}
