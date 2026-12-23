import type { FsEntry, On, RenderPropsOf } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'

const DIR = '/home/x/.claude/problem-brief/briefs'
const PATH = `${DIR}/demo.brief.json`
const OTHER = `${DIR}/other.brief.json`
const FILES: Record<string, unknown> = {
  [PATH]: {
    title: 'Demo brief',
    goal: 'The index catches up with every merge.',
    decisions: [
      {
        id: 'Q-1', title: 'Should the job retry when it is killed?', short: 'job retry',
        status: 'open', bearing: 'blocks-goal', bearingReason: 'Runs keep dying.',
        problem: 'The job is killed for lack of memory.',
        evidence: [{ kind: 'run', ref: 'runner journal 17:48', note: 'OOM kill' }],
        unwound: { now: 'Every push starts the job.', whyWrong: 'Nothing retries it.' },
        solutions: [
          { label: 'Drop the job', recommended: false, reversible: false },
          { label: 'Retry once after a pause', recommended: true, reversible: true,
            summary: 'Re-launch once.', cost: { work: 'One workflow', risk: 'Masks a real fault', forecloses: 'Nothing' } },
        ],
      },
      { id: 'Q-2', title: 'Already ruled', status: 'decided' },
    ],
    changes: [{ kind: 'raised', id: 'Q-1', text: 'new' }],
  },
  [`${DIR}/other.brief.json`]: {
    title: 'Other brief',
    decisions: [{ id: 'Q-9', title: 'A question elsewhere', short: 'elsewhere', status: 'open' }],
  },
}

// A brief kept outside the scanned folder, as `<slug>/brief.json`: found only through the session's own paths.
const ELSEWHERE = '/home/x/.claude/briefs/coord/brief.json'
FILES[ELSEWHERE] = {
  title: 'Coordinator brief',
  decisions: [{ id: 'Q-18', title: 'A question kept elsewhere', short: 'kept elsewhere', status: 'open', bearing: 'escalated' }],
}

const PANE = {
  plugin: 'brief-sidebar',
  component: 'Pane',
  requestId: 'brief-sidebar',
  props: { title: 'Open questions', isFocused: true, bodyColumns: 60, placement: 'dock' } as unknown as RenderPropsOf['Pane'],
} as const

function seedDisk(on: On, store: Record<string, unknown> = {}) {
  mock.env(on, { HOME: '/home/x' })
  const clock = mock.clock(on)
  // The store answered from `store` itself, so a test reads back what the plugin kept there.
  on('store.get', async (_$, e) => ({ value: store[e.key] }))
  on('store.set', async (_$, e) => {
    store[e.key] = JSON.parse(JSON.stringify(e.value))
    return { value: undefined }
  })
  on('store.delete', async (_$, e) => {
    delete store[e.key]
    return { value: undefined }
  })
  on('store.keys', async () => ({ value: Object.keys(store) }))
  on('session.id', async () => ({ value: 's-me' }))
  on('fs.list', async (_$, e) => ({
    value: Object.keys(FILES)
      .filter(p => p.slice(0, p.lastIndexOf('/')) === e.path)
      .map(p => ({ name: p.slice(e.path.length + 1), kind: 'file', size: 1, mtimeMs: 0 }) as FsEntry),
  }))
  on('fs.read', async (_$, e) => {
    const v = FILES[e.path]
    return { value: typeof v === 'string' ? v : JSON.stringify(v) }
  })
  on('ui.status', async () => ({ value: undefined }))
  on('tool.call', async () => ({ deny: 'stub' }))

  return clock
}

const USER = { wait: false, origin: { kind: 'user' } } as const

