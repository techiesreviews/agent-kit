// A kit review run (kit review, and kit pr in its own process): the review or the second look, with its output written
// through `io` ({ out(text), err(text) }, raw text as a child's stdout and stderr would carry it) and its outcome returned.
// kit.d/review prints the outcome's RESULT line (resultLine) and exits with its code; kit pr reads the outcome itself.
//
// An outcome: { exit, status, text, evidence, nothing, notes, skipped }.
// - exit: kit review's exit code (0 ok, 1 failed, 3 skipped); status: "ok", "fail" or "skip"; text: the RESULT line's words.
// - evidence: the saved review's folder, for a review that came back.
// - nothing: "<scope> is empty" for a review with nothing to review.
// - notes: the second look's own "second look: …" lines (its kind, model, models not used, handovers, a skip).
// - skipped: the second look's "second look: skipped (<reason>)" line, when no model could take it.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseAgentArgs } from "./agent-run.mjs";
import { ghRestNoToken } from "./gh-rest.mjs";
import { fullClaudeName, coAuthorModels, inferCli, lookFamily, opencodeModelRuns, reviewerFor } from "./model-names.mjs";
import { checkReviewBudget, releaseReviewBudget, reserveReviewBudget } from "./review-budget.mjs";
import { assertReviewResources, checkReviewResources, deferralMessage } from "./review-resources.mjs";
import { reviewBrief, reviewScope, ticketReviewBrief } from "./review-brief.mjs";
import { countsLine, findingsRecord, publicReview } from "./review-findings.mjs";
import { createReviewFolder, markSecondLook, previousReview, reviewsFolder, saveReview } from "./review-records.mjs";
import { loopBriefSection, loopReviewerNote, parseMarks, unmarkedIds } from "./review-loop.mjs";
import { docsOnly as docsOnlyChange, parseChanges, reviewKinds, secondLookEffort, secondLookPick, secondLookTable } from "./pr-tier.mjs";
import { durationMilliseconds } from "./sol-run.mjs";

const { cardNamed, kitBranch, kitGhCommand, kitGhEnv, kitHideUserInfo, kitResult, kitRoot, kitMainRoot, kitOwner, kitSettings, kitStateDir, nodeEnv, kitScore, orbitBoards, scoreReview } = await import(
  pathToFileURL(process.env.KIT_LIB_MJS || resolve(import.meta.dirname, "kit-lib.mjs")).href
);

/** The RESULT line kit review prints for an outcome (an ok or failed one as kitResult prints it). */
export function resultLine({ status, text }) {
  return `RESULT: ${status} ${status === "skip" ? text : kitHideUserInfo(String(text).replace(/[\n\r]/g, " "))}`;
}

/** The terminal's own streams, for kit review. */
export const processIo = { out: text => process.stdout.write(text), err: text => process.stderr.write(text) };

// The label of a scope whose diff is empty (a no-code merge), or null when it has changes or cannot be read: a bad ref or
// settings problem is left to the review itself, which reports it as before.
function emptyScope(flags) {
  try {
    const root = kitRoot();
    const scope = reviewScope("", { base: flags.base ?? (flags.commit === undefined ? `origin/${kitBranch()}` : undefined), commit: flags.commit }, root);
    const same = spawnSync("git", ["-C", root, "diff", "--quiet", ...(scope.commit ? [scope.base, scope.head] : [`${scope.base}...${scope.head}`])], { stdio: "ignore" });
    return same.status === 0 ? scope.label : null;
  } catch { return null; }
}

