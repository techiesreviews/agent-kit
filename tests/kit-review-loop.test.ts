import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { kitEnv } from "./support/kit-env.ts";
// @ts-expect-error The kit's helpers are plain JavaScript without declarations.
import { modelsLine, isNit, ledgerRows, loopBriefSection, loopStop, parseMarks, prLine, renderLedger, secondLookRows, severityWord, stoppingFindings, unmarkedIds, waiverCheck, waiverRefusal, withIds } from "../review-loop.mjs";
// @ts-expect-error The kit's helpers are plain JavaScript without declarations.
import { findPreviousReview, reviewChain } from "../review-records.mjs";
// @ts-expect-error The kit's helpers are plain JavaScript without declarations.
import { findingsRecord, openFindings } from "../review-findings.mjs";

// The review loop (Lex, 2026-11-06; updated in TOOLS-682 to remove count-based caps): stop on nits, ids, ledger, PR line.
const finding = (severity: string | null, extra: Record<string, unknown> = {}) => ({ group: "Spec", severity, kind: "fault", text: `${severity ?? "unread"} finding with its evidence`, ...extra });
const gap = { group: "Validation gaps", severity: null, kind: null, text: "add a test" };

test("severity words: P0 and P1 are blockers, P2 a should, P3 and validation gaps nits; an unread severity is never a nit", () => {
  assert.deepEqual(["P0", "P1", "P2", "P3", null].map(severity => severityWord(finding(severity))), ["blocker", "blocker", "should", "nit", "blocker"]);
  assert.equal(severityWord(gap), "nit");
  assert.equal(isNit(finding("P3")), true); assert.equal(isNit(finding("P2")), false);
});

test("nits: a round that returns only nits needs no fix round, and neither do declined nits", () => {
  for (const rounds of [0, 1, 2, 3, 4]) {
    assert.deepEqual(stoppingFindings([finding("P3"), gap], rounds, false), [], `rounds ${rounds}`);
    assert.deepEqual(stoppingFindings([], rounds, true), []);
  }
  assert.equal(loopStop([finding("P3"), gap], 0, false), "nits");
  assert.equal(loopStop([], 0, false), "clean");
  // A blocker or a should still calls for a round while the budget lasts.
  const open = [finding("P2"), finding("P3")];
  assert.equal(stoppingFindings(open, 1, false).length, 1);
  assert.equal(loopStop(open, 1, false), null);
});

test("no round budget relaxation: blockers and shoulds keep blocking on every round; only nits end the loop", () => {
  const should = [finding("P2")], blocker = [finding("P1"), finding("P2")];
  // Blockers and shoulds always block regardless of round count or risk.
  for (const rounds of [0, 1, 3, 5, 10]) {
    assert.equal(stoppingFindings(should, rounds, false).length, 1);
    assert.equal(stoppingFindings(blocker, rounds, false).length, 2);
    assert.equal(loopStop(should, rounds, false), null);
    assert.equal(loopStop(blocker, rounds, true), null);
  }
  // Nits alone still stop the loop early.
  assert.deepEqual(stoppingFindings([finding("P3")], 3, true), []);
  assert.equal(loopStop([finding("P3")], 3, true), "nits");
});