test('a comment sent on an owned brief\'s page while a turn runs enters that turn, once', async ($, on) => {
  const PAGED = `${DIR}/paged.brief.json`
  const FOREIGN = `${DIR}/foreign.brief.json`
  FILES[PAGED] = { title: 'Paged brief', url: 'https://claude.ai/artifact/MINE', decisions: [] }
  FILES[FOREIGN] = { title: 'Foreign brief', url: 'https://claude.ai/artifact/THEIRS', decisions: [] }
  const clock = seedDisk(on, { [`author:${PAGED}`]: 's-me', [`author:${FOREIGN}`]: 's-other' })
  on('command.register', async () => ({ value: undefined }) as never)
  on('ui.open', async () => ({ value: { isPlaced: true } }) as never)
  on('session.start', async (_$, e) => e as never)
  on('turn.start', async (_$, e) => e as never)
  on('turn.complete', async () => ({ text: '' }) as never)
  const at = (ms: number) => new Date(ms).toISOString()
  let threads: Record<string, unknown>[] = []
  const asked: unknown[] = []
  on('mcp.call', async (_$, e) => {
    asked.push(e.args.slug)
    return { value: { content: [{ type: 'text', text: JSON.stringify({ threads }) }], isError: false } } as never
  })
  const sent: { text: string; wait?: boolean }[] = []
  on('prompt.submit', async (_$, e) => {
    sent.push(e as never)
    return { text: e.text, context: e.context }
  })

  try {
    await $.session.start({ source: 'startup', cwd: '/home/x' } as never)
    await clock.advance(20_000)
    expect(asked).toEqual([])

    await $.turn.start({ turnId: 't1', text: '' } as never)
    const now = clock.now()
    const mine = { id: 'new', sent_by_user: true, awaiting_reply: true, last_comment_at: at(now + 5_000) }
    threads = [
      { ...mine, id: 'old', last_comment_at: at(now - 60_000) },
      { ...mine, id: 'answered', awaiting_reply: false },
      { ...mine, id: 'not-sent-by-them', sent_by_user: false },
      mine,
    ]
    // A subagent coming and going does not end the main turn.
    await $.turn.start({ turnId: 'a1', agentId: 'agent', text: '' } as never)
    await $.turn.complete({ turnId: 'a1', agentId: 'agent' } as never)
    await clock.advance(20_000)
    await clock.advance(20_000)
    expect([...new Set(asked)]).toEqual(['https://claude.ai/artifact/MINE'])
    expect(sent.length).toBe(1)
    expect(sent[0]?.text).toContain('thread new on https://claude.ai/artifact/MINE')
    expect(sent[0]?.text).toContain(PAGED)

    threads = [{ ...mine, last_comment_at: at(now + 45_000) }]
    await clock.advance(20_000)
    expect(sent.length).toBe(2)

    await $.turn.complete({ turnId: 't1' } as never)
    const before = asked.length
    await clock.advance(40_000)
    expect(asked.length).toBe(before)
  } finally {
    delete FILES[PAGED]
    delete FILES[FOREIGN]
  }
})

test('no nudge before a brief is in play; a nudge naming it, its path and labels after', async ($, on) => {
  seedDisk(on)
  const seen: string[] = []
  on('prompt.submit', async (_$, e) => {
    seen.push((e.context ?? []).join('\n'))
    return { text: e.text, context: e.context }
  })

  await $.prompt.submit({ text: 'hello', ...USER } as never)
  expect(seen[0]).toBe('')

  await $.tool.call({ tool: 'Edit', file_path: PATH, old_string: 'a', new_string: 'b' })
  await $.prompt.submit({ text: 'go on', ...USER } as never)
  expect(seen[1]).toContain(PATH)
  expect(seen[1]).toContain('Q-1 (job retry)')
  expect(seen[1]).toContain("Other sessions' briefs:")
})

test('the session brief is open on top, other briefs folded to a count', async ($, on) => {
  seedDisk(on)
  await $.tool.call({ tool: 'Edit', file_path: PATH, old_string: 'a', new_string: 'b' })

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect(await ui.find({ type: 'Button', text: /Should the job retry/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: 'Blocks the goal  1' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: 'This session' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /Already ruled/ })).toBeUndefined()
    expect(await ui.find({ type: 'Button', text: /elsewhere/ })).toBeUndefined()
    expect(await ui.find({ type: 'Text', text: '1 awaiting' })).toBeDefined()

    await ui.press({ key: `f:${OTHER}` })
    expect(await ui.find({ type: 'Button', text: /elsewhere/ })).toBeDefined()
    await ui.press({ key: `f:${PATH}` })
    await ui.unmount()
  }
})

