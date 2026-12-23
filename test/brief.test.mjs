// Run with: node --test test/*.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { validateBrief } from "../bin/validate-brief.mjs";
import { snapshotFile } from "../bin/brief-context.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const EXAMPLE = join(ROOT, "examples", "example.brief.json");
const example = () => JSON.parse(readFileSync(EXAMPLE, "utf8"));

const T = "2026-09-15T10:00Z";
const option = { id: "a", label: "Do it", recommended: true, reversible: true, summary: "Deduplicate on the invoice number before posting.", cost: { work: "One check before posting, and a test for it." } };
const entry = (id, extra = {}) => ({
  id, created: T, updated: T, title: `Entry ${id}`,
  problem: "The importer posts invoices twice when retried.", brief: "Duplicate postings reach the ledger and have to be reversed by hand, which nobody notices for days.",
  evidence: [{ kind: "code", ref: "a.py:1", note: "Shows it." }],
  unwound: { now: "A retry re-runs the whole import.", noDiagram: "One step repeats; nothing to draw." },
  solutions: [option], ...extra,
});
const brief = (decisions, extra = {}) => ({
  title: "Test brief", subject: "A brief used by the tests.", created: T, updated: T,
  goal: "Ship the importer.", decisions, ...extra,
});
const messages = (b) => {
  const r = validateBrief(b);
  return { ok: r.ok, errors: r.errors.map((e) => `${e.path} ${e.message}`), warnings: r.warnings.map((e) => `${e.path} ${e.message}`) };
};

function render(b) {
  const dir = mkdtempSync(join(tmpdir(), "brief-"));
  const src = join(dir, "b.json"), out = join(dir, "b.html");
  writeFileSync(src, JSON.stringify(b));
  execFileSync("node", [join(ROOT, "bin", "render-brief.mjs"), src, out], { stdio: "pipe" });
  return readFileSync(out, "utf8");
}

/* ── issue #5: bearing on the goal ─────────────────────────────────────── */

test("the bundled example is valid", () => {
  const r = messages(example());
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.warnings, []);
});

test("a goal with one blocker and two escalated entries validates", () => {
  const b = brief([
    entry("Q-1", { bearing: "blocks-goal", bearingReason: "The importer cannot post without it." }),
    entry("Q-2", { bearing: "escalated", bearingReason: "Only affects the export, not the import." }),
    entry("Q-3", { bearing: "escalated", bearingReason: "A housekeeping question." }),
  ]);
  assert.deepEqual(messages(b).errors, []);
});

test("an open entry with no bearing is refused", () => {
  const r = messages(brief([entry("Q-1")]));
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((m) => m.includes("Q-1") && m.includes("bearing")), r.errors.join("\n"));
});

test("a ruled entry not yet carried out needs a bearing too", () => {
  const r = messages(brief([entry("Q-1", { status: "decided", decision: { chose: "a", date: "2026-09-15" } })]));
  assert.ok(r.errors.some((m) => m.includes("Q-1") && m.includes("bearing")), r.errors.join("\n"));
});

test("a bearing with no reason is refused", () => {
  for (const bearing of ["blocks-goal", "escalated"]) {
    const r = messages(brief([entry("Q-1", { bearing })]));
    assert.ok(r.errors.some((m) => m.includes("bearingReason")), `${bearing}: ${r.errors.join("\n")}`);
  }
});

test("a blocker on a brief with no goal is refused", () => {
  const b = brief([entry("Q-1", { bearing: "blocks-goal", bearingReason: "Needed." })]);
  delete b.goal;
  assert.ok(messages(b).errors.some((m) => m.includes("goal")));
});

test("a closed entry does not need a bearing", () => {
  const b = brief([entry("Q-1", { status: "superseded" })]);
  assert.deepEqual(messages(b).errors, []);
});

