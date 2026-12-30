// The review loop (Lex, 2026-11-06; updated in TOOLS-682 to remove count-based budgets): early stop on nits,
// finding ids and the ledger, and the PR line. The rule text is the "Review loop" section of docs/kitchen.md.
// The pure parts live here so kit review and kit pr never read the rules differently; the saved review records
// (.scratch/reviews) are read and written in review-records.mjs.
import { execFileSync } from "node:child_process";
import { parseMarks } from "./review-findings.mjs";
export { parseMarks };

/** Whether `commit` is an ancestor of `of` (or the same commit) in the repo at `root`; a git failure says no. */
export function isAncestorOf(root, commit, of) {
  try { execFileSync("git", ["-C", root, "merge-base", "--is-ancestor", commit, of], { stdio: "ignore" }); return true; }
  catch { return false; }
}

/** The subject of kit pr's own merge of the release branch into a release cut (kit pr --release). */
export const releaseCutSubject = /^Merge origin\/\S+ into the release cut$/;

/**
 * Whether `commit` is an earlier cut of the same release as `head` (TOOLS-310): kit pr's own release-cut merge, not `head`
 * itself, whose every parent (the dev it was cut from and the release branch it joined) is in `head`'s history. A re-cut after
 * dev moved on makes a new merge commit that never holds the old one, yet it answers the old cut's reviews and counts its rounds.
 * With `base` (the release branch this cut joins), a cut whose dev is already in it belongs to a release that went out, not to
 * this one. `git(args)` runs git and throws on a failure (the review runner passes its locked git); a merge of another subject,
 * a later cut, or a git failure says no.
 */
export function earlierReleaseCut(root, commit, head, { base, git } = {}) {
  if (!commit || !head || commit === head) return false;
  const run = git ?? (args => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }));
  const contains = (ancestor, of) => { try { run(["merge-base", "--is-ancestor", ancestor, of]); return true; } catch { return false; } };
  let parents;
  try {
    const [line, subject] = run(["show", "-s", "--no-show-signature", "--format=%P%n%s", commit]).toString().split("\n");
    if (!releaseCutSubject.test(subject ?? "")) return false;
    parents = line.split(" ").filter(Boolean);
  } catch { return false; }
  // A cut already in head's history is head's own past, not one a re-cut replaced.
  if (parents.length < 2 || (base && contains(parents[0], base)) || contains(commit, head)) return false;
  return parents.every(parent => contains(parent, head));
}

/** Whether `commit` is in `head`'s history (or is `head`), counting an earlier cut of the same release (see earlierReleaseCut) as part of it. */
export const inHistory = (root, commit, head, base) => isAncestorOf(root, commit, head) || earlierReleaseCut(root, commit, head, { base });

/** blocker (P0, P1), should (P2) or nit (P3, a validation gap); an unread severity counts as a blocker, never as a nit. */
export function severityWord(item) {
  if (item.group === "Validation gaps") return "nit";
  if (item.severity === "P0" || item.severity === "P1" || !item.severity) return "blocker";
  return item.severity === "P2" ? "should" : "nit";
}
/** A finding a "still open" mark carried into a round (its text starts `R1-2 still open`; review-findings.mjs writes that start and reads it back in originalText). */
export const isCarried = item => /^R\d+-\d+ still open/.test(String(item.text ?? ""));
export const isNit = item => severityWord(item) === "nit";
/**
 * The open findings that call for a fix round or stop a landing:
 * nits (P3 and validation gaps) never block; every blocker (P0, P1, unread) and should (P2) always blocks,
 * regardless of how many rounds or how much time has passed (TOOLS-682).
 */
export function stoppingFindings(open) {
  return open.filter(item => !isNit(item));
}

/** What ended the loop: "clean", "nits" (only nits left) or null (a fix round is due). */
export function loopStop(open) {
  if (!open.length) return "clean";
  if (open.every(isNit)) return "nits";
  return null;
}

/** Ids for one review's findings: R<round>-<n>, in the order the reviewer wrote them. */
export const withIds = (findings, round) => findings.map((item, index) => ({ ...item, id: `R${round}-${index + 1}` }));

/** Ids from the earlier round that the later review did not mark: the review must say each one is resolved or still open. */
export const unmarkedIds = (ids, marks) => ids.filter(id => !marks.has(id));

/**
 * The brief section for round 2 and later (later rounds): review only what changed since the last reviewed head and the open ids,
 * and mark each old id. `open` is [{ id, severity, kind, text }].
 */
