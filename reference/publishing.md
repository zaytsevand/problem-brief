# Publishing, the Inbox relay, comments, the chat summary, the question variant

## Publishing

1. Render from the JSON, then publish with the `Artifact` tool (load `artifact-design`
   first, as that tool requires). Pass every archify diagram in `files`.
2. **Hand the link back** with the update summary: through the Inbox relay (below) when the
   session has a `plannotator_inbox` tool, else in chat. The operator reads on mobile and
   cannot see tool output; a brief published but not linked was not delivered.
3. **Update in place.** Republish to the same URL (`url:`, or the same local path within one
   session). No second page per subject. Without the URL, `action: "list"` first.
4. **Read comments before republishing** (`ArtifactComments`, `action: "read"`), fold them
   in, resolve only the threads you addressed.

## The Inbox relay (Plannotator)

When the session has a `plannotator_inbox` tool (`mcp__plannotator__plannotator_inbox`,
loaded through tool search), the Plannotator Inbox is how the brief talks to the operator.
The brief's output does not change: the JSON, the validate and render steps, the published
page and the computed summary all stay as they are. Only the delivery moves:

| Was | Now |
|---|---|
| Summary + link in chat | `send_message` into the brief's thread; chat gets one line and the thread's `url` |
| `AskUserQuestion`, the bare `/problem-brief` walk | `:::question` cards in that thread; no blocking dialog |
| Answers in chat or page comments | Still recorded; Inbox answers are recorded the same way |

**One thread per brief.** Its subject is the brief's `title`. Before writing to it, find it:
`read_thread` with no id, matched on subject. Found → `reply_to` its id; none → a new thread.

**Each publish sends one message:**

- `body`: the computed summary as it stands, the page link, then one `:::question` block per
  `open` entry not already open in the thread (`read_thread` lists those). Goal blockers
  first, at most eight per message; the rest are named in one line and wait for the next.
- `attachments`: the brief's JSON path, so the operator can open the record beside it.
- `supersedes`: every question still open in the thread whose entry is no longer `open`
  (ruled in chat, a comment or another reply, or superseded), so no card asks what is
  already answered.

**An entry as a card.** Same content rules as the question variant below, in the Inbox's
own shape:

```markdown
:::question
<the decision asked, plain words, ending in ?> (Q-3)

<problem, one sentence>. <why it matters, one or two sentences>. Evidence: <file:line or run, one item>.

- [ ] <option label> — <what it does>; <cost.work>; <Reversible | Cannot be undone>
- [ ] <option label> — …

Recommended: <the recommended option's label>
Stopped: <why>   ← only on a goal blocker that halts the work this turn
:::
```

The `(Q-n)` at the end of the first line maps the answer back to the entry. Choices keep
their natural order, not the brief's recommended-first order, and no label says
`(Recommended)`: the `Recommended:` line marks it. A visual entry carries its screenshot in
the block (`![alt](path)`).

**When an answer comes back** (the reply arrives in the session by itself, or in
`read_thread`): it is a ruling like any other. Run "When the operator answers" in `SKILL.md`
in the same turn, with `--source "inbox, <date>, <thread url>"`. An answer written in
the reply's words, not on the card, also gets `answered_in_reply` on the next send. Then
validate, render, republish, and send the summary into the thread.

**Chat and comments still count.** An answer given in chat or in a page comment is recorded
as before; the next Inbox send supersedes its card. A question the operator raised in chat
that needs no picture is answered in chat. A decision already sent to the Inbox is never
also asked in chat with `AskUserQuestion`: say in chat that it waits there, with the link.

**No `plannotator_inbox` tool**: everything below applies unchanged.

## A comment is a ruling until proven otherwise

A comment sent to Claude is auto-answered before the session sees it; the wake-up names the
page and thread, not the comment. The automatic reply is not a record. Read the thread,
record what it rules in the JSON (entry `decision`, or a ruling with the thread as
`source`), republish, then resolve. A thread with nothing to record:

```bash
node ~/.claude/skills/problem-brief/bin/brief-comments.mjs --no-ruling <page link> <thread id> "<why>"
```

A comment about how to work in general → `feedback` memory; mark the thread `--no-ruling`
naming the memory.

## The chat summary

Computed, not written. With hooks installed, `brief-delta.mjs` runs on every publish and
hands you the summary: post it as it stands, plus the link and the JSON path. Without the
hook:

```bash
node ~/.claude/skills/problem-brief/bin/brief-delta.mjs previous.json brief.json
node ~/.claude/skills/problem-brief/bin/brief-delta.mjs previous-page.html brief.json
```

A hand-written one must match its shape:

- ≤400 words, bullets, state delta only: `Q-2: open → decided (name the fifth failure)`,
  `Q-6 raised: one plain line`, `R-4 recorded: one plain line`.
- No problem statements, evidence or options — the link carries those.
- Close with `Blocks the goal: …` and `Escalated, not blocking: …` (ids with short labels;
  `nothing` when so).
- First publish: counts per state plus those two lines. Nothing moved: one line, no republish.
- End with the JSON path.

## Freshness

Every republish is re-derived from the current code, branch and run — never from a snapshot,
an earlier draft or an hour-old subagent report. Re-check every factual claim (does the
path exist, is the count right). Stale text surviving a rebuild is this format's most
common correction.

## The question variant (`AskUserQuestion`)

With the Inbox relay, `:::question` cards replace it, and the rest of this section is the
fallback. It stops everything; use it only when the work cannot continue without the answer now,
never to deliver questions the page could hold. When the operator asks for it instead of a
page: same content rules (plain English, problem first, grouped by root cause, recommended
option first labelled `(Recommended)`), same state check and search first. Ask only
`blocks-goal` entries; list `escalated` ones in the message. The exception is the walk a bare
`/problem-brief` starts (`SKILL.md`): it asks every `open` entry, goal blockers first.

Batch: one call holds up to four questions, one per entry, so ask four entries at a time,
not one. Record each answer from a call with its `brief.mjs` command (`decide`, `rule`,
`complete`) as soon as the call returns; validate, render, publish and post the chat summary
once, after the last call, not after each answer.

The operator may see only the dialog, so each question carries the whole entry, not a
digest of it. Map the entry onto the fields; every part lands somewhere:

| Field | Carries |
|---|---|
| `header` | The entry id, `Q-3`. |
| `question` | a. Problem, b. explanation, c. evidence (with file:line), then the decision asked, ending in `?`. |
| option `label` | The option's name, 1–5 words; the first is the recommendation, `(Recommended)`. |
| option `description` | What the option does, `cost.work`, `cost.forecloses`, and `Reversible` / `Cannot be undone`. |
| option `preview` | d. How it works today and what this option changes: the diff, config or diagram. |

Each fact appears once. The question never lists the options, and a description never
restates its label or the question. More than four options: ask the first four, name the
rest in the question. Read each answer back: a selected option, by restating its first
line; a free-text answer (`Other`, notes), in your own words, so a misreading shows.