test('a reply and a ruling each go to the model naming brief, entry and path', async ($, on) => {
  seedDisk(on)
  const texts: string[] = []
  on('prompt.submit', async (_$, e) => {
    texts.push(e.text)
    return { text: e.text, context: e.context }
  })
  await $.tool.call({ tool: 'Edit', file_path: PATH, old_string: 'a', new_string: 'b' })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })

  await ui.input({ key: `c:${PATH}#Q-1:0`, text: 'Yes, once, after a pause' })
  const reply = texts.find(t => t.includes('Comment on Q-1')) ?? ''
  expect(reply).toContain('Yes, once, after a pause')
  expect(reply).toContain(PATH)
  expect(await ui.find({ type: 'Text', text: /You said: Yes, once/ })).toBeDefined()

  expect(await ui.find({ type: 'Text', text: 'Cannot be undone' })).toBeDefined()
  await ui.press({ key: `r:${PATH}#Q-1:0` })
  const ruling = texts.find(t => t.includes('Ruling on Q-1')) ?? ''
  expect(ruling).toContain('take "Retry once after a pause"')
  expect(ruling).toContain(PATH)
})

test('reading a brief does not make it this session\'s', async ($, on) => {
  seedDisk(on)
  const seen: string[] = []
  on('prompt.submit', async (_$, e) => {
    seen.push((e.context ?? []).join('\n'))
    return { text: e.text, context: e.context }
  })
  await $.tool.call({ tool: 'Read', file_path: PATH })
  await $.prompt.submit({ text: 'look', ...USER } as never)
  expect(seen[0]).toBe('')
})

test('briefs open one at a time and questions show in full', async ($, on) => {
  seedDisk(on)
  await $.tool.call({ tool: 'Edit', file_path: PATH, old_string: 'a', new_string: 'b' })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })

  expect(await ui.find({ type: 'Markdown', text: /killed for lack of memory/ })).toBeDefined()
  expect(await ui.find({ type: 'Markdown', text: /Nothing retries it/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /runner journal 17:48/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /Risk: Masks a real fault/ })).toBeDefined()

  await ui.press({ key: `f:${OTHER}` })
  expect(await ui.find({ type: 'Button', text: /A question elsewhere/ })).toBeDefined()
  expect(await ui.find({ type: 'Markdown', text: /killed for lack of memory/ })).toBeUndefined()

  await ui.press({ key: `f:${OTHER}` })
  expect(await ui.find({ type: 'Button', text: /A question elsewhere/ })).toBeUndefined()
  expect(await ui.find({ type: 'Markdown', text: /killed for lack of memory/ })).toBeUndefined()
})

test('an answered question leaves the pane when its brief is edited by bare file name', async ($, on) => {
  seedDisk(on)
  await $.tool.call({ tool: 'Edit', file_path: PATH, old_string: 'a', new_string: 'b' })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Button', text: /Should the job retry/ })).toBeDefined()

  const brief = FILES[PATH] as { decisions: { status: string }[] }
  const before = brief.decisions[0]!.status
  brief.decisions[0]!.status = 'decided'
  try {
    await $.tool.call({ tool: 'Bash', command: 'cd ~/x && python3 edit.py demo.brief.json' })
    expect(await ui.find({ type: 'Button', text: /Should the job retry/ })).toBeUndefined()
  } finally {
    brief.decisions[0]!.status = before
  }
})

test('an entry with no status field counts as open, as the page renders it', async ($, on) => {
  seedDisk(on)
  const q = (FILES[PATH] as { decisions: { status?: string }[] }).decisions[0]!
  const before = q.status
  delete q.status
  await $.tool.call({ tool: 'Edit', file_path: PATH, old_string: 'a', new_string: 'b' })

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Button', text: /Should the job retry/ })).toBeDefined()
  await ui.unmount()
  q.status = before
})