test("later rounds: ids, marks and the brief section of a later round", () => {
  const ids = withIds([finding("P1"), finding("P3")], 2);
  assert.deepEqual(ids.map(item => item.id), ["R2-1", "R2-2"]);
  const marks = parseMarks("REVIEW_STATUS: complete\nPrevious findings:\n- R1-1: resolved\nR1-2: still open (P2): the retry still loses the second write\n`R1-3`: still open\n\nDefects: none\n");
  assert.deepEqual([...marks.entries()], [["R1-1", { status: "resolved", severity: null, reason: "" }], ["R1-2", { status: "open", severity: "P2", reason: "the retry still loses the second write" }], ["R1-3", { status: "open", severity: null, reason: "" }]]);
  assert.deepEqual(unmarkedIds(["R1-1", "R1-2", "R1-4"], marks), ["R1-4"]);
  const section = loopBriefSection({ round: 2, previousHead: "abc1234", currentHead: "def5678", open: withIds([finding("P1")], 1) });
  assert.match(section, /^## Review loop: review round 2, after 1 fix round$/m);
  assert.doesNotMatch(section, /at most \d+ fix rounds/);
  assert.match(loopBriefSection({ round: 4, previousHead: "a", currentHead: "b", open: [] }), /review round 4, after 3 fix rounds$/m);
  assert.match(loopBriefSection({ round: 2, previousHead: "same", currentHead: "same", open: withIds([finding("P1")], 1) }), /No commit came after the last review/);
  assert.match(section, /Review only the code changed since abc1234 \(the `Changes since the last review` file named in the scope note\)/);
  assert.match(loopBriefSection({ round: 2, limit: 3, previousHead: "a", currentHead: "b", open: [{ id: "R1-2", group: "Validation gaps", severity: null, kind: null, text: "add a test" }] }), /- R1-2 \(validation gap\): add a test/);
  assert.match(section, /- R1-1 \(P1 fault\): P1 finding with its evidence/);
  assert.match(section, /`<id>: resolved` or `<id>: still open \(<its severity, or gap for a validation gap>\): <reason>`/);
  assert.match(section, /start no subagents/);
  assert.doesNotMatch(section, /and is run again|\. A review that leaves an id out is incomplete and is run again/);
  assert.match(section, /rejected as incomplete and is not reused; it has to be run again/);
});

test("ledger and PR line: the ledger holds only what a review wrote, and the PR line is exact", () => {
  const chain = [
    { round: 1, findings: withIds([finding("P1"), finding("P2"), finding("P3")], 1), marks: new Map() },
    { round: 2, findings: withIds([finding("P2")], 2), marks: new Map([["R1-1", { status: "resolved", reason: "" }], ["R1-2", { status: "open", reason: "still drops on retry" }]]) },
  ];
  const rows = ledgerRows(chain);
  assert.deepEqual(rows, [
    { id: "R1-1", severity: "blocker", outcome: "resolved" },
    { id: "R1-2", severity: "should", outcome: "still open: still drops on retry" },
    { id: "R1-3", severity: "nit", outcome: "not marked by the next review" },
    { id: "R2-1", severity: "should", outcome: "open at the end" },
  ]);
  const table = renderLedger(rows);
  assert.match(table, /^\| id \| severity \| outcome \|$/m);
  assert.match(table, /^\| R1-3 \| nit \| not marked by the next review \|$/m);
  assert.equal(renderLedger([]), "Findings ledger: none.");
  assert.equal(prLine({ rounds: 2, model: "claude-opus-5-5" }), "Reviewed with review-loop: 2 rounds with claude-opus-5-5. Verdict: approved");
  assert.equal(prLine({ rounds: 1, model: "m" }), "Reviewed with review-loop: 1 round with m. Verdict: approved");
  assert.equal(prLine({ rounds: 3, model: "m", verdict: "not approved (budget used, 1 finding waived by the lead)" }), "Reviewed with review-loop: 3 rounds with m. Verdict: not approved (budget used, 1 finding waived by the lead)");
});

test("the chain of reviews is read from the evidence folders: findings.json and each result.md", t => {
  const dir = mkdtempSync(join(tmpdir(), "kit-loop-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const save = (name: string, record: object, result: string) => {
    mkdirSync(join(dir, name));
    writeFileSync(join(dir, name, "findings.json"), JSON.stringify(record));
    writeFileSync(join(dir, name, "result.md"), result);
  };
  save("20261106T100000Z", { round: 1, model: "claude-opus-5-5", head: "a1", findings: withIds([finding("P1")], 1) }, "REVIEW_STATUS: complete\nDefects: x\n");
  save("20261106T101000Z", { round: 2, model: "claude-opus-5-5", head: "b2", previous: "20261106T100000Z", findings: [] }, "REVIEW_STATUS: complete\nPrevious findings:\nR1-1: resolved\nDefects: none\n");
  const chain = reviewChain(join(dir, "20261106T101000Z"));
  assert.deepEqual(chain.map(record => record.round), [1, 2]);
  assert.deepEqual(ledgerRows(chain), [{ id: "R1-1", severity: "blocker", outcome: "resolved" }]);
  assert.deepEqual(reviewChain(join(dir, "nowhere")), []);
});

test("a \"still open\" mark is an open finding (it blocks), a resolved one is not, and a mark's severity is kept", () => {
  const report = (marks: string) => `REVIEW_STATUS: complete\nPrevious findings:\n${marks}\nDefects: none\nValidation gaps: none.\n`;
  const stillOpen = openFindings(report("R1-1: still open: the save still drops data")).findings;
  assert.deepEqual(stillOpen.map((item: { group: string; severity: string | null; text: string }) => [item.group, item.severity, item.text]), [["Previous findings", null, "R1-1 still open: the save still drops data"]]);
  assert.equal(severityWord(stillOpen[0]), "blocker", "an unread severity fails closed");
  const should = openFindings(report("R1-2: still open (P2): rare path")).findings;
  assert.equal(severityWord(should[0]), "should");
  assert.deepEqual(openFindings(report("R1-1: resolved\nR1-2: resolved")).findings, []);
  assert.deepEqual(stoppingFindings(stillOpen, 1, false).length, 1);
});

test("old saved reviews without ids get the ids a new one would have", t => {
  const dir = mkdtempSync(join(tmpdir(), "kit-loop-old-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "r1"));
  writeFileSync(join(dir, "r1", "findings.json"), JSON.stringify({ model: "m", head: "h", findings: [{ group: "Spec", severity: "P2", kind: "fault", text: "x" }] }));
  writeFileSync(join(dir, "r1", "result.md"), "REVIEW_STATUS: complete\nDefects: x\n");
  assert.deepEqual(ledgerRows(reviewChain(join(dir, "r1"))), [{ id: "R1-1", severity: "should", outcome: "open at the end" }]);
});

test("a validation gap marked still open stays a gap (a nit); a should stays blocking regardless of round count", () => {
  const gapMark = openFindings("REVIEW_STATUS: complete\nPrevious findings:\nR1-2: still open (gap): add a test\nDefects: none\nValidation gaps: none.\n").findings;
  assert.deepEqual(gapMark.map((item: { group: string; severity: string | null }) => [item.group, item.severity]), [["Validation gaps", null]]);
  assert.equal(severityWord(gapMark[0]), "nit");
  assert.deepEqual(stoppingFindings(gapMark, 0, false), []);
  const noReason = openFindings("REVIEW_STATUS: complete\nPrevious findings:\nR1-1: still open (P2)\nDefects: none\nValidation gaps: none.\n").findings;
  assert.equal(stoppingFindings(noReason, 2, true).length, 1);
  assert.equal(stoppingFindings(noReason, 3, true).length, 1, "should stays blocking on later rounds");
  assert.equal(stoppingFindings(openFindings("REVIEW_STATUS: complete\nPrevious findings:\nR1-1: still open (P2): the retry drops a write\nDefects: none\nValidation gaps: none.\n").findings, 3, true).length, 1);
});

test("the ledger links a carried finding to its first id: one row, the latest outcome", () => {
  const chain = [
    { round: 1, findings: withIds([finding("P1")], 1), marks: new Map() },
    { round: 2, findings: [{ id: "R2-1", group: "Previous findings", severity: "P1", text: "R1-1 still open: drops" }], marks: new Map([["R1-1", { status: "open", severity: "P1", reason: "drops" }]]) },
    { round: 3, findings: [], marks: new Map([["R2-1", { status: "resolved", severity: null, reason: "" }]]) },
  ];
  assert.deepEqual(ledgerRows(chain), [{ id: "R1-1", severity: "blocker", outcome: "resolved" }]);
  // Still open at the last round: one row with the reason.
  assert.deepEqual(ledgerRows(chain.slice(0, 2)), [{ id: "R1-1", severity: "blocker", outcome: "still open: drops" }]);
});

test("blockers and shoulds both keep blocking on every round", () => {
  const mark = (severity: string) => openFindings(`REVIEW_STATUS: complete\nPrevious findings:\nR1-1: still open${severity}\nDefects: none\nValidation gaps: none.\n`).findings;
  assert.equal(stoppingFindings(mark(" (P1)"), 3, true).length, 1);
  assert.equal(stoppingFindings(mark(""), 4, true).length, 1, "an unread severity is a blocker");
  assert.equal(stoppingFindings(mark(" (P2)"), 3, true).length, 1);
});

test("a carried validation gap is one ledger row, not two", () => {
  const chain = [
    { round: 1, findings: [{ id: "R1-2", group: "Validation gaps", severity: null, kind: null, text: "add a test" }], marks: new Map() },
    { round: 2, findings: [{ id: "R2-1", group: "Validation gaps", severity: null, kind: null, text: "R1-2 still open: add a test" }], marks: new Map([["R1-2", { status: "open", severity: "GAP", reason: "add a test" }]]) },
    { round: 3, findings: [], marks: new Map([["R2-1", { status: "resolved", severity: null, reason: "" }]]) },
  ];
  assert.deepEqual(ledgerRows(chain), [{ id: "R1-2", severity: "nit", outcome: "resolved" }]);
});

test("a later round answers only its own branch's history: a branch cut from a reviewed head, or a rebased one, starts at round 1", t => {
  const dir = mkdtempSync(join(tmpdir(), "kit-prev-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => spawnSync("git", ["-C", dir, "-c", "user.name=T", "-c", "user.email=t@t", ...args], { encoding: "utf8" });
  git("init", "-q", "-b", "main"); writeFileSync(join(dir, "a"), "1\n"); git("add", "."); git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD").stdout.trim();
  git("checkout", "-qb", "feature"); writeFileSync(join(dir, "a"), "2\n"); git("commit", "-qam", "work");
  const reviewed = git("rev-parse", "HEAD").stdout.trim();
  const parent = join(dir, "reviews"); mkdirSync(join(parent, "20261106T100000Z"), { recursive: true });
  writeFileSync(join(parent, "20261106T100000Z", "refs.txt"), `${reviewed}\n${base}\n`);
  writeFileSync(join(parent, "20261106T100000Z", "findings.json"), JSON.stringify({ round: 1, branch: "feature", model: "m", head: reviewed, findings: withIds([finding("P1")], 1) }));
  writeFileSync(join(dir, "a"), "3\n"); git("commit", "-qam", "fix");
  const head = git("rev-parse", "HEAD").stdout.trim();
  assert.equal(findPreviousReview(parent, { head, base, root: dir, branch: "feature" })?.round, 1, "the same branch answers its review");
  assert.equal(findPreviousReview(parent, { head, base, root: dir, branch: "stacked-on-feature" }), null, "another branch starts at round 1");
  // A rebase leaves the old head out of the history: no earlier review to answer.
  git("checkout", "-q", "main"); writeFileSync(join(dir, "b"), "x\n"); git("add", "."); git("commit", "-qm", "main moved");
  git("checkout", "-qb", "rebuilt"); writeFileSync(join(dir, "a"), "2b\n"); git("commit", "-qam", "same work again");
  const rebuilt = git("rev-parse", "HEAD").stdout.trim(), newBase = git("rev-parse", "main").stdout.trim();
  assert.equal(findPreviousReview(parent, { head: rebuilt, base: newBase, root: dir, branch: "feature" }), null);
});

// Follow-ups of the review loop (TOOLS-13): items 1, 2 and 10.
const marksReport = (marks: string) => `REVIEW_STATUS: complete\nPrevious findings:\n${marks}\nDefects: none\nValidation gaps: none.\n`;
const earlier = [{ id: "R1-2", group: "Spec", severity: "P2", kind: "fault", text: "file.txt:4 — P2 fault: the retry loses the second write when the first fails." }];

test("a \"still open\" mark keeps the original finding text, beside the reviewer's reason", () => {
  const [carried] = openFindings(marksReport("R1-2: still open (P2): the retry still loses it"), earlier).findings;
  assert.match(carried.text, /^R1-2 still open: the retry still loses it/);
  assert.ok(carried.text.includes("file.txt:4 — P2 fault: the retry loses the second write when the first fails."), carried.text);
  assert.equal(carried.severity, "P2");
  // It is still a carried finding (the ledger and the rounds find it by its start), and without the earlier text nothing is added.
  assert.match(carried.text, /^R\d+-\d+ still open/);
  assert.equal(openFindings(marksReport("R1-2: still open (P2): rare path")).findings[0].text, "R1-2 still open: rare path");
  assert.equal(openFindings(marksReport("R1-2: still open (P2): rare path"), [{ id: "R1-9", text: "other" }]).findings[0].text, "R1-2 still open: rare path");
  // A still-open P2 stays blocking on later rounds regardless of round count.
  const noReason = openFindings(marksReport("R1-2: still open (P2)"), earlier).findings;
  assert.ok(noReason[0].text.includes("the retry loses the second write"));
  assert.equal(stoppingFindings(noReason, 3, true).length, 1);
  assert.equal(stoppingFindings(openFindings(marksReport("R1-2: still open (P2): drops it"), earlier).findings, 3, true).length, 1);
});

test("a finding carried over twice keeps its first text once, not a copy inside a copy", () => {
  const first = openFindings(marksReport("R1-2: still open (P2): still drops"), earlier).findings[0];
  const second = openFindings(marksReport("R2-1: still open (P2): still drops"), [{ ...first, id: "R2-1" }]).findings[0];
  assert.ok(second.text.startsWith("R2-1 still open: still drops"), second.text);
  assert.equal(second.text.split("the retry loses the second write").length, 2, "the first text is there exactly once");
  assert.equal(second.text.includes("still open: still drops (original"), true);
  assert.ok(!second.text.includes("R1-2 still open"), second.text);
});

test("the saved record keeps a carried finding's original text, and the next round's brief shows it", () => {
  const record = findingsRecord(marksReport("R1-2: still open (P2): still drops"), { round: 2 }, earlier);
  assert.ok(record.findings[0].text.includes("the retry loses the second write"));
  assert.equal(record.findings[0].id, "R2-1");
  const section = loopBriefSection({ round: 3, limit: 3, previousHead: "a", currentHead: "b", open: record.findings });
  assert.ok(section.includes("the retry loses the second write when the first fails."), section);
});

test("the ledger shows a finding's current severity: a reviewer's later mark wins over the first rating", () => {
  const nit = { id: "R1-1", group: "Spec", severity: "P3", kind: "fault", text: "a.ts:1 — P3 fault: rare" };
  const chain = [
    { round: 1, findings: [nit], marks: new Map() },
    { round: 2, findings: [{ id: "R2-1", group: "Previous findings", severity: "P1", kind: "unsorted", text: "R1-1 still open: it drops data" }], marks: new Map([["R1-1", { status: "open", severity: "P1", reason: "it drops data" }]]) },
  ];
  assert.deepEqual(ledgerRows(chain), [{ id: "R1-1", severity: "blocker", outcome: "still open: it drops data" }]);
  // Resolved later: the row keeps the last severity a review gave it.
  assert.deepEqual(ledgerRows([...chain, { round: 3, findings: [], marks: new Map([["R2-1", { status: "resolved", severity: null, reason: "" }]]) }]), [{ id: "R1-1", severity: "blocker", outcome: "resolved" }]);
  // Downgraded: a blocker marked still open as P3 is a nit in the ledger.
  const down = [{ round: 1, findings: [{ ...nit, severity: "P1" }], marks: new Map() },
    { round: 2, findings: [{ id: "R2-1", group: "Previous findings", severity: "P3", kind: "unsorted", text: "R1-1 still open: rare path only" }], marks: new Map([["R1-1", { status: "open", severity: "P3", reason: "rare path only" }]]) },
    { round: 3, findings: [], marks: new Map([["R2-1", { status: "open", severity: "P2", reason: "slightly worse" }]]) }];
  assert.deepEqual(ledgerRows(down.slice(0, 2)), [{ id: "R1-1", severity: "nit", outcome: "still open: rare path only" }]);
  // A mark that ends the chain for lack of a carried finding still gives its severity.
  assert.deepEqual(ledgerRows(down), [{ id: "R1-1", severity: "should", outcome: "still open: slightly worse" }]);
});

test("a same-head rerun's brief lists the builder's declined findings itself, or says none were recorded", () => {
  const open = withIds([finding("P1")], 1);
  const declined = [{ text: "file.txt:1 — P2 style: rename it", reason: "the spec keeps the name", round: 1 }];
  const listed = loopBriefSection({ round: 2, limit: 3, previousHead: "same", currentHead: "same", open, declined });
  assert.match(listed, /Declined by the builder \(with reasons\):\n- file\.txt:1 — P2 style: rename it — reason: the spec keeps the name/);
  assert.match(listed, /its declined findings and their reasons are listed below/);
  assert.doesNotMatch(listed, /are in this brief/);
  // None known: the brief never points at a list that is not there.
  const none = loopBriefSection({ round: 2, limit: 3, previousHead: "same", currentHead: "same", open });
  assert.match(none, /No commit came after the last review/);
  assert.match(none, /no declined finding was recorded/);
  assert.doesNotMatch(none, /their reasons are (?:in this brief|listed below)/);
  // A changed head never claims declined findings are there.
  assert.doesNotMatch(loopBriefSection({ round: 2, limit: 3, previousHead: "a", currentHead: "b", open }), /declined/);
});

test("the ledger keeps the severity known so far when a mark names none or the next review leaves the finding out", () => {
  const p1 = { id: "R1-1", group: "Spec", severity: "P1", kind: "fault", text: "a.ts:1 — P1 fault: drops data" };
  // A carried finding with no severity and a mark with no severity: the row stays a blocker, as its first rating was.
  const unnamed = [{ round: 1, findings: [p1], marks: new Map() },
    { round: 2, findings: [{ id: "R2-1", group: "Previous findings", severity: null, kind: "unsorted", text: "R1-1 still open: still drops" }], marks: new Map([["R1-1", { status: "open", severity: null, reason: "still drops" }]]) }];
  assert.deepEqual(ledgerRows(unnamed), [{ id: "R1-1", severity: "blocker", outcome: "still open: still drops" }]);
  // Same with a should: it stays a should, not a blocker (the severity known so far, not the gate's fail-closed reading).
  const should = [{ round: 1, findings: [{ ...p1, severity: "P2" }], marks: new Map() }, unnamed[1]];
  assert.deepEqual(ledgerRows(should), [{ id: "R1-1", severity: "should", outcome: "still open: still drops" }]);
  // The next review leaves the finding unmarked: its first severity and the outcome "not marked".
  assert.deepEqual(ledgerRows([unnamed[0], { round: 2, findings: [], marks: new Map() }]), [{ id: "R1-1", severity: "blocker", outcome: "not marked by the next review" }]);
});

test("second-look rows: ids say second look; the outcome says what the landing did with each finding", () => {
  const should = finding("P2", { text: "a.ts:1 P2 a should" }), nit = finding("P3", { text: "b.ts:2 P3 a nit" }), blocker = finding("P1", { text: "c.ts:3 P1 a blocker" });
  assert.deepEqual(secondLookRows([should, nit, blocker], { waived: [blocker] }), [
    { id: "SL-1", severity: "should", outcome: "open, follow-up for Lex (second look): a.ts:1 P2 a should" },
    { id: "SL-2", severity: "nit", outcome: "follow-up, nit (second look): b.ts:2 P3 a nit" },
    { id: "SL-3", severity: "blocker", outcome: "open, waived by the lead (second look): c.ts:3 P1 a blocker" }]);
  assert.deepEqual(secondLookRows([]), []);
});

test("a lead's review answers the builder's rounds of the same branch (another owner's folder), and only that branch's", t => {
  const dir = mkdtempSync(join(tmpdir(), "kit-prev-owner-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => spawnSync("git", ["-C", dir, "-c", "user.name=T", "-c", "user.email=t@t", ...args], { encoding: "utf8" });
  git("init", "-q", "-b", "main"); writeFileSync(join(dir, "a"), "1\n"); git("add", "."); git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD").stdout.trim();
  git("checkout", "-qb", "feature"); writeFileSync(join(dir, "a"), "2\n"); git("commit", "-qam", "work");
  const reviewed = git("rev-parse", "HEAD").stdout.trim();
  const reviews = join(dir, "reviews"), builder = join(reviews, "builder"), lead = join(reviews, "lead");
  mkdirSync(join(builder, "20261106T100000Z"), { recursive: true }); mkdirSync(lead, { recursive: true });
  const save = (branch: string | undefined) => {
    writeFileSync(join(builder, "20261106T100000Z", "refs.txt"), `${reviewed}\n${base}\n`);
    writeFileSync(join(builder, "20261106T100000Z", "findings.json"), JSON.stringify({ round: 2, ...(branch ? { branch } : {}), model: "m", head: reviewed, findings: withIds([finding("P1")], 2) }));
  };
  const options = (branch: string, others: string[]) => ({ head: reviewed, base, root: dir, branch, otherOwners: others });
  save("feature");
  const found = findPreviousReview(lead, options("feature", [builder]));
  assert.equal(found?.round, 2);
  assert.equal(found?.name, "../builder/20261106T100000Z", "named by a path that reviewChain can follow from the lead's folder");
  assert.equal(findPreviousReview(lead, options("feature", [])), null, "without other owners nothing changes");
  assert.equal(findPreviousReview(lead, options("another", [builder])), null, "another branch is never answered");
  save(undefined);
  assert.equal(findPreviousReview(lead, options("feature", [builder])), null, "another owner's review must name the branch");
  // The newest review of the branch answers, whichever owner saved it; on the same timestamp the owner's own wins.
  const saveAt = (folder: string, name: string, round: number) => {
    mkdirSync(join(folder, name), { recursive: true });
    writeFileSync(join(folder, name, "refs.txt"), `${reviewed}\n${base}\n`);
    writeFileSync(join(folder, name, "findings.json"), JSON.stringify({ round, branch: "feature", model: "m", head: reviewed, findings: withIds([finding("P1")], round) }));
  };
  save("feature");
  saveAt(lead, "20261105T100000Z", 1);
  assert.equal(findPreviousReview(lead, options("feature", [builder]))?.name, "../builder/20261106T100000Z", "the builder's is newer");
  saveAt(lead, "20261106T110000Z", 3);
  assert.equal(findPreviousReview(lead, options("feature", [builder]))?.name, "20261106T110000Z", "the lead's own is newer");
  saveAt(lead, "20261106T100000Z", 2);
  assert.equal(findPreviousReview(lead, options("feature", [builder]))?.name, "20261106T110000Z");
  rmSync(join(lead, "20261106T110000Z"), { recursive: true });
  assert.equal(findPreviousReview(lead, options("feature", [builder]))?.name, "20261106T100000Z", "on the same timestamp the owner's own wins");
  for (const name of ["20261105T100000Z", "20261106T100000Z"]) rmSync(join(lead, name), { recursive: true });
  // The chain follows the link out of the lead's own folder.
  save("feature");
  mkdirSync(join(lead, "20261107T100000Z"));
  writeFileSync(join(lead, "20261107T100000Z", "findings.json"), JSON.stringify({ round: 3, previous: found?.name, model: "m2", head: reviewed, findings: [] }));
  assert.deepEqual(reviewChain(join(lead, "20261107T100000Z")).map((record: { round: number }) => record.round), [2, 3]);
});

test("the PR line names every model the rounds used, in order, and says so when none is known", () => {
  const round = (model?: string) => ({ model, findings: [], marks: new Map() });
  assert.equal(modelsLine([round("a"), round("a")]), "a");
  assert.equal(modelsLine([round("a"), round("b"), round("a")]), "a and b");
  assert.equal(modelsLine([round("a"), round("b"), round("c")]), "a, b and c");
  assert.equal(modelsLine([round(), round()]), "unknown model");
  assert.equal(modelsLine([round(), round("b")]), "b");
  assert.equal(prLine({ rounds: 2, model: modelsLine([round("a"), round("b")]) }), "Reviewed with review-loop: 2 rounds with a and b. Verdict: approved");
});

test("a long reason on a \"still open\" mark is cut, so the brief line still holds the start of the original finding", () => {
  const [carried] = openFindings(marksReport(`R1-2: still open (P2): ${"because ".repeat(100)}`), earlier).findings;
  const section = loopBriefSection({ round: 2, limit: 3, previousHead: "a", currentHead: "b", open: [{ id: "R2-1", ...carried }] });
  assert.ok(section.includes("file.txt:4 — P2 fault: the retry loses the second write when the first fails."), "the original finding survives a long reason");
  assert.match(carried.text, /^R1-2 still open: (?:because ){10,}/, "the reason is still there, cut");
});

test("waiver: names by id anywhere in the text, or by a leading count; ids win; a bare reason names nothing", () => {
  const open = [{ id: "R1-1" }, { id: "R1-10" }, { id: "SL-1" }];
  assert.deepEqual(waiverCheck("R1-1 and SL-1: accepted", open), { mode: "ids", unnamed: [{ id: "R1-10" }] });
  assert.deepEqual(waiverCheck("accepted (r1-10, R1-1, SL-1)", open), { mode: "ids", unnamed: [] });
  // An id is a whole token: R1-1 is not named by R1-10, and SL-1 is not named by XSL-1.
  assert.deepEqual(waiverCheck("R1-10: accepted", [{ id: "R1-1" }, { id: "R1-10" }]), { mode: "ids", unnamed: [{ id: "R1-1" }] });
  assert.deepEqual(waiverCheck("XSL-1: accepted", [{ id: "SL-1" }]), { mode: "none", unnamed: [{ id: "SL-1" }] });
  assert.deepEqual(waiverCheck("3 findings: accepted", open), { mode: "count", count: 3, unnamed: [] });
  assert.deepEqual(waiverCheck("1 open finding: accepted", open), { mode: "count", count: 1, unnamed: [] });
  assert.deepEqual(waiverCheck("3 findings: R1-1 is the one", open), { mode: "ids", unnamed: [{ id: "R1-10" }, { id: "SL-1" }] });
  assert.equal(waiverCheck("accepted, there were 3 findings", open).mode, "none");
  assert.deepEqual(waiverCheck("Lex accepted it", open).unnamed, open);
  assert.deepEqual(waiverCheck(undefined, open).unnamed, open);
});

test("waiver: the refusal lists each finding with its id and severity, and says how to name them", () => {
  const open = [{ id: "R1-1", severity: "P2", text: "a.ts:1   P2 the first\ndefect" }, { id: "SL-1", severity: "", text: "b.ts:2 no severity" }];
  const text = waiverRefusal({ mode: "none", open });
  assert.match(text, /^The --waive reason does not name 2 open findings above P3:$/m);
  assert.match(text, /^- R1-1 \(P2\): a\.ts:1 P2 the first defect$/m);
  assert.match(text, /^- SL-1 \(no severity\): b\.ts:2 no severity$/m);
  assert.match(text, /Name each id in --waive, or start it with the number of findings/);
  assert.match(waiverRefusal({ mode: "ids", open: [open[0]] }), /^The --waive reason does not name 1 open finding above P3:$/m);
  assert.match(waiverRefusal({ mode: "count", count: 1, open }), /^The --waive reason says 1 finding, but 2 open findings above P3 would be waived:$/m);
  const many = Array.from({ length: 20 }, (_, index) => ({ id: `R1-${index + 1}`, severity: "P2", text: "x" }));
  assert.match(waiverRefusal({ mode: "none", open: many }), /^- … and 5 more$/m);
});

test("waiver: a carried finding is named by its newest id or by an id the ledger keeps for it", () => {
  const open = [{ id: "R3-1", aliases: ["R2-1", "R1-1"], text: "x" }, { id: "SL-1", text: "y" }];
  assert.deepEqual(waiverCheck("R1-1 and SL-1", open).unnamed, []);
  assert.deepEqual(waiverCheck("R3-1", open).unnamed.map((item: { id: string }) => item.id), ["SL-1"]);
  assert.match(waiverRefusal({ mode: "ids", open: [open[0]] }), /^- R3-1 \(the ledger's R1-1\) \(no severity\): x$/m);
});

test("a waiver given as several reasons: ids anywhere in any of them, and counts that start each one add up", () => {
  const open = [{ id: "R1-1" }, { id: "SL-1" }];
  assert.deepEqual(waiverCheck(["R1-1: fine", "SL-1: also fine"], open), { mode: "ids", unnamed: [] });
  assert.deepEqual(waiverCheck(["R1-1: fine", "nothing named"], open), { mode: "ids", unnamed: [{ id: "SL-1" }] });
  assert.deepEqual(waiverCheck(["1 finding: one", "2 findings: two"], open), { mode: "count", count: 3, unnamed: [] });
  assert.deepEqual(waiverCheck(["no names", "none here"], open), { mode: "none", unnamed: open });
  // One reason works as before.
  assert.deepEqual(waiverCheck("2 findings: both", open), { mode: "count", count: 2, unnamed: [] });
});

// A fake release branch (TOOLS-310): dev and main, and kit pr's own cut, dev with origin/main merged in by "Merge origin/main into the release cut".
function releaseRepo(t: { after: (fn: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), "kit-recut-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // A temporary HOME and XDG folders (kitEnv), and no machine git config: no signing or hooks of the person running the tests.
  const env = { ...kitEnv(), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
  const git = (...args: string[]) => spawnSync("git", ["-C", dir, "-c", "user.name=T", "-c", "user.email=t@t", ...args], { encoding: "utf8", env }).stdout.trim();
  git("init", "-q", "-b", "main"); writeFileSync(join(dir, "a"), "1\n"); git("add", "."); git("commit", "-qm", "base");
  git("checkout", "-qb", "dev"); writeFileSync(join(dir, "d"), "dev 1\n"); git("add", "."); git("commit", "-qm", "landed one");
  git("checkout", "-q", "main"); writeFileSync(join(dir, "h"), "hotfix\n"); git("add", "."); git("commit", "-qm", "hotfix");
  const main = git("rev-parse", "HEAD");
  const cut = () => { git("checkout", "-q", "--detach", "dev"); git("merge", "-q", "--no-edit", "-m", "Merge origin/main into the release cut", main); return git("rev-parse", "HEAD"); };
  const first = cut();
  git("checkout", "-q", "dev"); writeFileSync(join(dir, "d"), "dev 2\n"); git("commit", "-qam", "landed two");
  const second = cut();
  // A merge that is not kit's release cut, with the same parents: never an earlier cut.
  git("checkout", "-q", "--detach", "dev~1"); git("merge", "-q", "--no-edit", "-m", "Some other merge", main);
  const other = git("rev-parse", "HEAD");
  return { dir, git, main, first, second, other };
}

test("a re-cut after dev changed answers the review of the earlier release cut: a later round on what changed, not round 1 again (TOOLS-310)", t => {
  const { dir, main, first, second, other } = releaseRepo(t);
  const parent = join(dir, "reviews"), folder = join(parent, "20261116T100000Z"); mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "refs.txt"), `${first}\n${main}\n`);
  writeFileSync(join(folder, "findings.json"), JSON.stringify({ round: 1, branch: "release/cut", model: "m", head: first, findings: withIds([finding("P2")], 1) }));
  const previous = findPreviousReview(parent, { head: second, base: main, root: dir, branch: "release/cut" });
  assert.equal(previous?.head, first, "the earlier cut is the review this round answers");
  assert.equal(previous?.round, 1);
  // Only kit's own cut counts: a merge of the same parents under another subject is no earlier cut.
  writeFileSync(join(folder, "refs.txt"), `${other}\n${main}\n`);
  assert.equal(findPreviousReview(parent, { head: second, base: main, root: dir, branch: "release/cut" }), null);
});

test("a cut of a release that went out is never an earlier cut of the next release: its review stays with it (TOOLS-310)", t => {
  const { dir, git, first, second } = releaseRepo(t);
  // The second cut lands on main; the next release is cut from a newer dev, with the new main merged in.
  git("checkout", "-q", "main"); git("merge", "-q", "--ff-only", second);
  const released = git("rev-parse", "HEAD");
  git("checkout", "-q", "dev"); writeFileSync(join(dir, "d"), "dev 3\n"); git("commit", "-qam", "landed three");
  git("checkout", "-q", "--detach", "dev"); git("merge", "-q", "--no-edit", "-m", "Merge origin/main into the release cut", released);
  const next = git("rev-parse", "HEAD");
  const parent = join(dir, "reviews"), claude = join(parent, "20261116T100000Z"); mkdirSync(claude, { recursive: true });
  writeFileSync(join(claude, "refs.txt"), `${first}\n${released}\n`);
  writeFileSync(join(claude, "findings.json"), JSON.stringify({ round: 1, branch: "release/cut", model: "m", head: first, findings: withIds([finding("P2")], 1) }));
  assert.equal(findPreviousReview(parent, { head: next, base: released, root: dir, branch: "release/cut" }), null);
});

test("unused review-count cap helpers are removed while old record readers stay intact", async t => {
  const [loopMod, findingsMod, recordsMod] = await Promise.all([
    import("../review-loop.mjs"),
    import("../review-findings.mjs"),
    import("../review-records.mjs"),
  ]);
  for (const name of ["budgetReport", "fixRoundsDone", "branchRisk", "riskyChange"]) {
    assert.equal(Object.hasOwn(loopMod, name), false, `review-loop.mjs must not export dead ${name}`);
  }
  for (const name of ["FIX_ROUNDS", "afterFixRounds", "completedFixRounds"]) {
    assert.equal(Object.hasOwn(findingsMod, name), false, `review-findings.mjs must not export dead ${name}`);
  }
  for (const name of ["earlierSecondLooks", "gptLookDone"]) {
    assert.equal(Object.hasOwn(recordsMod, name), false, `review-records.mjs must not export dead ${name}`);
  }
  // Old saved records (pre-TOOLS-682 findings.json without finding ids, legacy declined & second-look.json fields) still load.
  const dir = mkdtempSync(join(tmpdir(), "kit-legacy-records-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const r1 = join(dir, "20261101T100000Z");
  mkdirSync(r1, { recursive: true });
  writeFileSync(join(r1, "findings.json"), JSON.stringify({
    round: 1, model: "claude-opus-5-4", head: "a".repeat(40),
    declined: [{ text: "old nit", reason: "accepted" }],
    findings: [{ group: "Spec", severity: "P2", kind: "fault", text: "legacy finding without id" }],
  }));
  writeFileSync(join(r1, "result.md"), "REVIEW_STATUS: complete\nDefects:\n- Spec: a.ts:1 P2 legacy finding without id\n");
  const chain = reviewChain(r1);
  assert.equal(chain.length, 1);
  assert.equal(chain[0].findings[0].id, "R1-1");
  assert.deepEqual(chain[0].declined, [{ text: "old nit", reason: "accepted" }]);
  assert.deepEqual(ledgerRows(chain), [{ id: "R1-1", severity: "should", outcome: "open at the end" }]);
});