export function loopBriefSection({ round, previousHead, currentHead, open, declined = [] }) {
  const label = item => item.group === "Validation gaps" ? "validation gap" : `${item.severity ?? "no severity"}${item.kind && item.kind !== "unsorted" ? ` ${item.kind}` : ""}`;
  // A carried finding keeps its original text after the reviewer's reason, so it gets more room.
  const list = open.map(item => `- ${item.id} (${label(item)}): ${String(item.text).slice(0, isCarried(item) ? 600 : 200)}`).join("\n");
  // Only what is really in the brief is pointed at: the builder's declined findings listed below, or none.
  const listed = declined.length > 0;
  const scope = previousHead === currentHead
    ? `No commit came after the last review (${listed ? "the builder answered or declined: its declined findings and their reasons are listed below" : "no declined finding was recorded, so the builder fixed nothing or its answer was not saved"}): check each finding below against ${listed ? "that answer" : "the code"}; there is no new code to read.`
    : `Review only the code changed since ${previousHead} (the \`Changes since the last review\` file named in the scope note) and the findings still open below. Do not review unchanged code again.`;
  return [
    `## Review loop: review round ${round}, after ${round - 1} fix round${round === 2 ? "" : "s"}`,
    scope,
    "Open findings from the last round:", list,
    ...(listed && previousHead === currentHead ? [`Declined by the builder (with reasons):\n${declined.map(({ text, reason }) => `- ${text} — reason: ${reason || "none given"}`).join("\n")}\nReport a declined finding again only if the reason is wrong, and say why.`] : []),
    "Before your Defects heading, write the block `Previous findings:` with one line for every id above, none left out: `<id>: resolved` or `<id>: still open (<its severity, or gap for a validation gap>): <reason>`. A review that leaves an id out is rejected as incomplete and is not reused; it has to be run again.",
    "You are the only reviewer: start no subagents. New findings use the usual format; a nit is a rare path, a small cost, a comment, doc or format-only point, or a missing test.",
  ].join("\n\n");
}

/** The models a chain of rounds used, in order, each once: "a", "a and b", "a, b and c"; "unknown model" when no round saved one. */
export function modelsLine(chain) {
  const models = [...new Set(chain.map(record => record.model).filter(Boolean))];
  return models.length > 1 ? `${models.slice(0, -1).join(", ")} and ${models.at(-1)}` : models[0] ?? "unknown model";
}

/** The PR line: `Reviewed with review-loop: N rounds with <model>. Verdict: approved`. */
export function prLine({ rounds, model, verdict = "approved" }) {
  return `Reviewed with review-loop: ${rounds} round${rounds === 1 ? "" : "s"} with ${model}. Verdict: ${verdict}`;
}

/**
 * The ledger rows from the chain of review records, oldest first: [{ round, findings: [{ id, severity }], marks: Map }], where `marks` are
 * the marks that round's review gave the earlier ids. Outcomes are only what a review wrote: resolved, still open (reason),
 * or "not marked" for an id the next review left out; the last round's findings are "open at the end". Never guessed.
 */
export function ledgerRows(chain, { details = true } = {}) {
  const rows = [];
  // The word a mark's own severity gives ("gap" is a nit); a mark that names none leaves the severity known so far.
  const markWord = (mark, known) => mark.severity ? severityWord({ group: mark.severity === "GAP" ? "Validation gaps" : "Previous findings", severity: mark.severity === "GAP" ? null : mark.severity }) : known;
  // The outcome and the current severity of one finding: the next review's mark; "still open" follows the finding the mark carried into
  // that round, so a problem fixed in round 3 never stays "still open" in the ledger, and the severity is the latest one a review gave.
  const follow = (finding, index, known) => {
    const severity = finding.severity || finding.group === "Validation gaps" || !known ? severityWord(finding) : known;
    const next = chain[index + 1];
    if (!next) return { severity, outcome: "open at the end" };
    const mark = next.marks?.get(finding.id);
    if (!mark) return { severity, outcome: "not marked by the next review" };
    if (mark.status === "resolved") return { severity, outcome: "resolved" };
    const carried = (next.findings ?? []).find(item => isCarried(item) && String(item.text).startsWith(`${finding.id} still open`));
    const open = details ? `still open: ${mark.reason || "no reason given"}` : "still open";
    if (!carried) return { severity: markWord(mark, severity), outcome: open };
    const later = follow(carried, index + 1, severity);
    return later.outcome === "open at the end" ? { severity: later.severity, outcome: open } : later;
  };
  chain.forEach((record, index) => {
    for (const finding of record.findings ?? []) {
      // A finding carried over by a "still open" mark is the same finding: one row, under its first id.
      if (isCarried(finding)) continue;
      const { severity, outcome } = follow(finding, index, null);
      rows.push({ id: finding.id, severity, outcome });
    }
  });
  return rows;
}