test('a brief named by path outside the folder is kept as session metadata and loaded', async ($, on) => {
  seedDisk(on)
  const seen: string[] = []
  on('prompt.submit', async (_$, e) => {
    seen.push((e.context ?? []).join('\n'))
    return { text: e.text, context: e.context }
  })

  await $.tool.call({ tool: 'Bash', command: `node validate.mjs ~/.claude/briefs/coord/brief.json` } as never)
  await $.tool.call({ tool: 'Edit', file_path: ELSEWHERE, old_string: 'a', new_string: 'b' })
  await $.prompt.submit({ text: 'go on', ...USER } as never)
  expect(seen[0]).toContain(ELSEWHERE)
  expect(seen[0]).toContain('Q-18 (kept elsewhere)')
})

test('two briefs sharing a slug both show, each with controls of its own', async ($, on) => {
  const twin = '/home/x/.claude/briefs/coord/coord.brief.json'
  FILES[twin] = FILES[ELSEWHERE]
  try {
    seedDisk(on)
    const texts: string[] = []
    on('prompt.submit', async (_$, e) => {
      texts.push(e.text)
      return { text: e.text, context: e.context }
    })
    await $.tool.call({ tool: 'Edit', file_path: ELSEWHERE, old_string: 'a', new_string: 'b' })
    await $.tool.call({ tool: 'Edit', file_path: twin, old_string: 'a', new_string: 'b' })

    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    expect(await ui.findAll({ type: 'Button', text: /Coordinator brief/ })).toHaveLength(2)
    await ui.input({ key: `c:${twin}#Q-18:0`, text: 'On the twin' })
    await ui.unmount()
    // The reply names the file it was typed under, not its namesake.
    expect(texts.some(t => t.includes(`Record this in ${twin}`))).toBe(true)
  } finally {
    delete FILES[twin]
  }
})

test('a reload that finds nothing changed writes nothing, so the pane is not redrawn', async ($, on) => {
  seedDisk(on)
  let writes = 0
  on('state.set', { plugin: 'brief-sidebar', key: 'briefs' }, async (_$, e, next) => {
    writes++
    return next(e)
  })
  await $.tool.call({ tool: 'Edit', file_path: PATH, old_string: 'a', new_string: 'b' })
  expect(writes).toBeGreaterThan(0)
  writes = 0
  await $.tool.call({ tool: 'Edit', file_path: PATH, old_string: 'a', new_string: 'b' })
  await $.tool.call({ tool: 'Bash', command: `node validate.mjs ${PATH}` } as never)
  expect(writes).toBe(0)
})

test('a write records this session as the brief\'s last writer, so its own replies stay here', async ($, on) => {
  seedDisk(on, { [`author:${PATH}`]: 's-other' })
  const texts: string[] = []
  const sends: string[] = []
  on('prompt.submit', async (_$, e) => {
    texts.push(e.text)
    return { text: e.text, context: e.context }
  })
  on('session.send', async (_$, e) => {
    sends.push(e.to)
    return { isDelivered: true }
  })
  await $.tool.call({ tool: 'Edit', file_path: PATH, old_string: 'a', new_string: 'b' })

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.input({ key: `c:${PATH}#Q-1:0`, text: 'Keep it here' })
  expect(texts.some(t => t.includes('Keep it here'))).toBe(true)
  expect(sends).toEqual([])
})

test('a write that only names a brief in its content does not make it this session\'s (#37)', async ($, on) => {
  seedDisk(on, { [`author:${PATH}`]: 's-other' })
  const seen: string[] = []
  const sends: string[] = []
  on('prompt.submit', async (_$, e) => {
    seen.push((e.context ?? []).join('\n'))
    return { text: e.text, context: e.context }
  })
  on('session.send', async (_$, e) => {
    sends.push(e.to)
    return { isDelivered: true }
  })
  await $.tool.call({ tool: 'Write', file_path: '/home/x/code/fixture.test.ts', content: `const p = '${PATH}'` } as never)
  await $.tool.call({ tool: 'Edit', file_path: '/home/x/code/notes.md', old_string: 'a', new_string: `see ${PATH}` })

  await $.prompt.submit({ text: 'go on', ...USER } as never)
  expect(seen[0]).not.toContain('Briefs in play this session')

  await $.tool.call({ tool: 'Read', file_path: PATH })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: `f:${PATH}` })
  await ui.input({ key: `c:${PATH}#Q-1:0`, text: 'Route to its writer' })
  expect(sends).toEqual(['s-other'])
})