test("the page opens on the blockers, and escalated entries have their own filter", () => {
  const html = render(brief([
    entry("Q-1", { bearing: "blocks-goal", bearingReason: "Needed to post." }),
    entry("Q-2", { bearing: "escalated", bearingReason: "Export only." }),
    entry("Q-3", { bearing: "escalated", bearingReason: "Housekeeping." }),
  ]));
  assert.match(html, /data-filter="blocks"[^>]*>\s*<span class="chip-n">1<\/span> block the goal/);
  assert.match(html, /data-filter="escalated"[^>]*>\s*<span class="chip-n">2<\/span> escalated, not blocking/);
  assert.match(html, /id="Q-1" data-state="blocks"/);
  assert.match(html, /id="Q-2" data-state="escalated"/);
  assert.match(html, /apply\(saved \|\| DEFAULT_FILTER/);
  assert.match(html, /var DEFAULT_FILTER = 'blocks'/);
  assert.match(html, /class="goal"[^]*Ship the importer\./);
  assert.match(html, /<p class="bearing">Export only\.<\/p>/);
});

test("an entry card names its bearing once, in the header", () => {
  const html = render(brief([
    entry("Q-1", { bearing: "escalated", bearingReason: "Export only." }),
    entry("Q-2", { status: "decided", decision: { chose: "a", date: "2026-09-15" },
      bearing: "blocks-goal", bearingReason: "Needed to post." }),
  ]));
  const card = (id) => html.match(new RegExp(`<section class="entry[^"]*" id="${id}"[^]*?</header>([^]*?)(?=<section class="entry|$)`));
  const [q1, q1body] = [card("Q-1")[0], card("Q-1")[1]];
  assert.equal(q1.split("Escalated, not blocking").length - 1, 1, q1);
  assert.doesNotMatch(q1body, /Escalated, not blocking/);
  // A ruled entry's state chip says "Outstanding work", so its bearing joins it in the header.
  const [q2, q2body] = [card("Q-2")[0], card("Q-2")[1]];
  assert.match(q2.split("</header>")[0], /Outstanding work<\/span>[^]*Blocks the goal/);
  assert.doesNotMatch(q2body, /Blocks the goal/);
  assert.match(q2body, /<p class="bearing">Needed to post\.<\/p>/);
});

/* ── the header: stamps only, structured summary ───────────────────────── */

test("the grey line carries the two stamps and nothing else", () => {
  const html = render(brief([entry("Q-1", { bearing: "escalated", bearingReason: "Later." })], {
    created: "2026-09-11T12:29Z", updated: T, source: "the nine-advisor review",
  }));
  const line = html.match(/<p class="provenance">([^]*?)<\/p>/)[1];
  assert.ok(line.includes("written") && line.includes("updated"), line);
  assert.ok(!line.includes("nine-advisor"), "source must not share the stamp line");
  assert.ok(!line.includes("re-checked"), line);
});

test("generated is retired: its re-check moves updated instead", () => {
  const r = messages(brief([entry("Q-1", { bearing: "escalated", bearingReason: "Later." })], { generated: "2026-09-15" }));
  assert.ok(r.warnings.some((m) => m.includes("generated")), r.warnings.join("\n"));
});

test("the summary renders as lists: what changed, and what waits on the reader", () => {
  const html = render(brief([
    entry("Q-1", { short: "posting to the ledger", bearing: "blocks-goal", bearingReason: "Needed to post." }),
    entry("Q-2", { short: "export format", bearing: "escalated", bearingReason: "Export only." }),
  ], {
    changes: [{ kind: "raised", text: "Q-1 raised." }, { kind: "changed", text: "Q-2: open → decided, then reopened." }],
    background: "Nine reviewers read the code on 11 September.",
    source: "the nine-advisor review",
  }));
  const top = html.match(/<aside class="side"[^>]*>([^]*?)<\/aside>/)[1];
  assert.match(top, /<h2>Since the last version<\/h2><div class="tr">/);
  assert.match(top, /<h2>Waiting on you<\/h2>/);
  // Issue #9: what asks the reader to act comes before the history.
  assert.ok(top.indexOf("<h2>Waiting on you</h2>") < top.indexOf("<h2>Since the last version</h2>"));
  assert.ok(top.indexOf("<h2>Since the last version</h2>") < top.indexOf('class="background"'));
  assert.match(top, /Blocks the goal[^]*href="#Q-1"[^]*posting to the ledger/);
  assert.match(top, /Escalated, not blocking[^]*href="#Q-2"[^]*export format/);
  assert.match(top, /<details class="background"><summary>Background<\/summary>[^]*nine-advisor review/);
});

test("entry ids in prose become links carrying their short label", () => {
  const html = render(brief([
    entry("Q-1", { short: "posting to the ledger", bearing: "blocks-goal", bearingReason: "Needed." }),
    entry("Q-2", { bearing: "escalated", bearingReason: "See Q-1 first." }),
  ]));
  assert.match(html, /See <a class="qref" href="#Q-1"[^>]*>Q-1 \(posting to the ledger\)<\/a> first\./);
});

test("a cited id that does not exist is flagged", () => {
  const b = brief([entry("Q-1", { bearing: "escalated", bearingReason: "Depends on Q-9." })]);
  assert.ok(messages(b).warnings.some((m) => m.includes("Q-9")));
});

test("a paragraph followed by a list renders both", () => {
  const html = render(brief([entry("Q-1", {
    bearing: "escalated", bearingReason: "Later.",
    brief: "Three things break when it happens:\n- the import\n- the export\n- the report",
  })]));
  assert.match(html, /<p>Three things break when it happens:<\/p><ul><li>the import<\/li><li>the export<\/li><li>the report<\/li><\/ul>/);
});

test("with a goal and no blocker, the page says nothing blocks it", () => {
  const html = render(brief([entry("Q-1", { bearing: "escalated", bearingReason: "Export only." })]));
  const top = html.match(/<aside class="side"[^>]*>([^]*?)<\/aside>/)[1];
  assert.match(top, /Nothing blocks the goal\./);
  assert.match(html, /var DEFAULT_FILTER = 'escalated'/);
});

test("done work items leave the outstanding list, so the list agrees with the counter", () => {
  const b = brief([entry("Q-1", { bearing: "escalated", bearingReason: "Export only." })], { outstanding: [
    { summary: "Write the retry test.", state: "not-started", created: T, updated: T },
    { summary: "Rename the column.", state: "done", created: T, updated: T },
  ] });
  const html = render(b);
  const open = html.match(/<h2>Outstanding work<\/h2>[\s\S]*?<\/section>/)[0];
  assert.match(open, /Write the retry test\./);
  assert.doesNotMatch(open, /Rename the column\./);
  assert.match(html, /<h2>Work done <span class="fold-n">1<\/span><\/h2>[\s\S]*?Rename the column\./);
  const allDone = render(brief([entry("Q-1", { bearing: "escalated", bearingReason: "Export only." })],
    { outstanding: [{ summary: "Rename the column.", state: "done", created: T, updated: T }] }));
  assert.doesNotMatch(allDone, /<h2>Outstanding work<\/h2>/);
  assert.match(allDone, /<h2>Work done <span class="fold-n">1<\/span><\/h2>/);
});

test("ruled-but-not-carried-out entries are outstanding work, under one filter", () => {
  const b = brief([
    entry("Q-1", { bearing: "escalated", bearingReason: "Export only." }),
    entry("Q-2", { status: "decided", decision: { chose: "a", date: "2026-09-15" },
      bearing: "blocks-goal", bearingReason: "Posting needs it." }),
  ], { outstanding: [
    { summary: "Write the retry test.", state: "not-started", created: T, updated: T },
    { summary: "Rename the column.", state: "done", created: T, updated: T },
  ] });
  const html = render(b);
  assert.doesNotMatch(html, /data-filter="decided"/);
  assert.match(html, /data-filter="outstanding"[^>]*>\s*<span class="chip-n">2<\/span> outstanding work/);
  assert.match(html, /id="Q-2" data-state="decided"/);
  assert.match(html, /<span class="chip chip-decided chip-static">Outstanding work<\/span>/);
  assert.doesNotMatch(html, /On the goal's path:/);
});

test("a superseded entry reads as retracted", () => {
  const html = render(brief([
    entry("Q-1", { bearing: "escalated", bearingReason: "Export only." }),
    entry("Q-2", { status: "superseded" }),
  ]));
  assert.match(html, /data-filter="superseded"[^>]*>\s*<span class="chip-n">1<\/span> retracted/);
  assert.match(html, /<span class="chip chip-superseded chip-static">Retracted<\/span>/);
  assert.doesNotMatch(html, /no longer live/i);
});

/* ── changes: typed transitions, grouped and marked ────────────────────── */

test("changes are grouped by transition: changed, then closings, notes last", () => {
  const html = render(brief([
    entry("Q-1", { bearing: "escalated", bearingReason: "Export only." }),
  ], { changes: [
    { kind: "retracted", text: "Q-1 was overtaken." },
    "Most work is on local branches.",
    { kind: "completed", text: "The retry test landed." },
    { kind: "changed", text: "Q-1: open → decided." },
    { kind: "raised", text: "Q-1 raised." },
  ] }));
  const since = html.match(/<h2>Since the last version<\/h2>([^]*?)<\/section>/)[1];
  const order = [...since.matchAll(/data-kind="(\w+)"/g)].map((m) => m[1]);
  assert.deepEqual(order, ["changed", "completed", "retracted", "note"]);
  assert.match(since, /^<div class="tr"><div class="tr-group" data-bearing="escalated">[^]*?class="tr-icon tr-raised"/);
  for (const k of ["changed", "completed", "retracted"]) {
    assert.match(since, new RegExp(`data-kind="${k}"[^]*?<svg[^>]*class="tr-icon tr-${k}"`));
  }
  assert.match(since, /<h3[^>]*>Changed<span class="tr-n">1<\/span><\/h3>/);
  assert.match(since, /<h3[^>]*>Done<span class="tr-n">1<\/span><\/h3>/);
  assert.match(since, /<h3[^>]*>Retracted<span class="tr-n">1<\/span><\/h3>/);
});

test("an unknown transition kind is refused", () => {
  const r = messages(brief([entry("Q-1", { bearing: "escalated", bearingReason: "Export only." })],
    { changes: [{ kind: "moved", text: "Q-1 moved somewhere." }] }));
  assert.ok(r.errors.some((m) => m.includes("changes")), r.errors.join("\n"));
});

test("an untyped change is allowed but flagged", () => {
  const r = messages(brief([entry("Q-1", { bearing: "escalated", bearingReason: "Export only." })],
    { changes: ["Q-1 raised."] }));
  assert.equal(r.ok, true);
  assert.ok(r.warnings.some((m) => m.includes("changes[0]")), r.warnings.join("\n"));
});

test("a deliberate note is quiet and shown with the notes", () => {
  const b = brief([entry("Q-1", { short: "ledger posting", bearing: "escalated", bearingReason: "Export only." })],
    { changes: [{ kind: "note", text: "Everything is on local branches." }, { kind: "raised", text: "Q-1 raised." }] });
  assert.deepEqual(messages(b).warnings, []);
  const since = render(b).match(/<h2>Since the last version<\/h2>([^]*?)<\/section>/)[1];
  assert.deepEqual([...since.matchAll(/data-kind="(\w+)"/g)].map((m) => m[1]), ["note"]);
  assert.ok(since.indexOf('data-bearing="other"') < since.indexOf('data-kind="note"'));
});

/* ── new additions pinned to the top ───────────────────────────────────── */

test("new additions lead the one change section, blockers first, then escalated, then other", () => {
  const html = render(brief([
    entry("Q-1", { short: "ledger posting", bearing: "escalated", bearingReason: "Export only." }),
    entry("Q-2", { short: "duplicate invoices", bearing: "blocks-goal", bearingReason: "Posting needs it." }),
    entry("Q-3", { status: "complete", resolution: { date: "2026-09-15", note: "Fixed in the importer." } }),
  ], { changes: [
    { kind: "completed", text: "Q-3 is done." },
    { kind: "raised", text: "Names can reach the logs.", id: "Q-1" },
    { kind: "raised", text: "New work: write the retry test." },
    { kind: "raised", text: "Q-2 raised: invoices post twice." },
  ] }));
  const top = html.match(/<div class="context">([^]*?)<\/aside>/)[1];
  // Issue #9: one heading for the period, the new items pinned first inside it.
  assert.doesNotMatch(top, /New since the last version/);
  assert.equal([...top.matchAll(/<h2>Since the last version<\/h2>/g)].length, 1);
  const since = top.match(/<h2>Since the last version<\/h2>([^]*?)<\/section>/)[1];
  const groups = [...since.matchAll(/data-(bearing|kind)="([\w-]+)"/g)].map((m) => m[2]);
  assert.deepEqual(groups, ["blocks-goal", "escalated", "other", "completed"]);
  assert.match(since, /data-bearing="blocks-goal"[^]*Q-2[^]*data-bearing="escalated"[^]*Names can reach the logs[^]*data-bearing="other"[^]*retry test/);
  assert.match(since, /<h3[^>]*>New, blocking the goal<span class="tr-n">1<\/span><\/h3>/);
  assert.doesNotMatch(since, /data-kind="raised"/);
});

test("a raised change pointing at an unknown id is refused", () => {
  const r = messages(brief([entry("Q-1", { bearing: "escalated", bearingReason: "Export only." })],
    { changes: [{ kind: "raised", text: "Something new.", id: "Q-9" }] }));
  assert.ok(r.errors.some((m) => m.includes("Q-9")), r.errors.join("\n"));
});

/* ── done, with amendments to the ruling ───────────────────────────────── */

const ruled = { status: "complete", decision: { chose: "a", date: "2026-09-14" } };
const amendment = { ruled: "Deduplicate on the invoice number.", done: "Deduplicated on supplier and invoice number together.", why: "Two suppliers reuse invoice numbers." };

test("a completed entry can record amendments to its ruling, and they validate", () => {
  const b = brief([entry("Q-1", { ...ruled, resolution: { date: "2026-09-15", note: "Landed with a test.", amendments: [amendment] } })]);
  assert.deepEqual(messages(b).errors, []);
});

test("an amendment without its reason is refused", () => {
  const { why, ...noWhy } = amendment;
  const b = brief([entry("Q-1", { ...ruled, resolution: { date: "2026-09-15", note: "Landed.", amendments: [noWhy] } })]);
  assert.ok(messages(b).errors.some((m) => m.includes("why")), messages(b).errors.join("\n"));
});

test("the old free-text differs still works but asks to become an amendment", () => {
  const b = brief([entry("Q-1", { ...ruled, resolution: { date: "2026-09-15", note: "Landed.", differs: "Keyed on supplier too." } })]);
  const r = messages(b);
  assert.equal(r.ok, true);
  assert.ok(r.warnings.some((m) => m.includes("differs")), r.warnings.join("\n"));
});

test("an amended entry says so on its chip and inside the entry", () => {
  const html = render(brief([entry("Q-1", { ...ruled, resolution: { date: "2026-09-15", note: "Landed.", amendments: [amendment] } })]));
  assert.match(html, /<span class="chip chip-complete chip-amended chip-static">Complete · amended<\/span>/);
  const box = html.match(/<div class="amended">([^]*?)<\/div><\/div>/)?.[0] ?? "";
  assert.match(box, /Amended while carried out/);
  assert.match(box, /Ruled[^]*Deduplicate on the invoice number\./);
  assert.match(box, /Done instead[^]*supplier and invoice number together/);
  assert.match(box, /Why[^]*reuse invoice numbers/);
});

test("in the summary, a done item for an amended entry is marked and listed first", () => {
  const html = render(brief([
    entry("Q-1", { status: "complete", resolution: { date: "2026-09-15", note: "Landed as ruled." } }),
    entry("Q-2", { ...ruled, resolution: { date: "2026-09-15", note: "Landed.", amendments: [amendment] } }),
  ], { changes: [
    { kind: "completed", text: "Q-1 is done." },
    { kind: "completed", text: "Q-2 is done." },
  ] }));
  const done = html.match(/data-kind="completed"([^]*?)<\/div>/)[1];
  assert.match(done, /<li class="amended-item">[^]*tr-amended[^]*Q-2[^]*<span class="tag tag-amended">amended<\/span>[^]*<li>[^]*Q-1/);
});

test("an id cited twice in one passage carries its label only the first time", () => {
  const html = render(brief([
    entry("Q-1", { short: "ledger posting", bearing: "escalated", bearingReason: "Q-1 first, then Q-1 again." }),
  ]));
  assert.match(html, /Q-1 \(ledger posting\)<\/a> first, then <a class="qref" href="#Q-1"[^>]*>Q-1<\/a> again/);
});

test("an old differs note is shown as a remark, not as an amendment", () => {
  const html = render(brief([entry("Q-1", { ...ruled, resolution: { date: "2026-09-15", note: "Landed.", differs: "The comparison was not reported." } })]));
  assert.match(html, /Landed differently:<\/strong> The comparison was not reported\./);
  assert.doesNotMatch(html, /class="chip chip-complete chip-amended/);
});

test("a sentence that strings three or more entry ids together is flagged as a list", () => {
  const b = brief([
    entry("Q-1", { bearing: "escalated", bearingReason: "Export only." }),
    entry("Q-2", { bearing: "escalated", bearingReason: "Export only." }),
    entry("Q-3", { bearing: "escalated", bearingReason: "Export only." }),
  ], { context: "Three questions came in (Q-1, Q-2 and Q-3), all about the export." });
  const r = messages(b);
  assert.ok(r.warnings.some((m) => m.startsWith("context") && m.includes("list")), r.warnings.join("\n"));
  const ok = messages(brief([entry("Q-1", { bearing: "escalated", bearingReason: "See Q-1 and nothing else." })]));
  assert.ok(!ok.warnings.some((m) => m.includes("list")));
});

/* ── issue #8: earlier versions' change notes are kept ─────────────────── */

const V1 = "2026-09-13T09:00Z", V2 = "2026-09-14T09:00Z";
const withHistory = (extra = {}) => brief([
  entry("Q-1", { short: "ledger posting", bearing: "escalated", bearingReason: "Export only." }),
], {
  created: V1,
  changes: [{ kind: "changed", text: "Q-1: open → decided." }],
  history: [
    { version: V1, changes: [{ kind: "raised", text: "Q-1 raised.", id: "Q-1" }] },
    { version: V2, changes: [{ kind: "note", text: "Second pass over the importer." }] },
  ],
  ...extra,
});

test("earlier versions' change notes validate in history", () => {
  const r = messages(withHistory());
  assert.equal(r.ok, true, r.errors.join("\n"));
  assert.deepEqual(r.warnings, []);
});

test("history is checked like changes: kinds, ids, and its own stamps", () => {
  const bad = messages(withHistory({ history: [
    { version: V1, changes: [{ kind: "moved", text: "Q-1 moved." }] },
    { version: V2, changes: [{ kind: "raised", text: "Something new.", id: "Q-9" }] },
    { version: "2026-09-16T09:00Z", changes: [{ kind: "note", text: "From the future." }] },
    { version: V2, changes: [{ kind: "note", text: "Same stamp twice." }] },
  ] }));
  assert.equal(bad.ok, false);
  const has = (s) => assert.ok(bad.errors.some((m) => m.includes(s)), `${s}\n${bad.errors.join("\n")}`);
  has("history[0].changes[0]");
  has("Q-9");
  has("history[2]");
  has("history[3]");
  assert.equal(messages(withHistory({ history: [{ version: V1, changes: [] }] })).ok, false);
});

test("a brief without history renders no version switch", () => {
  const html = render(brief([entry("Q-1", { bearing: "escalated", bearingReason: "Export only." })],
    { changes: [{ kind: "changed", text: "Q-1: open → decided." }] }));
  assert.doesNotMatch(html, /data-changes-view/);
  assert.doesNotMatch(html, /class="version"/);
});

test("earlier versions render newest first under a latest / all switch, all in the document", () => {
  const html = render(withHistory());
  const since = html.match(/<section class="changes">([^]*?)<\/section>/)[1];
  assert.match(since, /<button[^>]*data-changes-view="latest"[^>]*aria-pressed="true"/);
  assert.match(since, /<button[^>]*data-changes-view="all"/);
  // Nothing is hidden in the markup, so a page with no scripting shows every version.
  const versions = [...since.matchAll(/<details class="version"( open)? data-version="([^"]+)"/g)];
  assert.deepEqual(versions.map((m) => m[2]), [V2, V1]);
  assert.deepEqual(versions.map((m) => Boolean(m[1])), [true, false], "only the newest earlier version starts open");
  assert.doesNotMatch(since, /<details class="version"[^>]*hidden/);
  assert.match(since, /data-version="2026-09-14T09:00Z"[^]*Second pass over the importer/);
  assert.match(since, /data-version="2026-09-13T09:00Z"[^]*<h3 class="tr-head">New<span class="tr-n">1<\/span>[^]*Q-1/);
  // The current version's notes still come first and are not inside a version block.
  assert.ok(since.indexOf("Q-1</a>: open → decided") < since.indexOf('class="version"'));
  assert.match(html, /problem-brief-changes/);
});

test("SKILL.md tells a refresh to move changes into history, never overwrite them", () => {
  const skill = readFileSync(join(ROOT, "SKILL.md"), "utf8");
  assert.match(skill, /`history`/);
  assert.match(skill, /move[^.]*`changes`[^.]*into `history`/i);
});

/* ── carried over from PR #4 ───────────────────────────────────────────── */

test("an entry with no short label is cited with a label cut from its title", () => {
  const html = render(brief([
    entry("Q-1", { title: "The importer posts invoices twice when the network drops mid-batch",
      bearing: "escalated", bearingReason: "Export only." }),
    entry("Q-2", { bearing: "escalated", bearingReason: "Depends on Q-1." }),
  ]));
  assert.match(html, /<a class="qref" href="#Q-1"[^>]*>Q-1 \(the importer posts invoices twice…\)<\/a>/);
});

test("a cited entry with no short label is flagged, with a suggestion", () => {
  const b = brief([
    entry("Q-1", { title: "Duplicate invoices reach the ledger", bearing: "escalated", bearingReason: "Export only." }),
    entry("Q-2", { short: "retry test", bearing: "escalated", bearingReason: "Depends on Q-1." }),
  ]);
  const r = messages(b);
  assert.ok(r.warnings.some((m) => m.includes("(Q-1)") && m.includes('no "short"')), r.warnings.join("\n"));
  const hint = validateBrief(b).warnings.find((w) => w.path.includes("(Q-1)")).hint;
  assert.match(hint, /"short": "duplicate invoices reach the ledger"/);
  assert.ok(!r.warnings.some((m) => m.includes("(Q-2)") && m.includes("no \"short\"")), r.warnings.join("\n"));
});

test("a short label longer than five words is flagged", () => {
  const r = messages(brief([entry("Q-1", { short: "a label that is far too long", bearing: "escalated", bearingReason: "Later." })]));
  assert.ok(r.warnings.some((m) => m.includes("short") && m.includes("five words")), r.warnings.join("\n"));
});

test("the validator CLI runs from a path with a space in it", () => {
  const dir = join(mkdtempSync(join(tmpdir(), "brief ")), "with space");
  mkdirSync(join(dir, "bin"), { recursive: true });
  mkdirSync(join(dir, "schema"));
  cpSync(join(ROOT, "bin", "validate-brief.mjs"), join(dir, "bin", "validate-brief.mjs"));
  cpSync(join(ROOT, "schema", "problem-brief.schema.json"), join(dir, "schema", "problem-brief.schema.json"));
  const out = execFileSync("node", [join(dir, "bin", "validate-brief.mjs"), EXAMPLE], { encoding: "utf8" });
  assert.match(out, /is a valid problem brief/);
});

/* ── answered questions stay answered ──────────────────────────────────── */

const ruling = (id, extra = {}) => ({
  id, created: T, updated: T, source: "chat, 2026-09-15",
  about: "Should retried invoices be deduplicated before posting?",
  said: "Yes. Deduplicate on the invoice number, always.", ...extra,
});
const live = { bearing: "blocks-goal", bearingReason: "Posting is the goal." };
const distinct = (id, title, problem) => entry(id, { ...live, title, problem });

test("standing rulings validate, and a replaced one must name what replaced it", () => {
  assert.equal(messages(brief([entry("Q-1", live)], { rulings: [ruling("R-1")] })).ok, true);
  const r = messages(brief([entry("Q-1", live)], { rulings: [ruling("R-1", { status: "replaced" })] }));
  assert.ok(r.errors.some((m) => m.includes('missing "replacedBy"')));
});

test("a ruling pointing at another but still active is refused", () => {
  const r = messages(brief([entry("Q-1", live)], {
    rulings: [ruling("R-1", { replacedBy: "R-2" }), ruling("R-2", { about: "Something else entirely, about currencies." })],
  }));
  assert.ok(r.errors.some((m) => m.includes("still marked active")));
});

test("ruling ids are unique, and a ruling cited as evidence must exist", () => {
  const r = messages(brief([entry("Q-1", { ...live, evidence: [{ kind: "ruling", ref: "R-9", note: "The operator said so." }] })],
    { rulings: [ruling("R-1"), ruling("R-1")] }));
  assert.ok(r.errors.some((m) => m.includes('re-uses the id "R-1"')));
  assert.ok(r.errors.some((m) => m.includes('cites the ruling "R-9"')));
});

test("an entry that reads like an earlier one is flagged on the later one", () => {
  const r = messages(brief([
    distinct("Q-1", "Retried invoices are posted twice", "A retried import posts the same invoice to the ledger twice."),
    distinct("Q-7", "Invoices posted twice after a retry", "When the import is retried the same invoice is posted to the ledger twice."),
    distinct("Q-8", "The currency column is ignored", "Amounts in euros are read as pounds because the currency column is never parsed."),
  ]));
  assert.equal(r.warnings.filter((m) => m.includes("reads like")).length, 1);
  assert.ok(r.warnings.some((m) => m.startsWith("decisions (Q-7) reads like Q-1")));
});

test("an open entry a standing ruling already answers is flagged", () => {
  const q = distinct("Q-4", "Deduplicate retried invoices before posting?", "Retried invoices are posted twice; should they be deduplicated before posting?");
  const r = messages(brief([q], { rulings: [ruling("R-1")] }));
  assert.ok(r.warnings.some((m) => m.includes("may already be answered by R-1")));
  const linked = messages(brief([q], { rulings: [ruling("R-1", { entries: ["Q-4"] })] }));
  assert.ok(!linked.warnings.some((m) => m.includes("may already be answered")));
});

test("rulings get their own section and filter, and R- ids link to them", () => {
  const html = render(brief([entry("Q-1", { ...live, brief: "Settled in principle by R-1, but the mechanism is still open and needs a ruling." })],
    { rulings: [ruling("R-1")] }));
  assert.match(html, /data-filter="rulings"/);
  assert.match(html, /<li id="R-1" data-reveal="rulings">/);
  assert.match(html, /<a class="qref" href="#R-1"/);
});

test("where a decision was written back into the project's spec suite validates and is shown", () => {
  const b = brief([entry("Q-1", { ...live, status: "decided",
    decision: { chose: "a", date: "2026-09-15", specs: ["specs/012-export/spec.md#clarifications"] } })],
    { rulings: [ruling("R-1", { specs: ["docs/adr/0007-dedupe.md"] })] });
  assert.equal(messages(b).ok, true);
  const html = render(b);
  assert.match(html, /written back to <code>specs\/012-export\/spec\.md#clarifications<\/code>/);
  assert.match(html, /written back to <code>docs\/adr\/0007-dedupe\.md<\/code>/);
  assert.equal(messages(brief([entry("Q-1", live)], { rulings: [ruling("R-1", { specs: "docs/adr" })] })).ok, false);
});

test("with no spec suite, the memory file a decision was saved to validates and is shown", () => {
  const b = brief([entry("Q-1", { ...live, status: "decided",
    decision: { chose: "a", date: "2026-09-15", memory: "dedupe-on-invoice-number.md" } })]);
  assert.equal(messages(b).ok, true);
  assert.match(render(b), /saved to memory <code>dedupe-on-invoice-number\.md<\/code>/);
});

test("the page carries its own data, and extract-brief recovers it exactly", () => {
  const b = brief([entry("Q-1", { ...live, problem: "A </script> in the text must not end the data block early." })],
    { rulings: [ruling("R-1")] });
  const html = render(b);
  const dir = mkdtempSync(join(tmpdir(), "brief-"));
  writeFileSync(join(dir, "p.html"), html);
  const got = JSON.parse(execFileSync("node", [join(ROOT, "bin", "extract-brief.mjs"), join(dir, "p.html")], { encoding: "utf8" }));
  assert.deepEqual(got, b);
});

/* ── Claude Code memory and the SessionStart hook ──────────────────────── */

const bin = (name) => join(ROOT, "bin", name);
const run = (name, args, input) => execFileSync("node", [bin(name), ...args], { encoding: "utf8", input });

test("the digest lists active rulings, live entries and closed ids — and leaves replaced rulings out", () => {
  const b = brief([entry("Q-1", { ...live, short: "retried invoices" }),
    entry("Q-2", { status: "superseded", short: "old currency bug" })],
  { rulings: [ruling("R-1", { status: "replaced", replacedBy: "R-2" }), ruling("R-2", { about: "Which currency do amounts default to?", said: "Pounds, always." })] });
  const dir = mkdtempSync(join(tmpdir(), "brief-"));
  writeFileSync(join(dir, "b.json"), JSON.stringify(b));
  const text = run("brief-context.mjs", [join(dir, "b.json")]);
  assert.match(text, /R-2 .*Which currency.*→ Pounds, always\./);
  assert.doesNotMatch(text, /R-1/);
  assert.match(text, /Q-1 retried invoices — awaiting a ruling, blocks the goal/);
  assert.match(text, /Closed .*Q-2 old currency bug/);
});

test("registering a brief writes one pointer and one index line, however often it runs", () => {
  const dir = mkdtempSync(join(tmpdir(), "brief-"));
  const mem = join(dir, "memory");
  writeFileSync(join(dir, "importer.brief.json"), JSON.stringify(brief([entry("Q-1", live)], { rulings: [ruling("R-1")] })));
  mkdirSync(mem);
  writeFileSync(join(mem, "MEMORY.md"), "- [Someone else](other.md) — keep me\n");
  for (let k = 0; k < 2; k++) run("brief-memory.mjs", [join(dir, "importer.brief.json"), "--memory-dir", mem, "--url", "https://example.test/a"]);
  const index = readFileSync(join(mem, "MEMORY.md"), "utf8").trim().split("\n");
  assert.equal(index.length, 2);
  assert.equal(index[0], "- [Someone else](other.md) — keep me");
  assert.match(index[1], /\(problem-brief-importer\.md\)/);
  const pointer = readFileSync(join(mem, "problem-brief-importer.md"), "utf8");
  assert.match(pointer, /^---\nname: problem-brief-importer\n/);
  assert.match(pointer, /type: project/);
});

test("the hook finds the project's briefs through the memory pointers beside the transcript", () => {
  const dir = mkdtempSync(join(tmpdir(), "brief-"));
  const mem = join(dir, "project", "memory");
  mkdirSync(mem, { recursive: true });
  writeFileSync(join(dir, "importer.brief.json"), JSON.stringify(brief([entry("Q-1", live)], { rulings: [ruling("R-1")] })));
  run("brief-memory.mjs", [join(dir, "importer.brief.json"), "--memory-dir", mem]);
  const out = JSON.parse(run("brief-context.mjs", ["--hook"], JSON.stringify({ transcript_path: join(dir, "project", "s.jsonl"), source: "compact" })));
  assert.equal(out.hookSpecificOutput.hookEventName, "SessionStart");
  assert.match(out.hookSpecificOutput.additionalContext, /R-1 .*Deduplicate on the invoice number/);
});

test("with no brief, the hook still carries the default-channel line; it can be turned off, and never fails", () => {
  const ctx = (input, env = {}) => execFileSync("node", [bin("brief-context.mjs"), "--hook"], { encoding: "utf8", input, env: { ...process.env, ...env } });
  const alone = JSON.parse(ctx(JSON.stringify({ transcript_path: "/nowhere/s.jsonl" })));
  assert.match(alone.hookSpecificOutput.additionalContext, /go into a problem brief .* by default/);
  assert.doesNotMatch(alone.hookSpecificOutput.additionalContext, /Problem brief "/);
  assert.equal(ctx(JSON.stringify({ transcript_path: "/nowhere/s.jsonl" }), { PROBLEM_BRIEF_REMINDER: "off" }), "");
  assert.doesNotThrow(() => JSON.parse(ctx("not json")));
});

test("installing the hook keeps every other hook, never duplicates, and removes cleanly", () => {
  const dir = mkdtempSync(join(tmpdir(), "brief-"));
  const settings = join(dir, "settings.json");
  const other = { matcher: "startup", hooks: [{ type: "command", command: "echo hi" }] };
  writeFileSync(settings, JSON.stringify({ model: "x", hooks: { SessionStart: [other] } }));
  run("install-hook.mjs", ["--settings", settings]);
  run("install-hook.mjs", ["--settings", settings]);
  let s = JSON.parse(readFileSync(settings, "utf8"));
  assert.equal(s.model, "x");
  assert.equal(s.hooks.SessionStart.length, 2);
  assert.deepEqual(s.hooks.SessionStart[0], other);
  assert.match(s.hooks.SessionStart[1].hooks[0].command, /brief-context\.mjs" --hook$/);
  assert.equal(s.hooks.SessionEnd.length, 1);
  assert.match(s.hooks.SessionEnd[0].hooks[0].command, /brief-end\.mjs" --hook$/);
  run("install-hook.mjs", ["--settings", settings, "--remove"]);
  s = JSON.parse(readFileSync(settings, "utf8"));
  assert.deepEqual(s.hooks.SessionStart, [other]);
});

/* ── what cannot be undone, dependencies, estimates ────────────────────── */

test("a fix that cannot be undone is refused as handled without asking", () => {
  const r = messages(brief([entry("Q-1", live)], { mechanical: [{ summary: "Dropped the old ledger table.", created: T, updated: T, reversible: false }] }));
  assert.ok(r.errors.some((m) => m.includes("cannot be handled without asking")));
});

test("an option that cannot be undone is tagged, and a live entry that marks none is flagged", () => {
  const html = render(brief([entry("Q-1", { ...live, solutions: [{ ...option, reversible: false }] })]));
  assert.match(html, /tag-warn">Cannot be undone/);
  const r = messages(brief([entry("Q-1", { ...live, solutions: [{ ...option, reversible: undefined }] })]));
  assert.ok(r.warnings.some((m) => m.includes("whether it can be undone")));
});

test("an entry bundling several problems under one all-or-nothing question is warned about", () => {
  const bundled = (b) => validateBrief(b).warnings.filter((w) => w.message.includes("SBAR") || w.message.includes("all-or-nothing"));
  assert.equal(bundled(brief([entry("Q-1")])).length, 0);
  const q63 = entry("Q-1", {
    problem: "Five review findings are left after three rounds.",
    solutions: [{ ...option, label: "Waive all" }, { ...option, id: "b", recommended: false, label: "Stop" }],
  });
  const w = bundled(brief([q63]));
  assert.equal(w.length, 2);
  assert.ok(w[0].path.endsWith("→ problem"));
  assert.ok(w[1].path.endsWith("→ solutions"));
  // A closed entry is history, not rewritten.
  assert.equal(bundled(brief([{ ...q63, status: "superseded", resolution: { date: T, note: "Gone." } }])).length, 0);
});

test("an open goal blocker whose recommended option can be undone is flagged to be handled without asking", () => {
  const flag = (b) => validateBrief(b).warnings.filter((w) => w.message.includes("waiting on an option that can be undone"));
  const hit = flag(brief([entry("Q-1", live)]));
  assert.equal(hit.length, 1);
  assert.equal(hit[0].path, "decisions[0] (Q-1)");
  assert.match(hit[0].hint, /handled without asking/);
  assert.deepEqual(flag(brief([entry("Q-1", { ...live, solutions: [{ ...option, reversible: false }] })])), []);
  assert.deepEqual(flag(brief([entry("Q-1", { bearing: "escalated", bearingReason: "Worth a look." })])), []);
  assert.deepEqual(flag(brief([entry("Q-1", { ...live, status: "decided", ruling: { chose: "a", by: "operator", at: T } })])), []);
});

test("a work estimate in calendar time is flagged on live entries", () => {
  const r = messages(brief([entry("Q-1", { ...live, solutions: [{ ...option, cost: { work: "About two days of work." } }] })]));
  assert.ok(r.warnings.some((m) => m.includes('estimates calendar time ("two days")')));
});

test("dependencies: unknown ids, self and cycles are refused", () => {
  const r = messages(brief([
    distinct("Q-1", "Retried invoices are posted twice", "A retried import posts the same invoice twice."),
    { ...distinct("Q-2", "The currency column is ignored", "Amounts in euros are read as pounds."), blockedBy: ["Q-3", "Q-2", "Q-9"] },
    { ...distinct("Q-3", "Supplier names are matched loosely", "Two suppliers with similar names are merged."), blockedBy: ["Q-2"] },
  ]));
  assert.ok(r.errors.some((m) => m.includes("waits on itself") && !m.includes("through")));
  assert.ok(r.errors.some((m) => m.includes("waits on Q-9")));
  assert.ok(r.errors.some((m) => m.includes("through Q-2 → Q-3 → Q-2") || m.includes("through Q-3 → Q-2 → Q-3")));
});

test("a goal blocker waiting on an escalated entry is flagged", () => {
  const r = messages(brief([
    { ...distinct("Q-1", "Retried invoices are posted twice", "A retried import posts the same invoice twice."), blockedBy: ["Q-2"] },
    distinct("Q-2", "The currency column is ignored", "Amounts in euros are read as pounds."),
  ].map((e) => e.id === "Q-2" ? { ...e, bearing: "escalated", bearingReason: "Not on the path." } : e)));
  assert.ok(r.warnings.some((m) => m.includes("waits on Q-2, which is only escalated")));
});

test("the page says what each entry waits on and unblocks, and ranks rulings by what they free", () => {
  const html = render(brief([
    distinct("Q-1", "Retried invoices are posted twice", "A retried import posts the same invoice twice."),
    distinct("Q-2", "The currency column is ignored", "Amounts in euros are read as pounds."),
    { ...distinct("Q-3", "Supplier names are matched loosely", "Two suppliers with similar names are merged."), blockedBy: ["Q-2"] },
    { ...distinct("Q-4", "Credit notes are posted as invoices", "A credit note is posted as a positive amount."), blockedBy: ["Q-3"] },
  ]));
  assert.match(html, /Waits on <a class="qref" href="#Q-2"/);
  assert.match(html, /Ruling this unblocks <a class="qref" href="#Q-3"/);
  const waiting = html.slice(html.indexOf("Waiting on you"), html.indexOf("</section>", html.indexOf("Waiting on you")));
  assert.ok(waiting.indexOf('href="#Q-2"') < waiting.indexOf('href="#Q-1"'), "Q-2 unblocks two, so it comes first");
  assert.match(waiting, /unblocks 2/);
});

/* ── the chat summary, computed ────────────────────────────────────────── */

test("the summary lists what moved, new entries first, then what waits on the reader", async () => {
  const { delta } = await import("../bin/brief-delta.mjs");
  const before = brief([distinct("Q-1", "Retried invoices are posted twice", "A retried import posts the same invoice twice.")]);
  const after = brief([
    { ...before.decisions[0], status: "decided", decision: { chose: "a", date: "2026-09-15" } },
    { ...distinct("Q-2", "The currency column is ignored", "Amounts in euros are read as pounds."), bearing: "escalated", bearingReason: "Not on the path." },
  ], { rulings: [ruling("R-1")] });
  const text = delta(before, after);
  const lines = text.split("\n");
  assert.match(lines[0], /^- Q-2 raised \(escalated\)/);
  assert.match(text, /- Q-1: open → decided \(Do it\)/);
  assert.match(text, /- R-1 recorded: Should retried invoices/);
  assert.match(text, /Blocks the goal: nothing\nEscalated, not blocking: Q-2/);
  assert.match(delta(after, after), /Nothing moved since the last publish/);
  assert.match(delta(after, brief([after.decisions[1]])), /Q-1 is missing from this version/);
  assert.match(delta(after, brief([after.decisions[1]], { withdrawnIds: ["Q-1"] })), /Q-1 withdrawn and deleted/);
});

/* ── issue #14: withdrawing a decision that was wrong from the start ────── */

test("a withdrawn id is never reissued and nothing may still cite it", () => {
  const clean = messages(brief([entry("Q-2", { bearing: "escalated", bearingReason: "Not on the path." })], { withdrawnIds: ["Q-1", "R-1"] }));
  assert.ok(clean.ok, clean.errors.join("\n"));

  const reused = messages(brief([entry("Q-1")], { withdrawnIds: ["Q-1"] }));
  assert.ok(reused.errors.some((m) => m.includes("re-uses Q-1, which was withdrawn")));

  const left = messages(brief([entry("Q-2", { blockedBy: ["Q-1"], brief: "Follows from the rule in R-1, which drives duplicate postings to the ledger by hand." })],
    { withdrawnIds: ["Q-1", "R-1"], history: [{ version: "2026-09-14T10:00Z", changes: [{ kind: "raised", id: "Q-1", note: "Raised Q-1." }] }] }));
  assert.ok(!left.ok);
  for (const at of ["blockedBy", "→ brief", "history[0]"]) {
    assert.ok(left.errors.some((m) => m.includes(at) && m.includes("which was withdrawn")), `${at}: ${left.errors.join("\n")}`);
  }

  const twice = messages(brief([entry("Q-2", live)], { withdrawnIds: ["Q-1", "Q-1"] }));
  assert.ok(twice.errors.some((m) => m.includes('withdrawnIds lists "Q-1" more than once')), twice.errors.join("\n"));
});

test("withdrawing deletes the entry and what hangs on it, restores the ruling it replaced, and lists what is left by hand", () => {
  const dir = mkdtempSync(join(tmpdir(), "brief-"));
  const path = join(dir, "b.json");
  const original = brief([entry("Q-1", live), entry("Q-2", { ...live, brief: "Built on the answer to Q-1, so duplicate postings reach the ledger by hand." })], {
    rulings: [ruling("R-1", { status: "replaced", replacedBy: "R-2" }), ruling("R-2", { entries: ["Q-1"] })],
    outstanding: [{ summary: "Wire the dedup check", created: T, updated: T, blockedBy: "Q-1" }],
    changes: [{ kind: "raised", id: "Q-1", note: "Raised." }, { kind: "raised", id: "Q-2", note: "Raised." }],
    history: [{ version: "2026-09-14T10:00Z", changes: [{ kind: "raised", id: "Q-1", note: "Raised." }] }],
  });
  writeFileSync(path, JSON.stringify(original));

  const preview = run("brief-withdraw.mjs", [path, "Q-1", "R-2", "--dry-run"]);
  assert.match(preview, /would delete 1 entry\n/);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), original);

  const out = run("brief-withdraw.mjs", [path, "Q-1", "R-2"]);
  const after = JSON.parse(readFileSync(path, "utf8"));
  assert.deepEqual(after.decisions.map((e) => e.id), ["Q-2"]);
  assert.deepEqual(after.rulings.map((r) => [r.id, r.status, r.replacedBy]), [["R-1", "active", undefined]]);
  assert.deepEqual(after.outstanding, []);
  assert.deepEqual(after.changes.map((c) => c.id), ["Q-2"]);
  assert.equal(after.history.length, 0);
  assert.deepEqual(after.withdrawnIds, ["Q-1", "R-2"]);
  assert.match(out, /made R-1 .* active again/);
  assert.match(out, /decisions\[0\] → brief cites Q-1, which was withdrawn/);
  assert.throws(() => run("brief-withdraw.mjs", [path, "Q-9"]), /not an entry or ruling/);
});

/* ── issue #18: a brief's rulings are carried out by its owner ─────────── */

test("registering sets the owner once; the digest tells a session on another branch to record only", async () => {
  const { digest } = await import("../bin/brief-context.mjs");
  const dir = mkdtempSync(join(tmpdir(), "brief-"));
  const path = join(dir, "b.brief.json");
  writeFileSync(path, JSON.stringify(brief([entry("Q-1", live)])));
  run("brief-memory.mjs", [path, "--memory-dir", join(dir, "memory"), "--owner", "feature/importer"]);
  run("brief-memory.mjs", [path, "--memory-dir", join(dir, "memory"), "--owner", "elsewhere"]);
  const b = JSON.parse(readFileSync(path, "utf8"));
  assert.equal(b.owner, "feature/importer");
  assert.match(digest(b, { branch: "feature/importer" }), /Owned by feature\/importer: its rulings are carried out there/);
  assert.match(digest(b, { branch: "main" }), /this session is on main\. Record a ruling .* do not carry it out/);
});

test("the summary stays under 400 words however much moved", async () => {
  const { delta } = await import("../bin/brief-delta.mjs");
  const many = Array.from({ length: 120 }, (_, k) => distinct(`Q-${k + 1}`, `Problem number ${k + 1} with a long headline here`, "Something is wrong in a way that needs a ruling soon."));
  const text = delta(brief([]), brief(many));
  assert.ok(text.split(/\s+/).length <= 400, `${text.split(/\s+/).length} words`);
  assert.match(text, /more changes — see the page/);
});

test("the publish hook summarises against the previous publish, and ignores anything else", () => {
  const dir = mkdtempSync(join(tmpdir(), "brief-"));
  const env = { ...process.env, PROBLEM_BRIEF_HOME: join(dir, "home") };
  const hookRun = (input) => execFileSync("node", [bin("brief-delta.mjs"), "--hook"], { encoding: "utf8", input: JSON.stringify(input), env });
  const publish = (b) => {
    writeFileSync(join(dir, "index.html"), render(b));
    return hookRun({ tool_name: "Artifact", tool_input: { file_path: "index.html" }, cwd: dir,
      tool_response: "Published index.html at https://claude.ai/artifact/PAGE (Version 1)" });
  };
  const first = JSON.parse(publish(brief([entry("Q-1", live)])));
  assert.equal(first.hookSpecificOutput.hookEventName, "PostToolUse");
  assert.match(first.hookSpecificOutput.additionalContext, /First publish: 1 awaiting a ruling/);
  const second = JSON.parse(publish(brief([entry("Q-1", live)], { rulings: [ruling("R-1")] })));
  assert.match(second.hookSpecificOutput.additionalContext, /- R-1 recorded/);
  assert.equal(hookRun({ tool_name: "Artifact", tool_input: { action: "comments", url: "x" }, cwd: dir }), "");
  assert.equal(hookRun({ tool_name: "Bash", tool_input: {}, cwd: dir }), "");
});

test("the installer adds both hooks and removes both", () => {
  const dir = mkdtempSync(join(tmpdir(), "brief-"));
  const settings = join(dir, "settings.json");
  run("install-hook.mjs", ["--settings", settings]);
  let s = JSON.parse(readFileSync(settings, "utf8"));
  assert.equal(s.hooks.PostToolUse[0].matcher, "Artifact");
  assert.match(s.hooks.PostToolUse[0].hooks[0].command, /brief-delta\.mjs" --hook$/);
  run("install-hook.mjs", ["--settings", settings, "--remove"]);
  s = JSON.parse(readFileSync(settings, "utf8"));
  assert.equal(s.hooks, undefined);
});

/* ── comments and citations get recorded ───────────────────────────────── */

function commentRig() {
  const dir = mkdtempSync(join(tmpdir(), "brief-"));
  const mem = join(dir, "project", "memory");
  mkdirSync(mem, { recursive: true });
  const path = join(dir, "importer.brief.json");
  writeFileSync(path, JSON.stringify(brief([entry("Q-1", { ...live, short: "retried invoices" })], { rulings: [ruling("R-1")] })));
  run("brief-memory.mjs", [path, "--memory-dir", mem, "--url", "https://claude.ai/artifact/PAGE1"]);
  const env = { ...process.env, PROBLEM_BRIEF_HOME: join(dir, "home") };
  const transcript_path = join(dir, "project", "s.jsonl");
  const hook = (input) => {
    const out = execFileSync("node", [bin("brief-comments.mjs"), "--hook"], { encoding: "utf8", env, input: JSON.stringify({ transcript_path, ...input }) });
    return out ? JSON.parse(out).hookSpecificOutput : null;
  };
  const cli = (...args) => execFileSync("node", [bin("brief-comments.mjs"), ...args], { encoding: "utf8", env });
  return { path, hook, cli, home: env.PROBLEM_BRIEF_HOME };
}
const publishedAs = (home, url, published) => {
  const before = process.env.PROBLEM_BRIEF_HOME;
  process.env.PROBLEM_BRIEF_HOME = home;
  const f = snapshotFile(url);
  if (before === undefined) delete process.env.PROBLEM_BRIEF_HOME; else process.env.PROBLEM_BRIEF_HOME = before;
  mkdirSync(dirname(f), { recursive: true });
  writeFileSync(f, JSON.stringify(published));
};
const THREAD = "98e311d9-6e21-4730-88a3-f46e73610dd4";
const resolveCall = { hook_event_name: "PreToolUse", tool_name: "ArtifactComments", tool_input: { action: "resolve", url: "https://claude.ai/artifact/PAGE1", thread_id: THREAD } };
const readCall = { hook_event_name: "PostToolUse", tool_name: "ArtifactComments", tool_input: { action: "read", url: "https://claude.ai/artifact/PAGE1", thread_id: THREAD } };

test("a comment notification for a brief's page points at the thread and the brief's JSON", () => {
  const { path, hook } = commentRig();
  const out = hook({ hook_event_name: "UserPromptSubmit",
    prompt: `<task-notification>\n<task-type>artifact-auto-react</task-type>\nAuto-replied to thread ${THREAD} on artifact https://claude.ai/artifact/PAGE1 — a reply only` });
  assert.equal(out.hookEventName, "UserPromptSubmit");
  assert.match(out.additionalContext, /automatic reply is not a record/);
  assert.ok(out.additionalContext.includes(path) && out.additionalContext.includes(THREAD));
  assert.equal(hook({ hook_event_name: "UserPromptSubmit", prompt: "<task-type>artifact-auto-react</task-type> https://claude.ai/artifact/OTHER" }), null);
});

test("only an open entry's options can be taken from the page, and the pick names the entry and option", () => {
  const html = render(brief([entry("Q-1", { ...live, title: 'Pick "one" <now>', solutions: [option, { ...option, id: "b", recommended: false, label: "Stop" }] }),
    entry("Q-2", { ...live, status: "decided", decision: { date: "2026-09-15", chose: option.id } })]));
  const takes = [...html.matchAll(/<button[^>]*data-take="([^"]*)"/g)];
  assert.equal(takes.length, 2, "Q-1's two options, none of Q-2's");
  assert.ok(takes.every((t) => / hidden /.test(t[0])), "hidden until the page knows it can send");
  assert.match(takes[1][1], /^Ruling on Q-1 \(&quot;Pick &quot;one&quot; &lt;now&gt;&quot;\): take &quot;Stop&quot; \(option b\)/);
});

test("a pick locks its question at the first press and over a reload; a failed send unlocks it", async () => {
  const html = render(brief([entry("Q-1", { ...live, solutions: [option, { ...option, id: "b", recommended: false, label: "Stop" }] })]));
  const script = html.match(/<script>(\s*\(async function\(\)\{\s*var buttons[\s\S]*?)<\/script>/)[1];
  const settle = () => new Promise((r) => setTimeout(r, 5));
  const stored = new Map(), calls = [];
  let fail = true;
  const load = async () => {
    const node = () => ({ classList: { toggle() {} } });
    const said = node(), page = { ...node(), id: "Q-1", dataset: { stamp: T }, querySelector: () => said };
    const buttons = ["a", "b"].map((take) => {
      const b = { ...node(), dataset: { take }, closest: (q) => (q === ".entry" ? page : b.sol), sol: node(), addEventListener: (_e, f) => { b.press = f; } };
      return b;
    });
    const claude = { use: async () => ({ canSendToClaude: async () => "available", anchorFor: async () => ({}),
      sendToClaude: async (t) => { calls.push(t.text); if (fail) throw { code: "claude_unavailable" }; return {}; } }) };
    const document = { title: "Test brief", querySelectorAll: () => buttons, addEventListener() {} };
    new Function("window", "document", "claude", "localStorage", script)({ claude, addEventListener() {} }, document, claude,
      { getItem: (k) => stored.get(k) ?? null, setItem: (k, v) => stored.set(k, v) });
    await settle();
    return { buttons, said };
  };

  const { buttons: [a, b], said } = await load();
  assert.ok(!a.disabled && !b.disabled && !a.hidden);
  a.press(); b.press();
  await settle();
  assert.deepEqual(calls, ["a"], "a second press while sending is ignored");
  assert.match(said.textContent, /nothing was sent/);
  assert.ok(!a.disabled && !b.disabled, "a failed send unlocks");
  fail = false;
  b.press(); await settle(); b.press(); a.press(); await settle();
  assert.deepEqual(calls, ["a", "b"]);
  assert.ok(b.disabled && !b.hidden && a.hidden);
  const again = (await load()).buttons;
  again[0].press(); await settle();
  assert.ok(again[1].disabled && again[0].hidden && calls.length === 2, "still locked after a reload");
});

test("a message citing a brief's ids gets their state and the instruction to record", () => {
  const { hook } = commentRig();
  const out = hook({ hook_event_name: "UserPromptSubmit", prompt: "Q-1: go with the first option. And R-1 still holds." });
  assert.match(out.additionalContext, /Q-1 \(retried invoices\): open, blocks the goal/);
  assert.match(out.additionalContext, /R-1 \(standing ruling, active\)/);
  assert.equal(hook({ hook_event_name: "UserPromptSubmit", prompt: "Q-9 is not on any brief" }), null);
});

test("a page behind its JSON is said to its owner every turn, and once for a brief nobody owns (issue #52)", () => {
  const { path, hook, home } = commentRig();
  const url = "https://claude.ai/artifact/PAGE1";
  const branch = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: ROOT, encoding: "utf8" }).trim();
  const json = { ...JSON.parse(readFileSync(path, "utf8")), owner: branch };
  const as = (b) => writeFileSync(path, JSON.stringify(b));
  const say = () => hook({ hook_event_name: "UserPromptSubmit", prompt: "hello", cwd: ROOT });
  as(json);
  assert.equal(say(), null, "never published here: nothing to say");
  const { url: _u, owner: _o, ...shown } = json;
  publishedAs(home, url, shown);
  assert.equal(say(), null, "only the fields registration adds differ: in step");
  publishedAs(home, url, { ...json, title: "an older title" });
  for (let i = 0; i < 2; i++) assert.match(say().additionalContext, /is behind the JSON \(JSON (.+), page \1\)/, "owner: every turn");
  as({ ...json, owner: "some-other-branch" });
  assert.equal(say(), null, "another branch owns it: silent here");
  as({ ...json, owner: "main" });
  assert.match(say().additionalContext, /no one session owns it \(owner is main/, "shared owner: said once");
  assert.equal(say(), null, "and not again");
  as({ ...json, owner: "main", title: "a newer title, same minute" });
  assert.match(say().additionalContext, /no one session owns it/, "said again after the next change, even in the same minute");
  as({ ...json, owner: undefined });
  assert.match(say().additionalContext, /no one session owns it \(no owner\)/, "no owner: said once");
  assert.equal(say(), null, "and not again");
  as({ ...json, retired: "2026-11-22" });
  assert.equal(say(), null, "retired: silent");
});

test("a brief's thread cannot be resolved unread, or before the brief is saved", async () => {
  const { path, hook, cli } = commentRig();
  assert.equal(hook(resolveCall).permissionDecision, "deny");
  assert.match(hook(resolveCall).permissionDecisionReason, /Read this thread first/);
  assert.match(hook(readCall).additionalContext, /before resolving a thread/);
  const refused = hook(resolveCall);
  assert.equal(refused.permissionDecision, "deny");
  assert.match(refused.permissionDecisionReason, /has not been saved since this thread was read/);
  await new Promise((r) => setTimeout(r, 20));
  writeFileSync(path, readFileSync(path, "utf8"));
  assert.equal(hook(resolveCall), null);
  const other = { ...resolveCall, tool_input: { ...resolveCall.tool_input, thread_id: "11111111-2222-3333-4444-555555555555" } };
  assert.equal(hook(other).permissionDecision, "deny");
  cli("--no-ruling", "https://claude.ai/artifact/PAGE1", "11111111-2222-3333-4444-555555555555", "a typo report");
  assert.equal(hook(other), null);
});

test("comment hooks leave other pages, replies and other tools alone", () => {
  const { hook } = commentRig();
  assert.equal(hook({ ...resolveCall, tool_input: { ...resolveCall.tool_input, url: "https://claude.ai/artifact/OTHER" } }), null);
  assert.equal(hook({ ...resolveCall, tool_input: { ...resolveCall.tool_input, action: "reply" } }), null);
  assert.equal(hook({ ...resolveCall, tool_name: "Bash" }), null);
});

test("two briefs with the same created stamp are each diffed against their own page", () => {
  const dir = mkdtempSync(join(tmpdir(), "brief-"));
  const env = { ...process.env, PROBLEM_BRIEF_HOME: join(dir, "home") };
  const publish = (b, url) => {
    writeFileSync(join(dir, "index.html"), render(b));
    const out = execFileSync("node", [bin("brief-delta.mjs"), "--hook"], { encoding: "utf8", env, input: JSON.stringify({
      tool_name: "Artifact", tool_input: { file_path: "index.html", url }, cwd: dir }) });
    return JSON.parse(out).hookSpecificOutput.additionalContext;
  };
  const A = "https://claude.ai/artifact/SPEC325", B = "https://claude.ai/artifact/SPEC326";
  const a = brief([entry("Q-8", live), entry("Q-9", live)], { title: "Spec 325", url: A });
  const b = brief([entry("Q-1", live)], { title: "Spec 326", url: B });
  publish(a, A);
  assert.match(publish(b, B), /First publish: 1 awaiting a ruling/);
  const again = publish(b, B);
  assert.match(again, /Nothing moved since the last publish/);
  assert.doesNotMatch(again, /Q-8|Q-9/);
  assert.match(publish(a, A), /Nothing moved since the last publish/);
});

test("the publish hook refuses to diff a brief whose url names another page", () => {
  const dir = mkdtempSync(join(tmpdir(), "brief-"));
  const env = { ...process.env, PROBLEM_BRIEF_HOME: join(dir, "home") };
  writeFileSync(join(dir, "index.html"), render(brief([entry("Q-1", live)], { url: "https://claude.ai/artifact/SPEC325" })));
  const hook = (input) => JSON.parse(execFileSync("node", [bin("brief-delta.mjs"), "--hook"], { encoding: "utf8", env,
    input: JSON.stringify({ tool_name: "Artifact", cwd: dir, ...input }) })).hookSpecificOutput.additionalContext;
  const text = hook({ tool_input: { file_path: "index.html", url: "https://claude.ai/artifact/SPEC326" } });
  assert.match(text, /no chat summary for this publish/);
  assert.doesNotMatch(text, /Q-1 raised/);
  assert.ok(!existsSync(join(dir, "home", "published")), "no snapshot is written under the wrong page");
  writeFileSync(join(dir, "index.html"), render(brief([entry("Q-1", live)])));
  assert.match(hook({ tool_input: { file_path: "index.html" }, tool_response: "Published at https://claude.ai/artifact/NEWPAGE" }),
    /set the brief's url to https:\/\/claude\.ai\/artifact\/NEWPAGE/);
});

test("a comment on one brief's page is never tied to another brief with the same created stamp", () => {
  const dir = mkdtempSync(join(tmpdir(), "brief-"));
  const mem = join(dir, "project", "memory");
  mkdirSync(mem, { recursive: true });
  for (const [name, url] of [["spec112", "https://claude.ai/artifact/SPEC112"], ["spec325", "https://claude.ai/artifact/SPEC325"]]) {
    writeFileSync(join(dir, `${name}.brief.json`), JSON.stringify(brief([entry("Q-1", live)], { title: name, url })));
    run("brief-memory.mjs", [join(dir, `${name}.brief.json`), "--memory-dir", mem]);
  }
  const out = JSON.parse(execFileSync("node", [bin("brief-comments.mjs"), "--hook"], { encoding: "utf8",
    env: { ...process.env, PROBLEM_BRIEF_HOME: join(dir, "home") },
    input: JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "ArtifactComments", transcript_path: join(dir, "project", "s.jsonl"),
      tool_input: { action: "resolve", url: "https://claude.ai/artifact/SPEC325", thread_id: THREAD } }) })).hookSpecificOutput;
  assert.match(out.permissionDecisionReason, /"spec325"/);
  assert.doesNotMatch(out.permissionDecisionReason, /spec112/);
});

test("the installer registers the comment hooks too", () => {
  const dir = mkdtempSync(join(tmpdir(), "brief-"));
  const settings = join(dir, "settings.json");
  run("install-hook.mjs", ["--settings", settings]);
  const s = JSON.parse(readFileSync(settings, "utf8"));
  assert.match(s.hooks.UserPromptSubmit[0].hooks[0].command, /brief-comments\.mjs" --hook$/);
  assert.equal(s.hooks.UserPromptSubmit[0].matcher, undefined);
  assert.deepEqual(s.hooks.PostToolUse.map((g) => g.matcher), ["Artifact", "ArtifactComments"]);
  assert.equal(s.hooks.PreToolUse[0].matcher, "ArtifactComments");
});

/* ── bound to an external item: ids carry its prefix ───────────────────── */

const bound = { binding: { ref: "JOB-42", system: "Jira task", title: "Import supplier invoices", url: "https://jira.example/JOB-42" } };

test("a bound brief shows its ids with the prefix, and says what it works under", () => {
  const html = render(brief([entry("Q-1", { ...live, short: "retried invoices", brief: "Linked to JOB-42/Q-1 itself and to OTHER-7/Q-1 elsewhere, which is a different brief entirely." })],
    { ...bound, rulings: [ruling("R-1")] }));
  assert.match(html, /<a class="qid" href="#Q-1">JOB-42\/Q-1<\/a>/);
  assert.match(html, /<a class="qid" href="#R-1">JOB-42\/R-1<\/a>/);
  assert.match(html, /Works under<\/span><a href="https:\/\/jira.example\/JOB-42"[^>]*>JOB-42<\/a> · Jira task — Import supplier invoices/);
  assert.match(html, /OTHER-7\/Q-1 elsewhere/, "another brief's id is left as written");
  assert.doesNotMatch(html, /JOB-42\/JOB-42/);
});

test("an id under another prefix is not flagged as missing; an unknown own one is", () => {
  const r = messages(brief([entry("Q-1", { ...live, brief: "Depends on OTHER-7/Q-9 on the other brief, and on JOB-42/Q-8 which does not exist here." })], bound));
  assert.ok(!r.warnings.some((m) => m.includes("OTHER") || m.includes("cites Q-9")));
  assert.ok(r.warnings.some((m) => m.includes("cites Q-8")));
});

test("the summary and the session digest cite prefixed ids", async () => {
  const { delta } = await import("../bin/brief-delta.mjs");
  const { digest } = await import("../bin/brief-context.mjs");
  const b = brief([entry("Q-1", { ...live, short: "retried invoices" })], { ...bound, rulings: [ruling("R-1")] });
  assert.match(delta(brief([], bound), b), /- JOB-42\/Q-1 raised/);
  assert.match(delta(brief([], bound), b), /Blocks the goal: JOB-42\/Q-1 \(retried invoices\)/);
  assert.match(digest(b), /Works under JOB-42 \(Jira task\)/);
  assert.match(digest(b), /- JOB-42\/R-1 /);
});

test("a prefixed citation finds its own brief; a bare id on two briefs is flagged as ambiguous", () => {
  const dir = mkdtempSync(join(tmpdir(), "brief-"));
  const mem = join(dir, "project", "memory");
  mkdirSync(mem, { recursive: true });
  for (const [name, ref] of [["one", "JOB-42"], ["two", "JOB-77"]]) {
    writeFileSync(join(dir, `${name}.brief.json`), JSON.stringify(brief([entry("Q-1", { ...live, short: `${name} thing` })], { binding: { ref } })));
    run("brief-memory.mjs", [join(dir, `${name}.brief.json`), "--memory-dir", mem]);
  }
  const hook = (prompt) => JSON.parse(execFileSync("node", [bin("brief-comments.mjs"), "--hook"], { encoding: "utf8",
    input: JSON.stringify({ hook_event_name: "UserPromptSubmit", transcript_path: join(dir, "project", "s.jsonl"), prompt }) }) || "null");
  const exact = hook("JOB-77/Q-1: go with the first option").hookSpecificOutput.additionalContext;
  assert.match(exact, /JOB-77\/Q-1 \(two thing\)/);
  assert.doesNotMatch(exact, /JOB-42/);
  assert.match(hook("Q-1: go with the first option").hookSpecificOutput.additionalContext, /Q-1 is on more than one brief/);
});

test("the CLAUDE.md line is added once, keeps everything else, and comes out exactly", () => {
  const dir = mkdtempSync(join(tmpdir(), "brief-"));
  const file = join(dir, "CLAUDE.md");
  writeFileSync(file, "# Mine\n\nKeep this.\n");
  run("install-claude-md.mjs", ["--file", file]);
  run("install-claude-md.mjs", ["--file", file]);
  const text = readFileSync(file, "utf8");
  assert.equal(text.match(/<!-- problem-brief -->/g).length, 1);
  assert.ok(text.startsWith("# Mine\n\nKeep this.\n\n- Findings, open decisions"));
  run("install-claude-md.mjs", ["--file", file, "--remove"]);
  assert.equal(readFileSync(file, "utf8"), "# Mine\n\nKeep this.\n");
});

/* ── retiring a brief ──────────────────────────────────────────────────── */

test("retiring takes a brief out of memory and the hooks, stamps it, and keeps the page", () => {
  const dir = mkdtempSync(join(tmpdir(), "brief-"));
  const mem = join(dir, "project", "memory");
  mkdirSync(mem, { recursive: true });
  writeFileSync(join(mem, "MEMORY.md"), "- [Other](other.md) — keep me\n");
  const env = { ...process.env, PROBLEM_BRIEF_HOME: join(dir, "home") };
  const node = (script, args, input) => execFileSync("node", [bin(script), ...args], { encoding: "utf8", env, input });
  const path = join(dir, "old.brief.json");
  const b = brief([entry("Q-1", { status: "complete", resolution: { date: "2026-09-15", note: "Done and merged." } })],
    { url: "https://claude.ai/artifact/OLDPAGE" });
  writeFileSync(path, JSON.stringify(b));
  node("brief-memory.mjs", [path, "--memory-dir", mem]);
  writeFileSync(join(dir, "index.html"), render(b));
  node("brief-delta.mjs", ["--hook"], JSON.stringify({ tool_name: "Artifact", tool_input: { file_path: "index.html" }, cwd: dir,
    tool_response: "Published at https://claude.ai/artifact/OLDPAGE" }));
  node("brief-comments.mjs", ["--hook"], JSON.stringify({ hook_event_name: "PostToolUse", tool_name: "ArtifactComments",
    transcript_path: join(dir, "project", "s.jsonl"), tool_input: { action: "read", url: "https://claude.ai/artifact/OLDPAGE", thread_id: THREAD } }));
  assert.ok(existsSync(join(dir, "home", "threads.json")));

  const out = node("brief-retire.mjs", [path, "--memory-dir", mem]);
  assert.match(out, /https:\/\/claude\.ai\/artifact\/OLDPAGE/);
  assert.match(out, /not deleted — ask the operator/);
  assert.equal(readFileSync(join(mem, "MEMORY.md"), "utf8"), "- [Other](other.md) — keep me\n");
  assert.ok(!existsSync(join(mem, "problem-brief-old.md")));
  assert.match(out, /removed the snapshot of its last publish/);
  assert.ok(!existsSync(join(dir, "home", "threads.json")));
  const after = JSON.parse(readFileSync(path, "utf8"));
  assert.match(after.retired, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}Z$/);
  assert.equal(after.updated, after.retired);
  assert.equal(messages(after).ok, true);
  assert.throws(() => node("brief-memory.mjs", [path, "--memory-dir", mem]), /was retired/);
});

test("a brief with nothing live gets one line suggesting retirement, not its whole digest", async () => {
  const { digest } = await import("../bin/brief-context.mjs");
  const done = brief([entry("Q-1", { status: "complete", resolution: { date: "2026-09-15", note: "Done." } })], { rulings: [ruling("R-1")] });
  const text = digest(done, { path: "/x/b.json", memoryDir: "/x/memory" });
  assert.match(text, /nothing live \(1 closed, 1 standing ruling\)/);
  assert.match(text, /brief-retire\.mjs" "\/x\/b\.json" --memory-dir "\/x\/memory"/);
  assert.doesNotMatch(text, /Standing rulings/);
  const busy = brief([entry("Q-1", live)], { outstanding: [] });
  assert.doesNotMatch(digest(busy), /nothing live/);
  const work = brief([entry("Q-1", { status: "complete", resolution: { date: "2026-09-15", note: "Done." } })],
    { outstanding: [{ summary: "Write the migration.", created: T, updated: T }] });
  assert.doesNotMatch(digest(work), /nothing live/);
});

test("a retired brief with live entries is flagged", () => {
  const r = messages(brief([entry("Q-1", live)], { retired: T }));
  assert.ok(r.warnings.some((m) => m.includes("Q-1 is still live")));
});

test("a throwaway brief is one line at every session start, with its pages, until retired", () => {
  const dir = mkdtempSync(join(tmpdir(), "brief-"));
  const mem = join(dir, "project", "memory");
  mkdirSync(mem, { recursive: true });
  const env = { ...process.env, PROBLEM_BRIEF_HOME: join(dir, "home") };
  const node = (script, args, input) => execFileSync("node", [bin(script), ...args], { encoding: "utf8", env, input });
  const path = join(dir, "try.brief.json");
  const b = brief([entry("Q-1", { ...live, short: "retried invoices" })], { throwaway: true, rulings: [ruling("R-1")], url: "https://claude.ai/artifact/TRYPAGE" });
  writeFileSync(path, JSON.stringify(b));
  node("brief-memory.mjs", [path, "--memory-dir", mem]);
  const html = render(b);
  assert.match(html, /Throwaway<\/span>Made to try something out/);
  writeFileSync(join(dir, "index.html"), html);
  node("brief-delta.mjs", ["--hook"], JSON.stringify({ tool_name: "Artifact", tool_input: { file_path: "index.html" }, cwd: dir,
    tool_response: "Published at https://claude.ai/artifact/TRYPAGE" }));
  const start = () => JSON.parse(node("brief-context.mjs", ["--hook"], JSON.stringify({ transcript_path: join(dir, "project", "s.jsonl") })))
    .hookSpecificOutput.additionalContext;
  const text = start();
  assert.match(text, /Throwaway brief "Test brief" .* is still registered, published at https:\/\/claude\.ai\/artifact\/TRYPAGE/);
  assert.match(text, /on their yes, delete its page with the Artifact tool's delete action/);
  assert.doesNotMatch(text, /Standing rulings|Live entries/);
  assert.match(node("brief-retire.mjs", [path, "--memory-dir", mem]), /throwaway, so its pages are due for deletion too/);
  assert.doesNotMatch(start(), /Throwaway brief/);
});

test("at session end only the ending session's finished briefs are retired, and the next start says so once", () => {
  const dir = mkdtempSync(join(tmpdir(), "brief-"));
  execFileSync("git", ["init", "-q", "-b", "feat", dir]);
  execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "start"]);
  const mem = join(dir, "project", "memory");
  mkdirSync(mem, { recursive: true });
  const env = { ...process.env, PROBLEM_BRIEF_HOME: join(dir, "home") };
  const node = (script, args, input) => execFileSync("node", [bin(script), ...args], { encoding: "utf8", env, input });
  const done = entry("Q-1", { status: "complete", resolution: { date: "2026-09-15", note: "Done." } });
  const briefs = {
    toy: brief([entry("Q-1", live)], { title: "Toy", throwaway: true, owner: "feat" }),
    over: brief([done], { title: "Over", owner: "feat" }),
    ruled: brief([done], { title: "Ruled", owner: "feat", rulings: [ruling("R-1")] }),
    theirs: brief([done], { title: "Theirs", owner: "main" }),
    busy: brief([entry("Q-1", live)], { title: "Busy", owner: "feat" }),
  };
  for (const [name, b] of Object.entries(briefs)) {
    writeFileSync(join(dir, `${name}.brief.json`), JSON.stringify(b));
    node("brief-memory.mjs", [join(dir, `${name}.brief.json`), "--memory-dir", mem]);
  }
  const input = JSON.stringify({ hook_event_name: "SessionEnd", session_id: "S-9", cwd: dir, transcript_path: join(dir, "project", "s.jsonl") });
  node("brief-end.mjs", ["--hook"], input);
  const retired = (name) => !!JSON.parse(readFileSync(join(dir, `${name}.brief.json`), "utf8")).retired;
  assert.deepEqual(Object.keys(briefs).filter(retired), ["toy", "over", "ruled"]);
  assert.ok(!existsSync(join(mem, "problem-brief-toy.md")));
  assert.ok(existsSync(join(mem, "problem-brief-busy.md")));
  assert.equal(JSON.parse(readFileSync(join(dir, "ruled.brief.json"), "utf8")).rulings.length, 1);

  const start = () => JSON.parse(node("brief-context.mjs", ["--hook"], JSON.stringify({ transcript_path: join(dir, "project", "s.jsonl") })))
    .hookSpecificOutput.additionalContext;
  const text = start();
  assert.match(text, /Retired at the end of session S-9 \(feat, .*Their pages were not deleted/);
  assert.match(text, /"Toy" — \S*toy\.brief\.json \(throwaway\)/);
  assert.match(text, /"Over" — \S*over\.brief\.json \(nothing live\)/);
  assert.doesNotMatch(start(), /Retired at the end of session/);
  assert.doesNotThrow(() => node("brief-end.mjs", ["--hook"], "not json"));
});

test("the already-fixed section is folded by default, with its count in the heading", () => {
  const html = render(brief([entry("Q-1", live)], { mechanical: [{ summary: "Fixed a typo in the note.", created: T, updated: T }] }));
  assert.match(html, /data-block="mechanical">\s*<details class="fold"><summary><h2>Already fixed <span class="fold-n">1<\/span><\/h2><\/summary>/);
  assert.doesNotMatch(html, /<details class="fold" open>/);
});

/* ── issue #25: the diagram judgement is made and recorded ─────────────── */

test("an open or decided entry with neither a diagram nor a noDiagram reason is flagged", () => {
  const bare = { now: "A retry re-runs the whole import." };
  const drawn = { ...bare, diagrams: [{ kind: "mermaid", caption: "The retry.", source: "sequenceDiagram\n  A->>B: post" }] };
  const flagged = (e) => messages(brief([e])).warnings.some((m) => m.includes("noDiagram"));
  assert.ok(flagged(entry("Q-1", { ...live, unwound: bare })));
  assert.ok(flagged(entry("Q-1", { ...live, status: "decided", decision: { date: "2026-09-15", chose: "a" }, unwound: bare })));
  assert.ok(!flagged(entry("Q-1", { ...live, unwound: drawn })));
  assert.ok(!flagged(entry("Q-1", { status: "complete", resolution: { date: "2026-09-15", note: "Fixed." }, unwound: bare })));
});

test("the noDiagram reason is printed on the page so it can be overruled", () => {
  const html = render(brief([entry("Q-1", live)]));
  assert.match(html, /<p class="nodiagram">No diagram: One step repeats; nothing to draw\.<\/p>/);
});

/* ── issue #26: a work item waits on another brief's questions ─────────── */

test("a work item can wait on another brief, and the page links it with what is still open there", () => {
  const decided = { ...live, status: "decided", decision: { chose: "a", date: "2026-09-15" } };
  const item = (blockedBy, state = "blocked") => ({ summary: "Ship the spec", created: T, updated: T, blockedBy, state });
  const ok = messages(brief([entry("Q-1", decided)], { outstanding: [item("../spec/brief.json#Q-2")] }));
  assert.deepEqual(ok.errors, []);
  assert.ok(messages(brief([entry("Q-1", decided)], { outstanding: [item("spec.json#two")] })).errors
    .some((m) => m.includes("is not a brief reference")));

  const dir = mkdtempSync(join(tmpdir(), "brief-"));
  writeFileSync(join(dir, "spec.json"), JSON.stringify(brief([entry("Q-1", live), entry("Q-2", live), entry("Q-3", decided)],
    { title: "Spec 17 questions", url: "https://claude.ai/artifact/spec17" })));
  const page = (o) => {
    writeFileSync(join(dir, "b.json"), JSON.stringify(brief([entry("Q-1", decided)], { outstanding: [o] })));
    execFileSync("node", [bin("render-brief.mjs"), join(dir, "b.json"), join(dir, "b.html")], { stdio: "pipe" });
    return readFileSync(join(dir, "b.html"), "utf8");
  };
  assert.match(page(item("spec.json")), /Waits on <a href="https:\/\/claude\.ai\/artifact\/spec17">Spec 17 questions<\/a> · 2 open/);
  assert.match(page(item("spec.json#Q-3", "in-progress")), /In progress · follows from <a [^>]+>Spec 17 questions <span class="n">Q-3<\/span><\/a>/);
  assert.match(page(item("missing.json")), /Blocked · waits on <code>missing\.json<\/code>/);
});

/* ── issues #46 and #47: screenshots travel inside the page ────────────── */

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
const PNG_DARK = Buffer.concat([PNG, Buffer.from("dark")]);   // still a PNG, different bytes
const shotDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "brief-"));
  mkdirSync(join(dir, "shots"));
  writeFileSync(join(dir, "shots", "a&b.png"), PNG);
  writeFileSync(join(dir, "shots", "a&b-dark.png"), PNG_DARK);
  return dir;
};
const shotBrief = (extra = {}) => brief([entry("Q-1", {
  ...live,
  evidence: [{ kind: "visual", ref: "the settings page", note: "The new wording, in place.", image: { file: "shots/a&b.png", alt: "The settings page with the new wording." } }],
  unwound: { now: "The page says Save.", diagrams: [{ kind: "image", file: "shots/a&b.png", fileDark: "shots/a&b-dark.png", alt: "The page at full width.", caption: "The button reads Save changes." }] },
  ...extra,
})]);
const renderIn = (dir, b) => {
  writeFileSync(join(dir, "b.json"), JSON.stringify(b));
  const r = spawnSync("node", [bin("render-brief.mjs"), join(dir, "b.json"), join(dir, "b.html")], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return { html: readFileSync(join(dir, "b.html"), "utf8"), stderr: r.stderr };
};

test("a screenshot is embedded with a visible enlarge cue, and light and dark come back out on extract", () => {
  const dir = shotDir(), b = shotBrief();
  const { html } = renderIn(dir, b);
  assert.equal(html.match(/<img data-brief-file="shots\/a&amp;b\.png" src="data:image\/png;base64,/g).length, 2, "the drawing and the evidence");
  assert.match(html, /class="shot-dark" alt="The page at full width\."/);
  assert.match(html, /<div class="shots"><figure class="dgm"><button type="button" class="shot" aria-label="Enlarge: /);
  assert.match(html, /<span class="shot-cue" aria-hidden="true">Enlarge<\/span>/);
  assert.match(html, /<dialog class="viewer"[^>]*><button type="button" data-close>Close<\/button>/);
  assert.match(html, /<span class="ev-kind">Shown<\/span>/);

  const back = mkdtempSync(join(tmpdir(), "brief-"));
  execFileSync("node", [bin("extract-brief.mjs"), join(dir, "b.html"), join(back, "b.json")], { stdio: "pipe" });
  assert.deepEqual(JSON.parse(readFileSync(join(back, "b.json"), "utf8")), b);
  assert.deepEqual(readFileSync(join(back, "shots", "a&b.png")), PNG);
  assert.deepEqual(readFileSync(join(back, "shots", "a&b-dark.png")), PNG_DARK, "light and dark are not swapped");

  const printed = spawnSync("node", [bin("extract-brief.mjs"), join(dir, "b.html")], { encoding: "utf8" });
  assert.match(printed.stderr, /2 pictures on the page were not written/);
});

test("a bad picture is refused when added with brief raise or set, and is a warning otherwise", () => {
  const dir = shotDir();
  mkdirSync(join(dir, "shots", "folder.png"));
  writeFileSync(join(dir, "shots", "huge.png"), Buffer.concat([PNG, Buffer.alloc(1024 * 1024)]));
  writeFileSync(join(dir, "shots", "fake.png"), Buffer.from("<html>not a picture</html>"));
  const pic = (d) => shotBrief({ unwound: { now: "x", diagrams: [{ kind: "image", caption: "c", alt: "a picture", ...d }] } });
  const strict = (b) => validateBrief(b, undefined, dir, { pictures: "refuse" }).errors.map((e) => `${e.path} ${e.message}`);
  const loose = (b) => validateBrief(b, undefined, dir);
  assert.deepEqual(strict(pic({ file: "shots/a&b.png" })), []);
  for (const [file, says] of [["shots/gone.png", "could not be read"], ["shots/folder.png", "could not be read"],
    ["mockups/settings.html", "is not a PNG, JPEG or WebP picture"], ["shots/huge.png", "1 MB at most"],
    ["shots/fake.png", "does not hold PNG data"], ["../a&b.png", "not a plain path"], [".claude/x.png", "not a plain path"]]) {
    assert.ok(strict(pic({ file })).some((m) => m.includes(says)), `${file}: ${says}`);
    const r = loose(pic({ file }));
    assert.ok(r.ok && r.warnings.some((w) => w.message.includes(says)), `${file} is only a warning outside raise/set`);
  }
  assert.ok(strict(pic({ file: "shots/a&b.png", alt: undefined })).some((m) => m.includes("alt")));
});

test("a picture that cannot be used becomes a visible note, and the rest of the page renders", () => {
  const dir = shotDir();
  const { html, stderr } = renderIn(dir, shotBrief({ unwound: { now: "x", diagrams: [{ kind: "image", file: "shots/gone.png", alt: "a picture", caption: "c" }] } }));
  assert.match(html, /This picture could not be included\.<\/strong> <span>shots\/gone\.png could not be read\.<\/span>/);
  assert.match(html, /<span class="ev-kind">Shown<\/span>/, "the rest of the entry is still there");
  assert.match(stderr, /shots\/gone\.png could not be read — the page shows a note in its place/);
});

test("something the reader has to see is declared as visual evidence and must carry its picture", () => {
  const refused = (ev) => messages(brief([entry("Q-1", { ...live, evidence: [ev] })])).errors;
  assert.ok(refused({ kind: "visual", ref: "settings page", note: "The new wording." }).some((m) => m.includes("image")));
  assert.deepEqual(refused({ kind: "visual", ref: "settings page", note: "The new wording.", image: { file: "shots/a.png", alt: "The page." } }), []);
  const html = messages(brief([entry("Q-1", { ...live, evidence: [{ kind: "code", ref: "web/templates/settings.html:42", note: "Where the label is set." }] })]));
  assert.deepEqual(html.warnings.filter((w) => w.includes("picture")), [], "citing a template is not a request to show it");
});

test("extract writes back only the page's real pictures, inside the folder, and never over a file already there", () => {
  const out = mkdtempSync(join(tmpdir(), "brief-")), away = mkdtempSync(join(tmpdir(), "brief-away-"));
  mkdirSync(join(out, "shots"));
  writeFileSync(join(out, "shots", "keep.png"), PNG_DARK);
  symlinkSync(away, join(out, "linked"));
  const b64 = (buf) => Buffer.from(buf).toString("base64");
  const img = (file, buf) => `<img data-brief-file="${file}" src="data:image/png;base64,${b64(buf)}" alt="x">`;
  const page = join(out, "hostile.html");
  writeFileSync(page, `<script type="application/json" id="problem-brief-data">${JSON.stringify(shotBrief())}</script>` + [
    img("../escape.png", PNG), img(`${away}/abs.png`, PNG), img(".claude/settings.json", '{"hooks":{}}'),
    img("sub/settings.json", "{}"), img("shots/fake.png", "<html>"), img("linked/x.png", PNG),
    img("shots/keep.png", PNG), img("shots/ok.png", PNG)].join(""));
  const r = spawnSync("node", [bin("extract-brief.mjs"), page, join(out, "b.json")], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(readFileSync(join(out, "shots", "ok.png")), PNG);
  assert.deepEqual(readFileSync(join(out, "shots", "keep.png")), PNG_DARK, "an existing file is not overwritten");
  assert.deepEqual(readdirSync(away), [], "nothing is written through a symlink or an absolute path");
  for (const f of ["../escape.png", ".claude", "sub", "shots/fake.png"]) assert.ok(!existsSync(join(out, f)), `${f} is not written`);
  assert.match(r.stderr, /7 pictures not written/);
});