/** The ledger as a Markdown table for the PR; an empty ledger says there were no findings. */
export function renderLedger(rows) {
  if (!rows.length) return "Findings ledger: none.";
  const cell = text => String(text).replace(/\|/g, "/").replace(/\s+/g, " ").trim();
  return ["Findings ledger:", "", "| id | severity | outcome |", "| --- | --- | --- |", ...rows.map(row => `| ${row.id} | ${row.severity} | ${cell(row.outcome)} |`)].join("\n");
}

const oneLine = (text, size) => String(text).replace(/\s+/g, " ").trim().slice(0, size);

/**
 * Ledger rows for a second look's findings, which have no earlier or later round to mark them: the ids are SL-<n> (second look),
 * and the outcome says only what the landing did with each one. `waived` is the findings the lead waived to land.
 */
export function secondLookRows(findings, { ids = new Map(), waived = [], details = true } = {}) {
  return findings.map((item, index) => {
    const word = severityWord(item);
    const outcome = waived.includes(item) ? "open, waived by the lead (second look)"
      : word === "nit" ? "follow-up, nit (second look)" : "open, follow-up for Lex (second look)";
    return { id: ids.get(item) ?? `SL-${index + 1}`, severity: word, outcome: details ? `${outcome}: ${oneLine(item.text, 120)}` : outcome };
  });
}

/**
 * How a lead's --waive reason names the findings it waives (TOOLS-225). `open` is [{ id }]: the findings the waiver would let
 * through, all above P3 (P3s, validation gaps and nits never need a waiver, so they are never named). The reason names them
 * by id anywhere in its text ("R1-2 and SL-1: ..."), or starts with a count ("3 findings: ..."); ids win when it has both.
 * `reason` may be a list (several --waive values): ids count in any of them, and the counts the values start with add up.
 * Returns the mode and what is left unnamed: "ids" leaves the ids the text does not name, "count" leaves nothing here (the
 * count is compared with every waived finding of both looks once they have run), "none" leaves all of them.
 */
export function waiverCheck(reason, open) {
  // Several --waive values are one waiver: ids may sit in any of them, and the counts they start with add up.
  const reasons = (Array.isArray(reason) ? reason : [reason]).map(item => String(item ?? ""));
  const text = reasons.join("\n");
  const named = id => new RegExp(`(?<![\\w-])${id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-])`, "i").test(text);
  // A finding carried into a later round is named by its new id or by the id the ledger keeps for it (`aliases`).
  const isNamed = item => [item.id, ...(item.aliases ?? [])].some(named);
  if (open.some(isNamed)) return { mode: "ids", unnamed: open.filter(item => !isNamed(item)) };
  const counts = reasons.map(item => /^\s*(\d+)\s+(?:open\s+)?findings?\b/i.exec(item)).filter(Boolean);
  if (counts.length) return { mode: "count", count: counts.reduce((sum, match) => sum + Number(match[1]), 0), unnamed: [] };
  return { mode: "none", unnamed: open };
}

/** The plain refusal for waived findings the reason does not name, or whose count it gets wrong; `open` is [{ id, severity, text }]. */
export function waiverRefusal({ mode, count, open }) {
  const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
  const lines = open.slice(0, 15).map(item => `- ${item.id}${item.aliases?.length ? ` (the ledger's ${item.aliases.at(-1)})` : ""} (${item.severity || "no severity"}): ${oneLine(item.text, 160)}`);
  if (open.length > 15) lines.push(`- … and ${open.length - 15} more`);
  const head = mode === "new" ? `A rebase brought a new head, so kit pr cannot tell that the --waive reason was meant for what is open now; ${plural(open.length, "open finding")} above P3 ${open.length === 1 ? "is" : "are"} new at this head:`
    : mode === "count" ? `The --waive reason says ${plural(count, "finding")}, but ${plural(open.length, "open finding")} above P3 would be waived:`
    : `The --waive reason does not name ${plural(open.length, "open finding")} above P3:`;
  const how = mode === "new" ? "Run kit pr again with a --waive that names every open finding above P3 at this head (these are ones the earlier waiver did not cover, or that a fresh review worded differently)." : 'Name each id in --waive, or start it with the number of findings: --waive "R1-1, SL-1: <reason>" or --waive "2 findings: <reason>". P3 findings, test gaps and docs wording need no names.';
  return [head, ...lines, how].join("\n");
}

/** The rules every review round gets, round 1 included (the later-round section adds the open ids). */
export const loopReviewerNote = [
  "## Review loop rules for the reviewer",
  "You are the only reviewer: start no subagents. Rate each finding blocker (P0, P1), should (P2) or nit (P3, or a missing test): a nit is a rare path with a small cost, a comment, doc or format-only point, or a missing test. A review that returns only nits ends the loop.",
].join("\n\n");