test('a reply goes to the session that last wrote the brief, not the open one', async ($, on) => {
  seedDisk(on, { [`author:${PATH}`]: 's-other' })
  const texts: string[] = []
  const sends: { to: unknown; text: string }[] = []
  const toasts: string[] = []
  on('prompt.submit', async (_$, e) => {
    texts.push(e.text)
    return { text: e.text, context: e.context }
  })
  on('session.send', async (_$, e) => {
    sends.push({ to: e.to, text: e.text })
    return { isDelivered: true }
  })
  on('ui.toast', async (_$, e) => {
    toasts.push(String((e as unknown as { text: string }).text))
    return { value: undefined }
  })
  await $.tool.call({ tool: 'Read', file_path: PATH })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: `f:${PATH}` })

  await ui.input({ key: `c:${PATH}#Q-1:0`, text: 'Yes, once, after a pause' })
  expect(sends).toHaveLength(1)
  expect(JSON.stringify(sends[0]?.to)).toContain('s-other')
  expect(sends[0]?.text).toContain('Comment on Q-1')
  expect(sends[0]?.text).toContain(PATH)
  expect(texts.some(t => t.includes('Comment on Q-1'))).toBe(false)
  expect(toasts.join('\n')).toContain('s-other')
})

test('a reply whose owner cannot be reached waits for it, and never lands in the open session', async ($, on) => {
  const store: Record<string, unknown> = { [`author:${PATH}`]: 's-gone' }
  seedDisk(on, store)
  const texts: string[] = []
  const contexts: string[] = []
  const toasts: string[] = []
  on('prompt.submit', async (_$, e) => {
    texts.push(e.text)
    contexts.push((e.context ?? []).join('\n'))
    return { text: e.text, context: e.context }
  })
  on('session.send', async () => ({ isDelivered: false, reason: 'the recipient is gone' }))
  on('ui.toast', async (_$, e) => {
    toasts.push(String((e as unknown as { text: string }).text))
    return { value: undefined }
  })
  await $.tool.call({ tool: 'Read', file_path: PATH })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: `f:${PATH}` })

  await ui.input({ key: `c:${PATH}#Q-1:0`, text: 'Yes, once, after a pause' })
  expect(texts.some(t => t.includes('Comment on Q-1'))).toBe(false)
  expect(toasts.join('\n')).toContain('the recipient is gone')
  const held = store[`pending:${PATH}`] as { owner: string; text: string }[]
  expect(held).toHaveLength(1)
  expect(held[0]?.owner).toBe('s-gone')
  expect(held[0]?.text).toContain('Yes, once, after a pause')
  // The foreign brief did not become this session's: no upkeep nudge names it.
  await $.prompt.submit({ text: 'carry on with my work', ...USER } as never)
  expect(contexts.at(-1)).toBe('')
})

test('a held reply shows under its question, and can be withdrawn or sent here by hand', async ($, on) => {
  const store: Record<string, unknown> = { [`author:${PATH}`]: 's-gone' }
  seedDisk(on, store)
  const texts: string[] = []
  on('prompt.submit', async (_$, e) => {
    texts.push(e.text)
    return { text: e.text, context: e.context }
  })
  on('session.send', async () => ({ isDelivered: false, reason: 'the recipient is gone' }))
  on('ui.toast', async () => ({ value: undefined }))
  await $.tool.call({ tool: 'Read', file_path: PATH })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: `f:${PATH}` })

  await ui.input({ key: `c:${PATH}#Q-1:0`, text: 'first answer' })
  await ui.input({ key: `c:${PATH}#Q-1:1`, text: 'second answer' })
  expect(await ui.find({ type: 'Text', text: /Waiting for session s-gone: first answer/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /Waiting for session s-gone: second answer/ })).toBeDefined()

  await ui.press({ key: `hw:${PATH}#Q-1:0` })
  expect(await ui.find({ type: 'Text', text: /Waiting for session s-gone: first answer/ })).toBeUndefined()
  expect((store[`pending:${PATH}`] as unknown[]).length).toBe(1)
  expect(texts.some(t => t.includes('first answer'))).toBe(false)

  await ui.press({ key: `hs:${PATH}#Q-1:0` })
  expect(store[`pending:${PATH}`]).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /Waiting for session/ })).toBeUndefined()
  const handed = texts.find(t => t.includes('second answer')) ?? ''
  expect(handed).toContain('Sent here by hand')
  expect(handed).toContain('s-gone')
})