/** The Claude models that wrote the commits in `scope`, oldest first (their Co-Authored-By lines), or null when Git cannot read them. */
function scopeBuilders(root, scope) {
  const log = spawnSync("git", ["-C", root, "log", "--reverse", "--format=%B", ...(scope.commit ? ["-1", scope.commit] : [`${scope.base}..${scope.head}`])], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return log.status === 0 ? coAuthorModels(log.stdout) : null;
}

// The title and body of the PR under review, which may name its card. The scoreboard is a side record: without an answer it goes without.
function prText(pr, program, root, env) {
  try {
    const seen = spawnSync(program.command, [...program.args, "pr", "view", pr, "--json", "title,body"], { cwd: root, env, encoding: "utf8", timeout: 20_000 });
    const { title, body } = JSON.parse(seen.stdout);
    return [title, body];
  } catch { return []; }
}

const reviewLedger = (root, env) => ({ path: join(kitStateDir(env), "review-budget.json"), project: kitSettings(root).project, legacy: join(kitMainRoot(), ".scratch/review-budget.json") });

// Before starting tests or a fresh review, verify machine resources (CPU, memory, pressure, shared Kit memory, storage and inodes)
// and that the usage ledger is readable. Never enforces weekly or per-project review counts (TOOLS-682).
export function checkMainReviewResources(root, env, resourceOptions = {}) {
  const model = env.ASE_REVIEW_MODEL || "";
  checkReviewBudget(reviewLedger(root, env), { cli: env.ASE_AGENT_CLI || inferCli(model), model }, env);
  assertReviewResources({ root, reviewsDir: reviewsFolder(kitMainRoot()), env, ...resourceOptions }, "review");
}

// One review run, writing all but its RESULT line. A second look (`look`: { kind, model, effort }) sets the
// model, its CLI and any effort, so no ASE_AGENT_CLI can redirect it, and marks its evidence folder with the
// branch and PR it looked at.
async function reviewOnce(flags, look, io, resourceOptions = {}) {
  const say = line => io.out(`${line}\n`), problem = line => io.err(`problem: ${line}\n`);
  let evidence = "none", temporary, status = 1, reason = "review failed", label, budget, env, model, effort, reviewedHead, branchName = "";
  let previous = null, round = 1, loopMeta = {}, sinceHead = null, ledger, outOfCredit = false, kept = false, spawned = false, unavailable = false, deferred = false, stderr = "", timedOut = false;
  const ticket = flags.ticket;
  // What may name the card this review is filed under: kit pr hands it over (flags.about), a review of a PR reads the PR.
  let about = flags.about;
  try {
    // The default base comes from the settings file; a settings problem is a failure, not a usage error.
    if (flags.base === undefined && flags.commit === undefined) flags.base = `origin/${kitBranch()}`;
    const root = kitRoot();
    env = nodeEnv();
    if (look) Object.assign(env, { ASE_REVIEW_MODEL: look.model, ASE_AGENT_CLI: inferCli(look.model) ?? "" });
    const scope = reviewScope("", flags, root);
    label = scope.label;
    reviewedHead = scope.head;
    say(`scope: ${flags.commit ? `--commit ${flags.commit}` : `--base ${flags.base}`} (${label})`);
    // The main reviewer is a model that did not build the change (TOOLS-597). A model or another CLI named by hand stays.
    if (!look) {
      const builders = scopeBuilders(root, scope);
      if (!builders) say("note: could not read who wrote these commits, so the reviewer may also have built the change");
      const wrote = builders ?? [], main = reviewerFor([]);
      const claudeRuns = !env.ASE_AGENT_CLI || env.ASE_AGENT_CLI === "claude";
      if (!env.ASE_REVIEW_MODEL && claudeRuns) {
        const picked = reviewerFor(wrote);
        if (picked !== main) { env.ASE_REVIEW_MODEL = picked; say(`reviewer: ${picked}, since ${main} wrote commits in this change`); }
      }
      const reviewer = env.ASE_REVIEW_MODEL ? fullClaudeName(env.ASE_REVIEW_MODEL) : claudeRuns ? main : null;
      if (wrote.includes(reviewer)) say(`note: ${reviewer} also wrote commits in this change, so this review is not fully independent`);
    }
    const artifacts = join(root, ".scratch/agent");
    // Validate model, CLI and effort before checking resources or creating temporary files.
    const probeArgs = ["review", root, join(artifacts, "brief.md"), ...(scope.commit ? ["--commit", scope.commit] : ["--base", scope.base]), "--out", artifacts, ...(look ? ["--effort", look.effort ?? "medium"] : [])];
    let cli;
    ({ model, effort, cli } = parseAgentArgs(probeArgs, env));
    // Check live machine resources before starting a new review, consuming a ledger entry, or creating temp files (TOOLS-682).
    const readResources = () => checkReviewResources({ root, reviewsDir: reviewsFolder(kitMainRoot()), env, ...resourceOptions });
    let resources = readResources();
    // kit pr's own tests can still show in the one-minute averages. Wait once, read again, then defer if it is still busy.
    if (flags.afterChecks && resources.onlyAverages) {
      say(`${resources.summary}. This run's own checks may have caused this; reading again in 90 seconds`);
      await (resourceOptions.settle ?? (() => new Promise(done => setTimeout(done, 90_000))))();
      resources = readResources();
    }
    if (!resources.ok) {
      deferred = true;
      reason = deferralMessage(look ? "second look" : "review", resources.summary);
      say(reason);
      problem(reason);
      return { status: 1, outOfCredit: false, unavailable: false, deferred: true, timedOut: false, kept: false, budget: undefined, model, evidence: "none", label, reason };
    }
    mkdirSync(artifacts, { recursive: true });
    temporary = mkdtempSync(join(artifacts, "kit-review-"));
    const briefPath = join(temporary, "brief.md");
    const resolved = scope.commit ? { commit: scope.commit } : { base: scope.base };
    // A second look runs at the table's effort for its model, else medium; only the main review takes the high default.
    const agentArgs = ["review", root, briefPath, ...(scope.commit ? ["--commit", scope.commit] : ["--base", scope.base]), "--out", temporary, ...(look ? ["--effort", look.effort ?? "medium"] : [])];
    // The brief names skills for the model that reviews (a second look's own).
    // Without a ticket, the skills map picks from the reviewed diff's file names.
    const changed = () => {
      const listed = spawnSync("git", ["-C", root, "diff", "--name-only", scope.commit ? `${scope.commit}^..${scope.commit}` : `${scope.base}...HEAD`], { encoding: "utf8" });
      return listed.status === 0 ? `## Files\n${listed.stdout.split("\n").filter(Boolean).map(file => `- \`${file}\``).join("\n")}\n` : "";
    };
    let brief = flags.ticket ? ticketReviewBrief(flags.ticket, resolved, root, undefined, true, model) : reviewBrief("", "", resolved, root, [], true, model, changed());
    // Review loop: round 1 is a full review; a later round reviews only what changed since the last reviewed head and the open ids.
    // A second look or a --commit review is never a loop round.
    branchName = spawnSync("git", ["-C", root, "branch", "--show-current"], { encoding: "utf8" }).stdout.trim();
    // Other owners' records too: a lead landing a builder's branch answers the builder's rounds (they must name this branch).
    previous = !look && !scope.commit ? previousReview(reviewsFolder(kitMainRoot()), kitOwner(), { head: scope.head, base: scope.base, root, branch: branchName }) : null;
    round = previous ? previous.round + 1 : 1;
    loopMeta = look || scope.commit ? {} : { round, ...(branchName ? { branch: branchName } : {}), ...(previous ? { previous: previous.name } : {}) };
    // Every round, the first included, carries the reviewer's loop rules; a later round with open ids adds its section.
    if (!look) brief += `\n${loopReviewerNote}\n`;
    if (previous && !previous.clean) {
      sinceHead = previous.head !== scope.head ? previous.head : null;
      // The builder's saved declined findings are listed in the loop section itself.
      brief += `\n${loopBriefSection({ round, previousHead: previous.head, currentHead: scope.head, open: previous.findings, declined: previous.declined })}\n`;
      say(`review loop: round ${round}, answering ${previous.name} (${previous.findings.length} open findings)`);
    }
    if (sinceHead && previous && !previous.clean) agentArgs.push("--since", sinceHead);
    writeFileSync(briefPath, brief);
    say(`model: ${model}`);
    // Record observed outside-family usage for the weekly sweep (no weekly or per-project count ceiling).
    ledger = reviewLedger(root, env);
    budget = reserveReviewBudget(ledger, { cli, model }, env);
    if (budget) say(`usage: ${budget.family} ${budget.used} in ${budget.week} (${budget.project} ${budget.mine})`);
    spawned = true;
    status = await new Promise((accept, reject) => {
      const child = spawn(env.KIT_NODE, [resolve(import.meta.dirname, "agent-run.mjs"), ...agentArgs], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
      const interrupt = () => child.kill("SIGINT");
      const terminate = () => child.kill("SIGTERM");
      process.once("SIGINT", interrupt);
      process.once("SIGTERM", terminate);
      // A second look's overall limit: the runner stops its CLI's whole process group on SIGTERM.
      // A runner that already exited for its own reason keeps that reason.
      const limit = look?.deadline && setTimeout(() => {
        if (child.exitCode !== null || child.signalCode !== null) return;
        timedOut = true; terminate();
      }, Math.max(0, look.deadline - Date.now()));
      const clear = () => {
        clearTimeout(limit);
        process.removeListener("SIGINT", interrupt);
        process.removeListener("SIGTERM", terminate);
      };
      // Show the report; hide the temporary artifacts path, which is removed below once saved, or named if saving fails.
      let pending = "";
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", chunk => {
        const lines = (pending + chunk).split("\n");
        pending = lines.pop();
        for (const line of lines) if (!line.startsWith("artifacts: ")) io.out(`${line}\n`);
      });
      child.stdout.once("end", () => { if (pending && !pending.startsWith("artifacts: ")) io.out(`${pending}\n`); });
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", chunk => { stderr += chunk; io.err(chunk); });
      child.once("error", error => { clear(); reject(error); });
      child.once("close", code => { clear(); accept(code === 0 ? 0 : 1); });
    });
    reason = timedOut ? `timed out after ${look.limit}` : [...stderr.matchAll(/^problem: (.+)$/gm)].at(-1)?.[1] || "review failed";
    // The runner names its own outcome in status.json (runOutcome): a reason its problem lines do not give (a missing
    // CLI, a Grok outage or hang) is printed here.
    let outcome;
    try { outcome = JSON.parse(readFileSync(join(temporary, "status.json"), "utf8")).outcome; } catch { /* A runner that never started has none. */ }
    if (status !== 0 && !timedOut && outcome?.why && outcome.why !== reason) {
      reason = outcome.why;
      problem(reason);
    }
    // An empty account is a review that could not run, not one that failed.
    outOfCredit = status !== 0 && outcome?.outOfCredit === true;
    // A later round must mark every earlier id (resolved or still open); a review that leaves one out is incomplete.
    if (status === 0 && previous && !previous.clean) {
      const left = unmarkedIds(previous.findings.map(item => item.id), parseMarks(readFileSync(join(temporary, "out.md"), "utf8")));
      if (left.length) {
        status = 1;
        loopMeta = { incomplete: true };
        reason = `the review left out ${left.join(", ")}: every earlier finding must be marked resolved or still open`;
        problem(reason);
      }
    }
    if (!status && flags.pr) {
      // Check the runner's evidence before reporting completion, even though its refs stay local.
      const [head, base] = readFileSync(join(temporary, "refs.txt"), "utf8").trim().split(/\r?\n/);
      if (head !== scope.head || base !== scope.base) {
        loopMeta = { ...loopMeta, incomplete: true };
        throw new Error("review evidence does not match the requested commits");
      }
      const body = join(temporary, "pr-comment.md");
      // Without gh (Windows), gh-rest.mjs posts through GitHub's API; with no token either, the review stands unposted.
      // kit pr hands its in-process review the token it found (flags.ghEnv), for this call only.
      const ghEnv = { ...kitGhEnv(env, root), ...flags.ghEnv }, program = kitGhCommand(ghEnv);
      if (!ticket && !cardNamed(branchName, orbitBoards(root))) about ??= prText(flags.pr, program, root, ghEnv);
      const report = readFileSync(join(temporary, "out.md"), "utf8");
      writeFileSync(body, publicReview(report, model, Boolean(look), previous?.findings));
      const posted = spawnSync(program.command, [...program.args, "pr", "comment", flags.pr, "--body-file", body], { cwd: root, env: ghEnv, encoding: "utf8" });
      if (program.rest && posted.status === ghRestNoToken) say(`review: not posted on PR #${flags.pr}: ${posted.stderr.trim()}`);
      else if (posted.error || posted.status !== 0) throw new Error(`gh pr comment failed: ${posted.error?.message || posted.stderr.trim() || posted.status}`);
    }
  } catch (error) {
    reason = error.message;
    status = 1;
    problem(reason);
  } finally {
    try {
      // The runner's outcome (runOutcome in agent-run.mjs) says whether the model could not run (unavailable) and
      // whether the run reached it (spent); a run that spent nothing gives its count back, even when saving its
      // evidence fails below: no review came back either way. A runner that left no outcome (it stopped before
      // writing one) failed, and keeps its count only once its CLI started.
      const run = temporary && join(temporary, "status.json");
      const record = run && existsSync(run) ? JSON.parse(readFileSync(run, "utf8")) : {};
      const outcome = record.outcome ?? { kind: "failed", spent: Boolean(record.pgid) };
      if (status !== 0 && spawned && outcome.kind === "unavailable") unavailable = true;
      if (budget && !outcome.spent) releaseReviewBudget(ledger.path, budget, env);
    } catch (error) {
      kept = true;
      problem(`releasing review budget failed: ${error.message}`);
    }
    try {
      // A second look's folder is marked as soon as it exists, before any review file is copied in, so no
      // lookup ever takes it for Claude's review; `ok` turns true below only for a run that came back.
      const mark = ok => markSecondLook(evidence,
        { kind: look.kind, model, ok, ...(branchName ? { branch: branchName } : {}), ...(flags.pr ? { pr: flags.pr } : {}) });
      const { record, cleanup } = saveReview(temporary, () => {
        evidence = createReviewFolder(reviewsFolder(kitMainRoot()), kitOwner());
        if (look) mark(false);
        return evidence;
      }, text => findingsRecord(text, { model, effort, scope: label, head: reviewedHead, ...loopMeta }, previous?.findings ?? []));
      // The evidence is saved; a leftover temporary folder is reported but fails nothing.
      if (cleanup) problem(`removing ${temporary} failed: ${cleanup}`);
      if (record) {
        say(countsLine(record));
        kitScore({ ticket, branch: branchName, card: flags.card, about }, score => scoreReview(score, evidence));
      }
      if (look && status === 0 && !outOfCredit) mark(true);
    } catch (error) {
      status = 1;
      outOfCredit = false;
      unavailable = false;
      reason = `saving evidence failed: ${error.message}`;
      problem(reason);
      if (temporary) problem(`review files kept in ${temporary}`);
    }
  }
  // A run stopped at the limit whose evidence then failed to save fails like any failed save.
  return { status, outOfCredit, unavailable: status !== 0 && unavailable, deferred, timedOut: timedOut && /^timed out after /.test(reason), kept, budget, model, evidence, label, reason };
}