test('a brief named after another session, with no writer on record, holds the reply for that session', async ($, on) => {
  const FOREIGN = `${DIR}/session-93849256.brief.json`
  FILES[FOREIGN] = { title: 'Foreign brief', decisions: [{ id: 'Q-1', title: 'Which risk tier', short: 'risk tier', status: 'open' }] }
  try {
    const store: Record<string, unknown> = {}
    seedDisk(on, store)
    const texts: string[] = []
    const sends: unknown[] = []
    on('prompt.submit', async (_$, e) => {
      texts.push(e.text)
      return { text: e.text, context: e.context }
    })
    on('session.send', async (_$, e) => {
      sends.push(e.to)
      return { isDelivered: true }
    })
    on('ui.toast', async () => ({ value: undefined }))
    await $.tool.call({ tool: 'Read', file_path: FOREIGN })
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    await ui.press({ key: `f:${FOREIGN}` })

    await ui.input({ key: `c:${FOREIGN}#Q-1:0`, text: 'cosmetic changes are medium' })
    expect(sends).toEqual([])
    expect(texts.some(t => t.includes('cosmetic changes are medium'))).toBe(false)
    const held = store[`pending:${FOREIGN}`] as { owner: string }[]
    expect(held?.[0]?.owner).toBe('session-93849256')
  } finally {
    delete FILES[FOREIGN]
  }
})

test('a held reply reaches its owner when that session starts, and leaves the queue', async ($, on) => {
  const store: Record<string, unknown> = {
    [`pending:${PATH}`]: [{ owner: 's-me', text: 'Comment on Q-1: held reply' }, { owner: 's-else', text: 'not mine' }],
  }
  seedDisk(on, store)
  const texts: string[] = []
  on('prompt.submit', async (_$, e) => {
    texts.push(e.text)
    return { text: e.text, context: e.context }
  })
  on('command.register', () => ({ value: { command: 'brief-sidebar' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  expect(texts.some(t => t.includes('held reply'))).toBe(true)
  expect(texts.some(t => t.includes('not mine'))).toBe(false)
  expect(store[`pending:${PATH}`]).toEqual([{ owner: 's-else', text: 'not mine' }])
})

test('above the terminal prompt the pane refuses loudly instead of drawing a dead brief', async ($, on) => {
  seedDisk(on)
  await $.tool.call({ tool: 'Edit', file_path: PATH, old_string: 'a', new_string: 'b' })

  const inline = await $.ui.mount({ ...PANE, props: { ...PANE.props, placement: 'inline' }, surface: 'terminal' })
  expect(await inline.find({ type: 'Text', text: /needs the fullscreen layout/ })).toBeDefined()
  expect(await inline.find({ type: 'Button', text: /Should the job retry/ })).toBeUndefined()
  await inline.unmount()

  const docked = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await docked.find({ type: 'Button', text: /Should the job retry/ })).toBeDefined()
  await docked.unmount()
})

test('closing a brief unloads it from the pane and the nudge; writing it again brings it back', async ($, on) => {
  seedDisk(on)
  const seen: string[] = []
  on('prompt.submit', async (_$, e) => {
    seen.push((e.context ?? []).join('\n'))
    return { text: e.text, context: e.context }
  })
  await $.tool.call({ tool: 'Edit', file_path: PATH, old_string: 'a', new_string: 'b' })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Button', text: 'Demo brief' })).toBeDefined()

  await ui.press({ key: 'k:demo' })
  expect(await ui.find({ type: 'Button', text: 'Demo brief' })).toBeUndefined()
  expect(await ui.find({ type: 'Button', text: 'Other brief' })).toBeDefined()
  await $.prompt.submit({ text: 'go on', ...USER } as never)
  expect(seen[0]).not.toContain(PATH)

  await $.tool.call({ tool: 'Edit', file_path: PATH, old_string: 'a', new_string: 'b' })
  expect(await ui.find({ type: 'Button', text: 'Demo brief' })).toBeDefined()
  await ui.unmount()
})

test('a closed brief stays closed through later turns that only name it', async ($, on) => {
  seedDisk(on)
  on('ui.open', async () => ({ value: { isPlaced: true } }))
  on('session.start', async (_$, e) => ({ cwd: (e as { cwd: string }).cwd }))
  on('turn.start', async () => ({ turnId: 't1' }))
  on('turn.complete', async () => ({ text: '' }))
  on('prompt.submit', async (_$, e) => ({ text: e.text, context: e.context }))
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true } as never)
  await $.tool.call({ tool: 'Edit', file_path: ELSEWHERE, old_string: 'a', new_string: 'b' })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Button', text: 'Coordinator brief' })).toBeDefined()

  await ui.press({ key: 'k:coord' })
  expect(await ui.find({ type: 'Button', text: 'Coordinator brief' })).toBeUndefined()

  await $.turn.start({ text: 'go', turnId: 't1' } as never)
  await $.tool.call({ tool: 'Bash', command: `cat ${ELSEWHERE}` } as never)
  await $.tool.call({ tool: 'Read', file_path: ELSEWHERE })
  await $.turn.complete({ reason: 'answer', turnId: 't1', answer: '' } as never)
  await $.prompt.submit({ text: 'go on', ...USER } as never)
  expect(await ui.find({ type: 'Button', text: 'Coordinator brief' })).toBeUndefined()
  await ui.unmount()
})

test('a brief closed in an earlier session stays off a new session\'s pane', async ($, on) => {
  seedDisk(on, { closed: ['demo'] })
  // What every new session does with the skill's example brief: read it.
  await $.tool.call({ tool: 'Read', file_path: PATH })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Button', text: 'Other brief' })).toBeDefined()
  expect(await ui.find({ type: 'Button', text: 'Demo brief' })).toBeUndefined()
  await ui.unmount()
})

test('briefs on the list brief.mjs keeps show without the session naming them; a spec brief is named for its spec', async ($, on) => {
  const SPEC = '/home/x/code/app/docs/specs/298-model-spend/brief/brief.json'
  const LIST = `${DIR}/.paths`
  FILES[SPEC] = { title: 'Model spend', decisions: [{ id: 'Q-1', title: 'Cap the spend?', short: 'spend cap', status: 'open' }] }
  FILES[LIST] = `${ELSEWHERE}\n${SPEC}\n`
  try {
    seedDisk(on)
    // A read of an unrelated brief, so the pane loads; neither listed brief is named anywhere.
    await $.tool.call({ tool: 'Read', file_path: PATH })
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    expect(await ui.find({ type: 'Button', text: 'Coordinator brief' })).toBeDefined()
    expect(await ui.find({ type: 'Button', text: 'Model spend' })).toBeDefined()

    await ui.press({ key: `f:${SPEC}` })
    expect(await ui.find({ type: 'Button', key: 'k:298-model-spend' })).toBeDefined()
    await ui.unmount()
  } finally {
    delete FILES[SPEC]
    delete FILES[LIST]
  }
})

test('a retired brief is not listed', async ($, on) => {
  const RETIRED = `${DIR}/finished.brief.json`
  FILES[RETIRED] = {
    title: 'Finished brief',
    retired: '2026-12-22T06:51Z',
    decisions: [{ id: 'Q-3', title: 'A question long gone', short: 'long gone', status: 'open' }],
  }
  try {
    seedDisk(on)
    await $.tool.call({ tool: 'Edit', file_path: PATH, old_string: 'a', new_string: 'b' })
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    expect(await ui.find({ type: 'Button', key: `f:${OTHER}` })).toBeDefined()
    expect(await ui.find({ type: 'Button', key: `f:${RETIRED}` })).toBeUndefined()
    await ui.unmount()
  } finally {
    delete FILES[RETIRED]
  }
})