/** The outcome of one review run. */
function report({ status, outOfCredit, deferred, kept, budget, model, evidence, label, reason }, io) {
  if (outOfCredit) {
    io.out(`evidence: ${evidence}\n`);
    return { exit: 3, status: "skip", text: `review out of credit (${model})${kept && budget ? "; count not given back" : ""}` };
  }
  return status === 0
    ? { exit: 0, status: "ok", text: `review ${label} evidence ${evidence}`, evidence }
    : { exit: status, status: "fail", ...(deferred ? { deferred: true } : {}), text: `${reason} evidence ${evidence}` };
}

/**
 * Claude's review (or ASE_REVIEW_MODEL's) of `flags` ({ base | commit, ticket, pr }, as kit review's options give them).
 * A scope with no change is a skip that names it, so a no-code merge can go through kit pr.
 */
export async function review(flags, io = processIo, resourceOptions = {}) {
  const empty = emptyScope(flags);
  if (empty) {
    io.out(`nothing to review: ${empty} is empty\n`);
    return { exit: 3, status: "skip", text: `review nothing to review (${empty} is empty)`, nothing: `${empty} is empty` };
  }
  return report(await reviewOnce(flags, undefined, io, resourceOptions), io);
}

// The second look after Claude's review: the change's kind picks its models in the table, first choice first; the next
// takes over when a provider cannot run (no credit, a usage limit, a plan refusal, a CLI that is missing or down), and when
// none can, it is skipped. Busy or unknown machine resources defer visibly to GM instead of falling back or skipping (TOOLS-682).
// Any other failure, such as an incomplete answer or a failed save or PR comment, fails.
// A GPT model is passed over only for a docs-only change (never by a per-PR count cap); `flags.second === "gpt"` asks
// the kind's GPT model alone, on purpose.
export async function secondLook(flags, io = processIo, resourceOptions = {}) {
  const notes = [];
  const say = line => { notes.push(line); io.out(`${line}\n`); };
  const skip = why => {
    say(`second look: skipped (${why})`);
    return { exit: 3, status: "skip", text: `second look (${why})`, skipped: `second look: skipped (${why})`, notes };
  };
  let pick, deadline;
  const models = [], unused = [], asked = flags.second === "gpt";
  // One limit for the whole look, fallback included (ASE_SECOND_LOOK_TIMEOUT, default 25m): a reviewer that opened
  // a session but never finishes is stopped, and the look is skipped as timed out so the slice or PR goes on.
  const limit = process.env.ASE_SECOND_LOOK_TIMEOUT || "25m";
  try {
    try { deadline = Date.now() + durationMilliseconds(limit); }
    catch { throw new Error(`ASE_SECOND_LOOK_TIMEOUT must be a duration such as 25m (got ${limit})`); }
    if (flags.base === undefined && flags.commit === undefined) flags.base = `origin/${kitBranch()}`;
    const root = kitRoot(), scope = reviewScope("", flags, root), settings = kitSettings(root);
    const range = scope.commit ? [`${scope.commit}^`, scope.commit] : [`${scope.base}...${scope.head}`];
    const changes = parseChanges(execFileSync("git", ["-C", root, "-c", "core.quotepath=false", "diff", "--name-status", "--no-renames", ...range],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));
    // Nothing changed (a no-code merge): there is nothing for a second look to read, so it is skipped, never failed.
    if (!changes.length) return skip(`nothing to review: ${scope.label} is empty`);
    // One path for the pick and the check below, so a problem names the file that was read.
    const table = process.env.ASE_SECOND_LOOK || resolve(import.meta.dirname, "second-look.json");
    pick = secondLookPick(changes, settings, { ticket: flags.ticket && relative(root, resolve(root, flags.ticket)), table });
    // A paid OpenCode row would be refused when its turn came, before any handover: every kind's row is checked
    // now, so the table is named as broken whichever kind this change picks.
    const rows = secondLookTable(table);
    for (const kind of reviewKinds) {
      const paid = rows[kind].order.find(model => /^opencode\//.test(model) && !opencodeModelRuns(model));
      if (paid) throw new Error(`second-look table ${table} ${kind}: ${paid} is a paid OpenCode model; a second look on OpenCode must be a -free model`);
    }
    const docsOnly = docsOnlyChange(changes, settings);
    if (asked) {
      const gpt = pick.order.find(model => lookFamily(model) === "gpt");
      if (!gpt) throw new Error(`--second gpt: second-look table ${table} names no GPT model for ${pick.kind}`);
      // Asked on purpose, GPT still never looks at a docs-only change.
      if (docsOnly) unused.push({ model: gpt, why: "docs-only change" });
      else models.push(gpt);
    } else {
      for (const model of pick.order) {
        const why = lookFamily(model) === "gpt" && docsOnly ? "docs-only change" : null;
        if (why) unused.push({ model, why });
        else models.push(model);
      }
    }
    pick.effort = Object.fromEntries(models.map(model => [model, secondLookEffort(model, table)]));
  } catch (error) {
    io.err(`problem: ${error.message}\n`);
    return { exit: 1, status: "fail", text: `${error.message} evidence none`, notes };
  }
  for (const { model, why } of unused) say(`second look: ${model} not used (${why})`);
  const notUsed = unused.map(({ model, why }) => ({ model, text: `${model} not used: ${why}` })), tried = [];
  if (models.length) say(`second look: ${pick.kind} (${pick.path}) ${models[0]}${asked ? " (asked with --second gpt)" : ""}`);
  const label = /^\d+$/.test(limit) ? `${limit}s` : limit;
  const attempt = (model, look) => reviewOnce(flags, { kind: pick.kind, model, effort: pick.effort[model], ...look }, io, resourceOptions);
  // Whether the look is over for this model: it came back, deferred on machine resources, or failed in a way that is not a provider outage.
  const ended = result => result.deferred || (result.status === 0 && !result.outOfCredit) || (!result.unavailable && !result.timedOut);
  for (const model of models) {
    // A fallback needs a minute left to start: with less it would start a review the timeout immediately stops.
    if (tried.length && deadline - Date.now() < 60_000) { tried.push(`${model} not started: under a minute left of ${label}`); break; }
    if (tried.length) say(`second look: ${model} takes it (${tried.at(-1)})`);
    const result = await attempt(model, { deadline, limit: label });
    if (ended(result)) return { ...report(result, io), notes };
    if (result.evidence !== "none") io.out(`evidence: ${result.evidence}\n`);
    tried.push(`${model} ${result.outOfCredit ? "out of credit" : result.reason}`.replace(/\s+/g, " "));
    if (result.timedOut) break;
  }
  return skip([...notUsed.map(entry => entry.text), ...tried].join("; "));
}

export const reviewCliUsage = "Usage: kit review [--base REF | --commit SHA] [--ticket FILE] [--pr N] [--second-look | --second gpt]\nDefault scope: --base origin/<land> (branches.land in scripts/agents/kit.json). Model: ASE_REVIEW_MODEL or claude-opus-5-5 (claude-sonnet-5-5 when the commits name Opus 5.5 as a co-author): claude-*, grok-*, gpt-* (also o<digit>…, codex…) or opencode/<model>;\n" +
  "any other name is refused before any call (ASE_AGENT_CLI=codex|opencode picks the CLI for it).\n" +
  "Effort: high (ASE_REVIEW_EFFORT overrides it); a second look takes the table's effort for its model, else medium; an OpenCode model, main review or second look, takes none.\n" +
  "A scope with no change (a no-code merge, an empty diff) has nothing to review: no call, no count, no evidence, and a skip \"nothing to review (…)\" with exit 3\n" +
  "(a second look says \"second look: skipped (nothing to review: …)\"), which kit pr takes as a pass. A reviewer whose CLI crashes (a signal, or an exit above 128) on its first call\n" +
  "counts as unavailable, not as a failed review: a second look hands over to the next model or is skipped; the main review, with no stand-in, still fails.\n" +
  "--second-look: the review kind from the changed paths (agent, ux, dx, code) picks its models, first choice first, in the kit's second-look.json\n" +
  "(ASE_SECOND_LOOK overrides); the next one takes it when a provider cannot run; when none can, it skips with exit 3 and says \"second look: skipped (<reason>)\".\n" +
  "GPT (through Codex, at the table's effort) may review since 2026-11-09; Claude Opus is the main reviewer, and Claude Sonnet reviews what Opus built. A GPT model in the order is never\n" +
  "used for a docs-only change.\n" +
  "Docs-only for GPT: every changed file is in paths.docs, or is a .md, .markdown, .rst or .adoc file that paths.tests and paths.css leave out.\n" +
  "--second gpt: a GPT second look asked on purpose, for a big or risky change: the kind's GPT model (never for a docs-only\n" +
  "change), and no other model in its place (it skips with exit 3 when GPT cannot run, a missing Codex login included). Either way the look is the PR's second look, which kit pr reuses on the same HEAD.\n" +
  "The whole look, fallback included, stops at ASE_SECOND_LOOK_TIMEOUT (25m): then it skips as \"<model> timed out after 25m\";\n" +
  "a fallback with under a minute left is not started (\"<model> not started: under a minute left of 25m\").\n" +
  "Resource gating (no weekly, project or per-PR review count ceilings): before starting a new review on Linux/ubulex, Kit checks CPU load, available memory, memory pressure,\n" +
  "shared Kit memory (app-kitjobs.slice), free storage and inodes. If the machine is busy or any metric cannot be read, kit review defers visibly for GM with exit 1 without\n" +
  "starting a model, consuming a review, spinning, skipping a check, or granting a waiver. Other platforms keep working and check free storage.\n" +
  "A model the account's plan refuses (\"model refused\"), a real provider usage limit or out-of-credit stops that provider and hands over on a second look.\n" +
  "On OpenCode, -free models, openai/… (gpt) and xai/… (grok) run; any other paid OpenCode model is refused.\n";

function parseReviewCliOptions(args) {
  const values = {};
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i], value = args[i + 1];
    if (flag === "--second-look" && !values.secondLook) { values.secondLook = true; i--; continue; }
    if (flag === "--second" && value !== "gpt") throw new Error(value === undefined || value.startsWith("--") ? "--second needs a value: gpt" : `--second takes gpt, not ${value}`);
    if (!["--base", "--commit", "--ticket", "--pr", "--second"].includes(flag) || !value || (value.startsWith("--") && !["--base", "--commit"].includes(flag)) || Object.hasOwn(values, flag.slice(2))) {
      throw new Error(`Invalid option: ${flag}`);
    }
    values[flag.slice(2)] = value;
  }
  if (values.base !== undefined && values.commit !== undefined) throw new Error("--base and --commit are mutually exclusive");
  if (values.second !== undefined && values.secondLook) throw new Error("--second and --second-look are mutually exclusive");
  if (values.pr !== undefined && (!/^[1-9][0-9]*$/.test(values.pr) || !Number.isSafeInteger(Number(values.pr)))) throw new Error("--pr must be a positive integer");
  return values;
}

export async function reviewCli(args, resourceOptions = {}) {
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write(reviewCliUsage);
    return 0;
  }
  let flags;
  try { flags = parseReviewCliOptions(args); }
  catch (error) {
    console.error(`problem: ${error.message}`);
    process.stderr.write(reviewCliUsage);
    kitResult("fail", `${error.message} evidence none`);
    return 2;
  }
  const outcome = flags.secondLook || flags.second ? await secondLook(flags, processIo, resourceOptions) : await review(flags, processIo, resourceOptions);
  console.log(resultLine(outcome));
  return outcome.exit;
}
