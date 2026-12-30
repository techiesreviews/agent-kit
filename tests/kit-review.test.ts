import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
// @ts-expect-error The agent helpers are plain JavaScript without declarations.
import { codexReviewConfig, makeCodexReviewHome } from "../agent-run.mjs";
// @ts-expect-error The agent helpers are plain JavaScript without declarations.
import { opencodeModelRuns } from "../model-names.mjs";
// @ts-expect-error The agent helpers are plain JavaScript without declarations.
import { isoWeek } from "../review-budget.mjs";
// @ts-expect-error The agent helpers are plain JavaScript without declarations.
import { builderChecks, plainEnglish, reviewBrief, reviewFormat, ticketReviewBrief } from "../review-brief.mjs";
// @ts-expect-error The agent helpers are plain JavaScript without declarations.
import { saveReview } from "../review-records.mjs";
import { insideKitPrLock, kitEnv } from "./support/kit-env.ts";
import { githubStub } from "./support/github-stub.ts";
import { pathWithout } from "./support/no-bwrap.ts";

const kit = resolve("kit");
const review = resolve("kit.d/review");
const agent = resolve("agent.sh");
const briefScript = resolve("review-brief.mjs");
const session = "c9aee50d-ad79-499c-82ae-29138c2be80e";
const complete = "REVIEW_STATUS: complete\nDefects: none\n";

interface Call {
  cli: string; args: string[]; input: string; cwd: string; home: string;
  files: string[]; symlink: boolean; target: string | null; config: string;
}

const fake = `#!/usr/bin/env node
import { appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
const cli = basename(process.argv[1]);
const args = process.argv.slice(2);
if (cli === "gh") {
  appendFileSync(process.env.FAKE_GH + ".args", JSON.stringify(args) + "\\n");
  if (args[0] === "repo") { console.log(JSON.stringify({ visibility: process.env.FAKE_VISIBILITY || "PRIVATE" })); process.exit(0); }
  if (args[1] === "view") { console.log(process.env.FAKE_GH_PR || "{}"); process.exit(0); }
  writeFileSync(process.env.FAKE_GH, JSON.stringify({ args, body: readFileSync(args[args.indexOf("--body-file") + 1], "utf8"), cwd: process.cwd(), repo: process.env.GH_REPO, host: process.env.GH_HOST }));
  process.exit(Number(process.env.FAKE_GH_EXIT || 0));
}
const home = process.env.CODEX_HOME;
const auth = join(home, "auth.json");
const calls = existsSync(process.env.FAKE_CALLS) ? readFileSync(process.env.FAKE_CALLS, "utf8").trim().split("\\n").length : 0;
const symlink = existsSync(auth) && lstatSync(auth).isSymbolicLink();
const input = readFileSync(0, "utf8");
// FAKE_COPY_SINCE: keep the "changes since the last review" file the run prepared, which is deleted with the run.
if (process.env.FAKE_COPY_SINCE) { const since = /read "([^"]+since-last-review\\.patch)"/.exec(input); if (since) writeFileSync(process.env.FAKE_COPY_SINCE, readFileSync(since[1])); }
// An unreadable diff makes kit review's evidence copy fail after the review itself worked.
if (process.env.FAKE_LOCK_DIFF) chmodSync(/Read "([^"]+diff\\.patch)"/.exec(input)[1], 0);
if (process.env.FAKE_STALE_REFS) writeFileSync(join(dirname(/Read "([^"]+diff\\.patch)"/.exec(input)[1]), "refs.txt"), process.env.FAKE_STALE_REFS);
// A read-only .scratch/agent lets the review folder empty out but not go away.
// A held ledger lock makes kit review's budget release fail after the call.
if (process.env.FAKE_LOCK_LEDGER) mkdirSync(process.env.FAKE_LOCK_LEDGER, { recursive: true });
if (process.env.FAKE_LOCK_ARTIFACTS) chmodSync(dirname(dirname(/Read "([^"]+diff\\.patch)"/.exec(input)[1])), 0o555);
appendFileSync(process.env.FAKE_CALLS, JSON.stringify({ cli, args, input, cwd: process.cwd(), home,
  files: readdirSync(home), symlink, target: symlink ? readlinkSync(auth) : null,
  config: existsSync(join(home, "config.toml")) ? readFileSync(join(home, "config.toml"), "utf8") : "" }) + "\\n");
if (process.env.FAKE_ROTATE && symlink && cli === "codex") {
  unlinkSync(auth); writeFileSync(auth, '{"refresh_token":"rotated"}');
}
const resumed = args.includes("resume") || args.includes("--resume");
const mode = process.env.FAKE_MODE || "pass";
// A reviewer that crashes: the OS ends it with a signal before it answers.
if (mode === "crash" && (!process.env.FAKE_CRASH_CLI || process.env.FAKE_CRASH_CLI === cli)) process.kill(process.pid, "SIGKILL");
// A reviewer that exits with the status a shell reports for a crash (128 plus the signal).
if (mode === "crash-exit" && (!process.env.FAKE_CRASH_CLI || process.env.FAKE_CRASH_CLI === cli)) process.exit(139);
// A reviewer whose first call answers badly and whose resumed call then crashes: the review was already used.
if (mode === "retry-crash" && resumed) process.kill(process.pid, "SIGKILL");
const report = mode === "empty-pass" && !resumed ? "" : mode === "retry-fail" || (mode === "retry-crash" && !resumed) || mode === "no-session" || (mode === "retry-pass" && !resumed) || mode === "retry-model" || (mode === "retry-usage-limit" && !resumed) || (mode === "retry-out-of-credit" && !resumed) ? "incomplete reply\\n" : process.env.FAKE_REPORT || ${JSON.stringify(complete)};
const model = mode === "retry-model" && resumed ? "wrong-model" : args[args.indexOf(cli === "claude" ? "--model" : "-m") + 1];
if (cli === "codex") {
  if (!(process.env.FAKE_NO_RETRY_MODEL && resumed)) console.error("model: " + model);
  if (mode !== "no-session") console.error("session id: ${session}");
  console.error("call: " + (calls + 1));
  // Codex echoes the prompt after its header, then logs any work before the limit.
  console.error("--------\\nuser\\n" + input);
  if (mode === "late-usage-limit") console.error("exec\\n/bin/bash -lc 'git diff HEAD~1' in /work\\n succeeded in 12ms:\\ncodex\\nReading the diff.");
  console.error("warning: \`--dangerously-bypass-hook-trust\` is enabled.");
  // A model the account's plan does not offer, as Codex refused gpt-6.1-sol on 2026-12-07.
  if (mode === "model-refused") {
    console.error("warning: Model metadata for \`" + model + "\` not found. Defaulting to fallback metadata; this can degrade performance and cause issues.");
    console.error("ERROR: The '" + model + "' model is not supported when using Codex with a ChatGPT account.");
    process.exit(1);
  }
  if (["usage-limit", "late-usage-limit"].includes(mode) || (mode === "retry-usage-limit" && resumed)) {
    console.error("ERROR: You've hit your usage limit. Upgrade to Pro, or try again at Oct 25th, 2026 3:14 PM.");
    process.exit(1);
  }
  if (!(mode === "missing-pass" && !resumed)) writeFileSync(args[args.indexOf("-o") + 1], report);
} else {
  // Grok prints its refusal on stdout, not stderr.
  if (mode === "late-usage-limit") console.error("read_file file.txt");
  if (["usage-limit", "late-usage-limit"].includes(mode)) {
    console.log("You've hit your usage limit. Try again at 9:00 AM.");
    process.exit(1);
  }
  // An empty account stops Grok after a turn of work.
  // The 402 line alone, as an outright refusal of the first call would be.
  if (mode === "out-of-credit-only") { console.log("402 Payment Required: Grok Build usage balance exhausted"); process.exit(1); }
  if (mode === "out-of-credit" || (mode === "retry-out-of-credit" && resumed)) {
    console.error("read_file file.txt");
    console.log("402 Payment Required: Grok Build usage balance exhausted");
    process.exit(1);
  }
  // Grok's own empty-account failure, as it printed on 2026-10-27: one JSON error event on stdout, the same error on stderr.
  if (mode === "out-of-credit-event") {
    const api = '{\\n  "message": "API error (status 402 Payment Required): Grok Build usage balance exhausted",\\n  "http_status": 402\\n}';
    console.log(JSON.stringify({ type: "error", message: "Internal error: " + api, cwd: process.cwd() }));
    console.error("Error: Internal error: " + api);
    process.exit(1);
  }
  // A hung call: Grok prints its JSON only at the end, so nothing comes before the timeout.
  if (mode === "grok-hang") await new Promise(done => setTimeout(done, 30_000));
  // A provider outage: a 503 closing line after a turn of work.
  if (mode === "outage") { console.error("read_file file.txt"); console.log("503 Service Unavailable"); process.exit(1); }
  // A tool trace and prose that name a 503 and ECONNRESET, then a failure that is not an outage.
  if (mode === "trace-503") { console.error("grep 503 file.txt"); console.error("The handler retries on ECONNRESET."); process.exit(1); }
  // A tool trace that names 402, then a failure that is not about credit.
  if (mode === "trace-402") { console.error("grep 402 file.txt"); process.exit(1); }
  const answer = cli === "grok" ? { text: report } : { result: report };
  const named = cli === "grok" ? { sessionId: "${session}" } : { session_id: "${session}" };
  console.log(JSON.stringify({ ...(mode === "missing-pass" && !resumed ? {} : answer), modelUsage: { [process.env.FAKE_RESULT_MODEL || model]: {} }, ...(mode === "no-session" ? {} : named) }));
}
process.exitCode = Number(process.env.FAKE_EXIT || 0);
`;

function fixture(t: { after: (fn: () => void) => void }, { project = "kit-review", state }: { project?: string; state?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "ase-kit-review-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // The machine-wide review budget lives under XDG_STATE_HOME; a temp one keeps tests off the real count.
  state ??= join(dir, "state");
  const root = join(dir, "work tree"), bin = join(dir, "bin"), main = join(dir, "main"), home = join(dir, "source-home");
  for (const path of [root, bin, main, home]) mkdirSync(path);
  writeFileSync(join(home, "auth.json"), '{"refresh_token":"original"}');
  writeFileSync(join(bin, "package.json"), '{"type":"module"}');
  for (const cli of ["codex", "claude", "gh"]) {
    writeFileSync(join(bin, cli), fake); chmodSync(join(bin, cli), 0o755);
  }
  const git = (...args: string[]) => {
    const result = spawnSync("git", ["-C", root, ...args], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  git("init", "-b", "feature/review");
  git("config", "user.name", "Test"); git("config", "user.email", "test@example.com");
  const commits: string[] = [];
  mkdirSync(join(root, "scripts/agents"), { recursive: true });
  writeFileSync(join(root, "scripts/agents/kit.json"), JSON.stringify({ project, branches: { land: "dev" }, standards: "CODING_STANDARDS.md" }));
  git("add", "scripts/agents/kit.json");
  for (const text of ["base", "first", "second"]) {
    writeFileSync(join(root, "file.txt"), `${text}\n`);
    git("add", "file.txt"); git("commit", "-m", text);
    commits.push(git("rev-parse", "HEAD").trim());
  }
  git("update-ref", "refs/remotes/origin/dev", commits[0]);
  const brief = join(dir, "brief.md"), out = join(dir, "out"), callsFile = join(dir, "calls.jsonl"), ghFile = join(dir, "gh.json");
  writeFileSync(brief, "Hand-written review brief\nScope: git diff HEAD~1...HEAD\n");
  const env = { ...kitEnv(), PATH: `${bin}:${process.env.PATH}`, CODEX_HOME: home, KIT_ROOT: root, KIT_MAIN_ROOT: main, XDG_STATE_HOME: state,
    ASE_OWNER: "review-owner", ASE_AGENT_CLI: "", ASE_REVIEW_MODEL: "", ASE_BUILD_MODEL: "",
    ASE_REVIEW_BUDGET_GPT: "", ASE_REVIEW_BUDGET_GROK: "", ASE_REVIEW_BUDGET_LOCK_MS: "", ASE_AGENT_TIMEOUT: "10s", FAKE_CALLS: callsFile, FAKE_GH: ghFile };
  const invoke = (file: string, args: string[], overrides: NodeJS.ProcessEnv = {}, bash = false) => spawnSync(bash ? "bash" : file, bash ? [file, ...args] : args, {
    cwd: root, env: { ...env, ...overrides }, encoding: "utf8", timeout: 15_000,
  });
  const run = (args: string[] = [], overrides: NodeJS.ProcessEnv = {}, front = false) => invoke(front ? kit : review, front ? ["review", ...args] : args, overrides, front);
  const runAgent = (args: string[] = [], overrides: NodeJS.ProcessEnv = {}) => invoke(agent, ["review", root, brief, "--out", out, ...args], overrides, true);
  const calls = (): Call[] => existsSync(callsFile) ? readFileSync(callsFile, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
  const evidence = (stdout: string) => {
    const lines = stdout.trim().split("\n").filter(line => line.startsWith("RESULT: "));
    assert.equal(lines.length, 1, stdout);
    assert.equal(stdout.trim().split("\n").at(-1), lines[0]);
    const path = / evidence (.+)$/.exec(lines[0])?.[1];
    assert.ok(path, stdout);
    assert.ok(path.startsWith(join(main, ".scratch/reviews/review-owner/")), path);
    assert.match(path.slice(path.lastIndexOf("/") + 1), /^\d{8}T\d{6}Z(?:-\d+)?$/);
    return path;
  };
  const noEvidence = (stdout: string) => {
    const lines = stdout.trim().split("\n");
    assert.equal(lines.filter(line => line.startsWith("RESULT: ")).length, 1, stdout);
    assert.match(lines.at(-1)!, /^RESULT: fail .* evidence none$/);
    assert.equal(existsSync(join(main, ".scratch/reviews")), false);
  };
  const ledger = join(state, "agent-kit/review-budget.json"), legacy = join(main, ".scratch/review-budget.json");
  // This week's counts by family, each { project: count }.
  const counts = () => Object.values(JSON.parse(readFileSync(ledger, "utf8")) as Record<string, Record<string, Record<string, number>>>).at(-1);
  return { dir, root, main, home, brief, out, git, commits, invoke, run, runAgent, calls, evidence, noEvidence, ghFile, state, ledger, legacy, counts };
}

test("kit review help states default scope; invalid flags exit 2 with one RESULT", (t) => {
  const f = fixture(t);
  for (const front of [false, true]) {
    const help = f.run(["--help"], {}, front);
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /Default scope: --base origin\/<land> \(branches\.land in scripts\/agents\/kit\.json\)/);
    assert.match(help.stdout, /ASE_REVIEW_MODEL or claude-opus-5-5/);
    assert.match(help.stdout, /^Effort: high \(ASE_REVIEW_EFFORT overrides it\); a second look takes the table's effort for its model, else medium/m);
    assert.doesNotMatch(help.stdout, /RESULT:/);
  }
  for (const args of [["--wat"], ["--base"], ["--base", "HEAD", "--commit", "HEAD"], ["--pr", "0"], ["--pr", "1.2"], ["--pr", "-1"], ["--base", "HEAD", "--base", "HEAD^"]]) {
    const result = f.run(args);
    assert.equal(result.status, 2, result.stderr);
    f.noEvidence(result.stdout);
  }
  assert.equal(f.calls().length, 0);
});

test("kit review resolves HEAD~1, HEAD^ and short SHAs and saves five evidence files", (t) => {
  const f = fixture(t);
  for (const ref of ["HEAD~1", "HEAD^", f.commits[1].slice(0, 8)]) {
    const result = f.run(["--base", ref], {}, ref === "HEAD~1");
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /RESULT: ok review git diff/);
    assert.ok(result.stdout.includes(complete), "the review text is shown");
    assert.doesNotMatch(result.stdout, /^artifacts: /m);
    const evidence = f.evidence(result.stdout);
    assert.deepEqual(readdirSync(evidence).sort(), ["diff.patch", "findings.json", "refs.txt", "result.md", "run.log"]);
    assert.equal(readFileSync(join(evidence, "diff.patch"), "utf8"), f.git("diff", `${f.commits[1]}...${f.commits[2]}`));
    assert.equal(readFileSync(join(evidence, "refs.txt"), "utf8"), `${f.commits[2]}\n${f.commits[1]}\n`);
    assert.equal(readFileSync(join(evidence, "result.md"), "utf8").trimEnd(), complete.trimEnd());
    assert.match(readFileSync(join(evidence, "run.log"), "utf8"), /claude-opus-5-5/);
    assert.equal(f.calls().at(-1)?.cwd, f.root);
  }
});

test("kit review writes findings.json with kinds and counts, or unreadable for a report that does not parse", (t) => {
  const f = fixture(t);
  const report = "REVIEW_STATUS: complete\nSpec defects:\n- file.txt:1 — P1 ticket: the ticket asks for counts.\nStandards defects:\n- file.txt:1 — **P3 style:** rename it.\n- file.txt:1 — P2: no kind.\nValidation gaps: add a test.\nOptional nits: none.\n";
  const result = f.run(["--commit", "HEAD^"], { FAKE_REPORT: report, ASE_REVIEW_MODEL: "claude-opus-5-5" });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^findings 4: ticket 1, style 1, unsorted 1, gap 1; P1 1, P2 1, P3 1, gap 1$/m);
  const evidence = f.evidence(result.stdout);
  assert.deepEqual(JSON.parse(readFileSync(join(evidence, "findings.json"), "utf8")), {
    model: "claude-opus-5-5", effort: "high", scope: `git diff ${f.commits[1]}^..${f.commits[1]}`, head: f.commits[1],
    findings: [
      { group: "Spec", severity: "P1", kind: "ticket", text: "file.txt:1 — P1 ticket: the ticket asks for counts." },
      { group: "Standards", severity: "P3", kind: "style", text: "file.txt:1 — P3 style: rename it." },
      { group: "Standards", severity: "P2", kind: "unsorted", text: "file.txt:1 — P2: no kind." },
      { group: "Validation gaps", severity: null, kind: null, text: "add a test." },
    ],
    counts: { kind: { fault: 0, ticket: 1, race: 0, style: 1, unsorted: 1, gap: 1 }, severity: { P0: 0, P1: 1, P2: 1, P3: 1, none: 0, gap: 1 } },
    notes: 0,
  });
  // ASE_REVIEW_EFFORT reaches the reviewer's CLI and the record.
  const effort = f.run(["--commit", "HEAD^"], { FAKE_REPORT: report, ASE_REVIEW_EFFORT: "xhigh" });
  assert.equal(effort.status, 0, effort.stderr);
  const effortCall = f.calls().at(-1)!;
  assert.equal(effortCall.args[effortCall.args.indexOf("--effort") + 1], "xhigh");
  assert.equal(JSON.parse(readFileSync(join(f.evidence(effort.stdout), "findings.json"), "utf8")).effort, "xhigh");
  const noted = f.run([], { FAKE_REPORT: "REVIEW_STATUS: complete\nDefects:\nStandards:\nNo section of CODING_STANDARDS.md applies to this change.\nValidation gaps: none.\n" });
  assert.equal(noted.status, 0, noted.stderr);
  assert.match(noted.stdout, /^findings 0$/m);
  const notedRecord = JSON.parse(readFileSync(join(f.evidence(noted.stdout), "findings.json"), "utf8"));
  assert.deepEqual([notedRecord.findings, notedRecord.notes], [[], 1]);
  const unreadable = f.run([], { FAKE_REPORT: "REVIEW_STATUS: complete\nLooks fine to me.\n" });
  assert.equal(unreadable.status, 0, unreadable.stderr);
  assert.match(unreadable.stdout, /^findings unreadable$/m);
  // The earlier base-scope review (the clean one) links the chain: this one is its next round.
  const unreadableRecord = JSON.parse(readFileSync(join(f.evidence(unreadable.stdout), "findings.json"), "utf8"));
  assert.match(unreadableRecord.previous, /^\d{8}T\d{6}Z/);
  delete unreadableRecord.previous;
  assert.deepEqual(unreadableRecord, {
    model: "claude-opus-5-5", effort: "high", scope: `git diff ${f.commits[0]}...HEAD`, head: f.commits[2], round: 2, branch: "feature/review", unreadable: true,
  });
});

test("the review brief names the four kinds with an example each", () => {
  assert.match(reviewFormat, /P1 fault: evidence and fix/);
  for (const kind of ["fault", "ticket", "race", "style"]) assert.match(reviewFormat, new RegExp(`^${kind}: .+\\(.*P[0-3] ${kind}: .+\\)\\.?$`, "m"));
});

test("kit review defaults to origin/dev and omits ticket sources when no ticket is supplied", (t) => {
  const f = fixture(t);
  // A spent GPT budget must not stop the default review: it never touches the budget.
  const result = f.run([], { ASE_REVIEW_BUDGET_GPT: "0" });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /scope: --base origin\/dev/);
  assert.match(result.stdout, /^model: claude-opus-5-5$/m);
  assert.doesNotMatch(result.stdout, /^budget:/m);
  assert.ok(!existsSync(f.ledger) || !f.counts()?.gpt);
  assert.equal(f.calls()[0].cli, "claude");
  assert.ok(f.calls()[0].input.includes(`Scope: git diff ${f.commits[0]}...HEAD`));
  assert.match(f.calls()[0].input, /Spec axis: no ticket supplied/);
  assert.equal(readFileSync(join(f.evidence(result.stdout), "refs.txt"), "utf8"), `${f.commits[2]}\n${f.commits[0]}\n`);
});

test("kit review picks a reviewer that did not write the change, and a model named by hand stays with a note", (t) => {
  const f = fixture(t);
  const by = (name: string) => f.git("commit", "--allow-empty", "-q", "-m", `Change\n\nCo-Authored-By: Claude ${name} <noreply@anthropic.com>`);
  by("Sonnet 5.5");
  const other = f.run([]);
  assert.match(other.stdout, /^model: claude-opus-5-5$/m);
  assert.doesNotMatch(other.stdout, /^(?:reviewer|note):/m);
  f.git("reset", "-q", "--hard", "HEAD^");
  by("Opus 5.5");
  const swapped = f.run([]);
  assert.equal(swapped.status, 0, swapped.stdout + swapped.stderr);
  assert.match(swapped.stdout, /^reviewer: claude-sonnet-5-5, since claude-opus-5-5 wrote commits in this change$/m);
  assert.match(swapped.stdout, /^model: claude-sonnet-5-5$/m);
  assert.doesNotMatch(swapped.stdout, /^note:/m);
  const named = f.run([], { ASE_REVIEW_MODEL: "claude-opus-5-5" });
  assert.match(named.stdout, /^model: claude-opus-5-5$/m);
  assert.match(named.stdout, /^note: claude-opus-5-5 also wrote commits in this change/m);
  assert.match(f.run([], { ASE_REVIEW_MODEL: "opus" }).stdout, /^note: claude-opus-5-5 also wrote commits in this change/m);
  assert.match(f.run([], { ASE_AGENT_CLI: "claude" }).stdout, /^reviewer: claude-sonnet-5-5, since/m);
  assert.match(f.run([], { ASE_AGENT_CLI: "claude", ASE_REVIEW_MODEL: "claude-opus-5-5" }).stdout, /^note: claude-opus-5-5 also wrote/m);
  assert.doesNotMatch(f.run([], { ASE_AGENT_CLI: "codex" }).stdout, /^(?:reviewer|note):/m);
  // Only the commits under review count: the one before Opus's has another author.
  assert.match(f.run(["--commit", "HEAD^"]).stdout, /^model: claude-opus-5-5$/m);
  // Both wrote some: the one that did not start the change reviews, and the note says it is not fully independent.
  by("Sonnet 5.5");
  const both = f.run([]);
  assert.match(both.stdout, /^reviewer: claude-sonnet-5-5, since/m);
  assert.match(both.stdout, /^note: claude-sonnet-5-5 also wrote/m);
});

test("the brief names only the checks and standards files the settings set", t => {
  const f = fixture(t);
  // techies-playground's minimal settings (research 04), with AGENTS.md standing in for a standards file.
  writeFileSync(join(f.root, "scripts/agents/kit.json"), JSON.stringify({ project: "techies-playground", branches: { land: "dev" },
    checks: { test: "npm test" }, standards: ["AGENTS.md", "docs/agents/agent-scripts.md"] }));
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  const brief = f.calls()[0].input;
  assert.match(brief, /^Standards axis: apply AGENTS\.md and docs\/agents\/agent-scripts\.md; cite the applicable rule with each defect\.$/m);
  assert.match(brief, /^The author already ran npm test; do not report inability to run tests\.$/m);
  assert.doesNotMatch(brief, /check\/test\/lint|npm run|touched specs/);
  writeFileSync(join(f.root, "scripts/agents/kit.json"), JSON.stringify({ project: "techies-playground", branches: { land: "dev" } }));
  assert.equal(f.run().status, 0);
  assert.match(f.calls()[1].input, /^The project sets no checks in scripts\/agents\/kit\.json; do not assume any ran, and do not report inability to run tests\.$/m);
});

test("builder briefs name kit unit, the type check, lint and specs only when the settings set them", t => {
  const root = mkdtempSync(join(tmpdir(), "kit-builder-checks-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.deepEqual(builderChecks(root, { checks: { test: "npm test" } }), { unit: false, check: null, lint: null, specs: false });
  mkdirSync(join(root, "project.d"));
  writeFileSync(join(root, "project.d/specs.sh"), "#!/bin/sh\n", { mode: 0o755 });
  writeFileSync(join(root, "project.d/notes"), "not a command\n");
  assert.deepEqual(builderChecks(root, { commands: "project.d", unit: { files: ["", "src/**/*.test.js"] }, checks: { check: " npm run check ", lint: "npm run lint" } }),
    { unit: true, check: "npm run check", lint: "npm run lint", specs: true });
  assert.equal(builderChecks(root, { commands: "project.d", unit: { files: "" } }).unit, false);
});

test("review briefs carry declined findings and reasons into kit review", t => {
  const f = fixture(t);
  const declined = ["file.txt:1 — reject deletion: the spec requires this line."];
  const ticket = "ticket.md"; writeFileSync(join(f.root, ticket), "Review this ticket.\n");
  for (const brief of [reviewBrief(ticket, "", "HEAD^", f.root, declined), ticketReviewBrief(ticket, "HEAD^", f.root, declined)]) {
    assert.ok(brief.includes(`Declined by the author (with reasons):\n- ${declined[0]}`));
    assert.match(brief, /Report a declined finding again only if the reason is wrong, and say why\./);
  }
  assert.doesNotMatch(reviewBrief(ticket, "", "HEAD^", f.root), /Declined by the author/);
  // Nothing hands a list over through the environment any more (the cut kit fix set ASE_REVIEW_DECLINED): kit review ignores it.
  const result = f.run(["--ticket", ticket], { ASE_REVIEW_DECLINED: JSON.stringify(declined) });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(!f.calls()[0].input.includes(declined[0]));
  assert.throws(() => reviewBrief(ticket, "", "HEAD^", f.root, "bad list"), /declined findings/);
});

test("a same-head rerun's brief carries the builder's saved declined findings once, with or without a ticket", t => {
  const f = fixture(t);
  const ticket = "ticket.md"; writeFileSync(join(f.root, ticket), "Review this ticket.\n");
  const first = f.run(["--ticket", ticket], { FAKE_REPORT: "REVIEW_STATUS: complete\nDefects:\n- file.txt:1 — P1 fault: the save drops the second write.\nValidation gaps: none.\n", ASE_REVIEW_MODEL: "claude-opus-5-5" });
  assert.equal(first.status, 0, first.stderr);
  const file = join(f.evidence(first.stdout), "findings.json");
  const saved = { text: "file.txt:1 — P2 style: rename it", reason: "the spec keeps the name", round: 1 };
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), declined: [saved] }));
  const handed = ["file.txt:1 — P2 style: rename it — reason: the spec keeps the name"];
  const mark = (id: string) => `REVIEW_STATUS: complete\nPrevious findings:\n${id}: still open (P1): still drops\n\nDefects: none\nValidation gaps: none.\n`;
  // A rerun by hand (no ticket, nothing handed over): the saved ones are listed in the section itself.
  const byHand = f.run([], { FAKE_REPORT: mark("R1-1"), ASE_REVIEW_MODEL: "claude-opus-5-5" });
  assert.equal(byHand.status, 0, byHand.stderr);
  const listed = f.calls().at(-1)!.input;
  assert.match(listed, /Declined by the builder \(with reasons\):\n- file\.txt:1 — P2 style: rename it — reason: the spec keeps the name/);
  assert.match(listed, /its declined findings and their reasons are listed below/);
  assert.ok(!listed.includes("Declined by the author (with reasons):"));
  // With the ticket, a list in the old ASE_REVIEW_DECLINED (the cut kit fix set it) is ignored: only saved ones count,
  // and the last review saved none.
  const withTicket = f.run(["--ticket", ticket], { FAKE_REPORT: mark("R2-1"), ASE_REVIEW_MODEL: "claude-opus-5-5", ASE_REVIEW_DECLINED: JSON.stringify(handed) });
  assert.equal(withTicket.status, 0, withTicket.stderr);
  const input = f.calls().at(-1)!.input;
  assert.doesNotMatch(input, /Declined by the (?:author|builder) \(with reasons\):/);
  assert.match(input, /no declined finding was recorded/);
  // Nothing saved and nothing handed over: the section says none were recorded.
  const none = f.run([], { FAKE_REPORT: mark("R3-1"), ASE_REVIEW_MODEL: "claude-opus-5-5" });
  assert.equal(none.status, 0, none.stderr);
  assert.match(f.calls().at(-1)!.input, /no declined finding was recorded/);
  assert.doesNotMatch(f.calls().at(-1)!.input, /Declined by the (?:builder|author)/);
});

test("single-commit scope reviews that commit even when it is not HEAD; brief scope parses without flags", (t) => {
  const f = fixture(t);
  const result = f.run(["--commit", f.commits[1].slice(0, 8)]);
  assert.equal(result.status, 0, result.stderr);
  const evidence = f.evidence(result.stdout);
  assert.equal(readFileSync(join(evidence, "refs.txt"), "utf8"), `${f.commits[1]}\n${f.commits[0]}\n`);
  assert.equal(readFileSync(join(evidence, "diff.patch"), "utf8"), f.git("diff", f.commits[0], f.commits[1]));
  assert.ok(f.calls()[0].input.includes(`git diff ${f.commits[1]}^..${f.commits[1]}`));
  writeFileSync(f.brief, `Scope: git diff ${f.commits[1]}^..${f.commits[1]}\n`);
  const inferred = f.runAgent();
  assert.equal(inferred.status, 0, inferred.stderr);
  assert.equal(readFileSync(join(f.out, "commits.log"), "utf8"), f.git("log", "--oneline", `${f.commits[0]}..${f.commits[1]}`));
  assert.equal(readFileSync(join(f.out, "refs.txt"), "utf8"), `${f.commits[1]}\n${f.commits[0]}\n`);
});

test("bad refs and absent scopes fail, and an empty diff is skipped, before a CLI is called", (t) => {
  const f = fixture(t);
  for (const ref of ["not-a-ref", "--output=x", "HEAD;echo bad"]) {
    const result = f.run(["--base", ref]);
    assert.ok(result.status !== 0);
    assert.ok(result.stderr.includes(ref));
    f.noEvidence(result.stdout);
  }
  // An empty diff is nothing to review, not a failure: a skip with exit 3, no call, no evidence folder, so a no-code merge can go on.
  for (const front of [false, true]) {
    const empty = f.run(["--base", "HEAD"], {}, front);
    assert.equal(empty.status, 3, empty.stderr);
    assert.ok(empty.stdout.includes(`nothing to review: git diff ${f.commits[2]}...HEAD is empty`), empty.stdout);
    assert.equal(empty.stdout.trim().split("\n").at(-1), `RESULT: skip review nothing to review (git diff ${f.commits[2]}...HEAD is empty)`);
    assert.doesNotMatch(empty.stderr, /problem:/);
    assert.equal(existsSync(join(f.main, ".scratch/reviews")), false);
  }
  f.git("commit", "--allow-empty", "-m", "no code");
  const noCode = f.run(["--commit", "HEAD"]);
  assert.equal(noCode.status, 3, noCode.stdout + noCode.stderr);
  assert.match(noCode.stdout.trim().split("\n").at(-1)!, /^RESULT: skip review nothing to review \(git diff .* is empty\)$/);
  writeFileSync(f.brief, "No scope\n");
  const missing = f.runAgent();
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /problem: brief has no review scope; pass --base REF or --commit SHA/);
  assert.equal(f.calls().length, 0);
});

test("runner appends the footer exactly once to generated, handwritten and already formatted briefs", (t) => {
  const f = fixture(t);
  const generated = reviewBrief("ticket.md", "", "HEAD^", f.root);
  assert.ok(!generated.includes(reviewFormat));
  for (const severity of ["P0:", "P1:", "P2:", "P3:"]) assert.ok(reviewFormat.includes(severity));
  assert.match(reviewFormat, /Spec defect that breaks a "Done when" item/);
  assert.match(reviewFormat, /Validation gaps:.*no severity/);
  // Every review goes through this one prompt step (agent-run.mjs preparePrompt), the second look's and kit ux's
  // too (its brief names plain English as the part of the format that applies), so each is asked for plain English; the wording is pinned here, other tests import it.
  const plain = "Write in plain English: Lex reads every report, ticket and commit message.";
  assert.equal(plainEnglish, plain);
  for (const brief of [generated, "Hand-written brief", `${generated}${reviewFormat}`]) {
    writeFileSync(f.brief, brief);
    const result = f.runAgent(["--base", "HEAD^"]);
    assert.equal(result.status, 0, result.stderr);
    const input = f.calls().at(-1)!.input;
    assert.equal(input.split(reviewFormat).length - 1, 1);
    assert.equal(input.split("Required format:").length - 1, 1);
    assert.ok(input.split("\n").includes(plain), input);
  }
});

for (const model of ["gpt-6.1-sol", "claude-opus-5-5"]) for (const mode of ["retry-fail", "retry-pass"]) {
  test(`${model} ${mode} resumes exactly once in the same session and saves evidence`, (t) => {
    const f = fixture(t);
    const result = f.run(["--base", "HEAD^"], { ASE_REVIEW_MODEL: model, FAKE_MODE: mode });
    assert.equal(result.status, mode === "retry-pass" ? 0 : 1, result.stderr);
    const calls = f.calls();
    assert.equal(calls.length, 2);
    assert.ok(calls[1].args.includes(session));
    assert.equal(calls[1].home, calls[0].home);
    assert.equal(calls[1].args[calls[1].args.indexOf(model.startsWith("claude") ? "--model" : "-m") + 1], model);
    assert.match(calls[1].input, /^Your reply must start with the line REVIEW_STATUS: complete/);
    assert.ok(calls[1].args.includes(model.startsWith("claude") ? "--resume" : "resume"));
    if (!model.startsWith("claude")) {
      assert.deepEqual(calls[1].args.slice(0, 2), ["exec", "resume"]);
      // The key lock's read-only permissions profile (key-guard.mjs) holds the resumed review, as it held the first call.
      assert.ok(calls[1].args.includes('default_permissions="kit-review"') && calls[1].args.includes("permissions.kit-review.network={enabled=false}"));
      for (const flag of ["-C", "-s", "--ephemeral"]) assert.ok(!calls[1].args.includes(flag));
    }
    const evidence = f.evidence(result.stdout);
    assert.equal(readdirSync(evidence).length, 5);
    const log = readFileSync(join(evidence, "run.log"), "utf8");
    assert.ok(model.startsWith("claude") ? log.split("modelUsage").length === 3 : log.includes("call: 1") && log.includes("call: 2"));
    if (mode === "retry-fail") assert.match(result.stderr, /problem: result lacks REVIEW_STATUS: complete/);
    else assert.equal(readFileSync(join(evidence, "result.md"), "utf8").trimEnd(), complete.trimEnd());
    assert.equal(JSON.parse(readFileSync(join(evidence, "findings.json"), "utf8")).unreadable, mode === "retry-fail" ? true : undefined);
  });
}

test("missing session never opens a fresh session; nonzero exit never retries", (t) => {
  for (const model of ["gpt-6.1-sol", "claude-opus-5-5"]) for (const mode of ["no-session", "retry-fail"]) {
    const f = fixture(t);
    const result = f.run([], { ASE_REVIEW_MODEL: model, FAKE_MODE: mode, ...(mode === "retry-fail" ? { FAKE_EXIT: "7" } : {}) });
    assert.equal(result.status, 1, result.stderr);
    assert.equal(f.calls().length, 1);
    if (mode === "no-session") assert.match(result.stderr, /lacks REVIEW_STATUS/);
  }
});

test("empty or absent reports retry once after a successful exit for either CLI", (t) => {
  for (const model of ["gpt-6.1-sol", "claude-opus-5-5"]) for (const mode of ["empty-pass", "missing-pass"]) {
    const f = fixture(t);
    const result = f.run([], { ASE_REVIEW_MODEL: model, FAKE_MODE: mode });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(f.calls().length, 2);
    assert.ok(f.calls()[1].args.includes(session));
    assert.equal(readFileSync(join(f.evidence(result.stdout), "result.md"), "utf8").trimEnd(), complete.trimEnd());
  }
});

test("resume must still report the requested model", (t) => {
  for (const overrides of [{ FAKE_MODE: "retry-model" }, { FAKE_MODE: "retry-pass", FAKE_NO_RETRY_MODEL: "1" }]) {
    const f = fixture(t);
    const result = f.run([], { ASE_REVIEW_MODEL: "gpt-6.1-sol", ...overrides });
    assert.equal(result.status, 1, result.stderr);
    assert.equal(f.calls().length, 2);
    assert.match(result.stderr, /requested model/);
  }
});

test("Codex reviews start with only a symlinked auth and isolated config, then remove the home", (t) => {
  const f = fixture(t);
  const result = f.run([], { ASE_REVIEW_MODEL: "gpt-6.1-sol" });
  assert.equal(result.status, 0, result.stderr);
  const call = f.calls()[0];
  assert.notEqual(call.home, f.home);
  assert.deepEqual(call.files.sort(), ["auth.json", "config.toml"]);
  assert.equal(call.symlink, true);
  assert.equal(call.target, join(f.home, "auth.json"));
  assert.equal(call.config, codexReviewConfig);
  assert.match(call.config, /\[skills\.bundled\]\nenabled = false/);
  assert.match(call.config, /include_instructions = false/);
  assert.match(call.config, /plugins = false\napps = false\nmemories = false/);
  assert.doesNotMatch(call.config, /\[mcp_servers/);
  assert.equal(existsSync(call.home), false);
  const created = makeCodexReviewHome(f.home);
  t.after(() => rmSync(created.home, { recursive: true, force: true }));
  assert.equal(created.sourceAuth, join(f.home, "auth.json"));
  assert.deepEqual(readdirSync(created.home).sort(), ["auth.json", "config.toml"]);
});

test("missing Codex auth names its source; builds keep normal CODEX_HOME", (t) => {
  const f = fixture(t);
  const build = f.invoke(agent, ["build", f.root, f.brief, "--out", f.out], { ASE_BUILD_MODEL: "gpt-6.1-sol" }, true);
  assert.equal(build.status, 0, build.stderr);
  assert.equal(f.calls()[0].home, f.home);
  assert.equal(existsSync(f.home), true);
  rmSync(join(f.home, "auth.json"));
  const result = f.run([], { ASE_REVIEW_MODEL: "gpt-6.1-sol" });
  assert.equal(result.status, 1);
  assert.ok(result.stderr.includes(`problem: no Codex auth at ${join(f.home, "auth.json")}`));
  assert.equal(f.calls().length, 1);
});

test("replaced auth is copied back with mode 0600 even when review fails; home is removed", (t) => {
  const f = fixture(t);
  const result = f.run([], { ASE_REVIEW_MODEL: "gpt-6.1-sol", FAKE_ROTATE: "1", FAKE_MODE: "retry-fail" });
  assert.equal(result.status, 1, result.stderr);
  assert.equal(readFileSync(join(f.home, "auth.json"), "utf8"), '{"refresh_token":"rotated"}');
  assert.equal(statSync(join(f.home, "auth.json")).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(f.home), ["auth.json"]);
  assert.equal(existsSync(f.calls()[0].home), false);
});

test("ticket brief keeps ticket links and implicit ../spec.md, supports positional base and --commit", (t) => {
  const f = fixture(t);
  mkdirSync(join(f.root, "tickets"));
  const ticket = "tickets/05.md";
  writeFileSync(join(f.root, ticket), "[Decision](../decision.md)\n");
  writeFileSync(join(f.root, "spec.md"), "spec\n");
  for (const args of [[ticket, "HEAD^"], [ticket, "--commit", f.commits[1]]]) {
    const brief = f.invoke(process.execPath, [briefScript, ...args]);
    assert.equal(brief.status, 0, brief.stderr);
    assert.match(brief.stdout, /Spec axis: read tickets\/05.md, decision.md, spec.md/);
    writeFileSync(f.brief, brief.stdout);
    const result = f.runAgent();
    assert.equal(result.status, 0, result.stderr);
  }
  const result = f.run(["--ticket", ticket]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(f.calls().at(-1)!.input, /Spec axis: read tickets\/05.md, decision.md, spec.md/);
});

test("--pr posts counts even on private repos and retains evidence on gh failure", (t) => {
  const f = fixture(t);
  for (const fail of [false, true]) {
    const result = f.run(["--base", "HEAD^", "--pr", "123"], { FAKE_GH_EXIT: fail ? "1" : "0" });
    assert.equal(result.status, fail ? 1 : 0, result.stderr);
    const evidence = f.evidence(result.stdout);
    const posted: { args: string[]; body: string; cwd: string } = JSON.parse(readFileSync(f.ghFile, "utf8"));
    assert.deepEqual(posted.args.slice(0, 4), ["pr", "comment", "123", "--body-file"]);
    assert.equal(posted.cwd, f.root);
    assert.equal(posted.body, "Review: complete\nModel: claude-opus-5-5\nfindings 0\n");
    assert.equal(readFileSync(join(evidence, "result.md"), "utf8").trimEnd(), complete.trimEnd());
  }
});

test("--pr files the review under the card the PR names, and under none without an answer", (t) => {
  const f = fixture(t), board = join(f.main, ".scratch/scoreboard");
  assert.equal(f.run(["--base", "HEAD^", "--pr", "123"], { FAKE_GH_PR: "no answer" }).status, 0);
  assert.deepEqual(readdirSync(board), ["_untracked"]);
  const result = f.run(["--base", "HEAD^", "--pr", "123"], { FAKE_GH_PR: JSON.stringify({ title: "Name the card", body: "For TOOLS-646." }) });
  assert.equal(result.status, 0, result.stderr);
  const [name] = readdirSync(join(board, "TOOLS-646"));
  assert.equal(JSON.parse(readFileSync(join(board, "TOOLS-646", name), "utf8")).reviews.length, 2);
  assert.deepEqual(readdirSync(join(board, "_untracked")), []);
});

test("--pr posts on origin's GitHub repo, not the upstream a site made from the starter also has", (t) => {
  const f = fixture(t);
  f.git("remote", "add", "origin", "https://github.com/acme/site.git");
  f.git("remote", "add", "upstream", "https://github.com/acme/starter.git");
  const result = f.run(["--base", "HEAD^", "--pr", "7"], { GH_REPO: "acme/starter" });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const posted: { args: string[]; repo?: string; host?: string } = JSON.parse(readFileSync(f.ghFile, "utf8"));
  assert.deepEqual(posted.args.slice(0, 3), ["pr", "comment", "7"]);
  assert.deepEqual([posted.repo, posted.host], ["acme/site", "github.com"]);
  // An enterprise origin: its host goes to GH_HOST too.
  f.git("remote", "set-url", "origin", "git@git.example.com:acme/site.git");
  assert.equal(f.run(["--base", "HEAD^", "--pr", "7"], { GH_REPO: "acme/starter", GH_HOST: "github.com" }).status, 0);
  const enterprise: { repo?: string; host?: string } = JSON.parse(readFileSync(f.ghFile, "utf8"));
  assert.deepEqual([enterprise.repo, enterprise.host], ["git.example.com/acme/site", "git.example.com"]);
});

// TOOLS-579: without gh (Windows), --pr posts through GitHub's API with a token; with none, the review stands, unposted.
test("--pr without gh posts through GitHub's API with a token, and without one says the review was not posted", async (t) => {
  const f = fixture(t), token = "ghp_kitReviewToken579";
  rmSync(join(f.dir, "bin", "gh"));
  const github = await githubStub(t, { "POST /repos/acme/site/issues/7/comments": { status: 201, body: { html_url: "https://github.com/acme/site/pull/7#issuecomment-1" } } });
  // No credential helper either: git's global and system config are left out. The kit puts Node's folder first on
  // PATH, so that folder must not hold the machine's real reviewers, which would run instead of the fakes in bin.
  const noGh = { PATH: `${join(f.dir, "bin")}:${pathWithout(f.dir, ["gh", "codex", "claude", "grok"], "no-gh-bin")}`, GH_REPO: "acme/site", KIT_GH_API: github.url,
    GH_TOKEN: undefined, GITHUB_TOKEN: undefined, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const unposted = f.run(["--base", "HEAD^", "--pr", "7"], noGh);
  assert.equal(unposted.status, 0, unposted.stdout + unposted.stderr);
  assert.match(unposted.stdout + unposted.stderr, /review: not posted on PR #7: no gh and no GitHub token on this machine/);
  assert.match(unposted.stdout, /^RESULT: ok /m);
  assert.deepEqual(github.requests(), []);
  const posted = f.run(["--base", "HEAD^", "--pr", "7"], { ...noGh, GH_TOKEN: token });
  assert.equal(posted.status, 0, posted.stdout + posted.stderr);
  // The PR is read once, for the card it names; the stub has no answer to that, and the review is posted all the same.
  const [read, comment, ...more] = github.requests();
  assert.equal(`${read.method} ${read.path}`, "GET /repos/acme/site/pulls/7");
  assert.deepEqual(more, []);
  assert.equal(comment.authorization, `Bearer ${token}`);
  assert.equal(comment.body.body, "Review: complete\nModel: claude-opus-5-5\nfindings 0\n");
  assert.ok(!(posted.stdout + posted.stderr).includes(token), "the token is printed");
});

test("kit review removes its temporary files after a good save and keeps them, named, when a copy fails", (t) => {
  const f = fixture(t);
  const artifacts = join(f.root, ".scratch/agent");
  const temporaries = () => readdirSync(artifacts).filter(name => name.startsWith("kit-review-"));
  const saved = f.run();
  assert.equal(saved.status, 0, saved.stderr);
  f.evidence(saved.stdout);
  assert.deepEqual(temporaries(), []);
  if (process.getuid?.() === 0) return t.skip("root reads unreadable files");
  const failed = f.run([], { FAKE_LOCK_DIFF: "1" });
  assert.equal(failed.status, 1, failed.stdout + failed.stderr);
  const kept = temporaries();
  assert.equal(kept.length, 1);
  const path = join(artifacts, kept[0]);
  assert.ok(failed.stderr.includes(`problem: review files kept in ${path}\n`), failed.stderr);
  assert.equal(readFileSync(join(path, "out.md"), "utf8").trimEnd(), complete.trimEnd());
  assert.match(failed.stdout.trim().split("\n").at(-1)!, /^RESULT: fail saving evidence failed: EACCES.* evidence \//);
});

test("review evidence keeps the temporary folder when findings.json fails after every copy, and removes it after a good save", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ase-review-evidence-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const temporary = join(dir, "kit-review-x"), evidence = join(dir, "evidence");
  const sources = ["diff.patch", "out.md", "refs.txt", "run.log"];
  mkdirSync(temporary);
  for (const name of sources) writeFileSync(join(temporary, name), `${name}\n`);
  // A directory at the destination makes the rename fail after all four copies are in.
  const blocked = () => { mkdirSync(join(evidence, "findings.json"), { recursive: true }); return evidence; };
  assert.throws(() => saveReview(temporary, blocked, (text: string) => ({ text })), { code: "EISDIR" });
  assert.deepEqual(readdirSync(temporary).sort(), sources);
  assert.deepEqual(readdirSync(evidence).sort(), ["diff.patch", "findings.json", "refs.txt", "result.md", "run.log"]);
  rmSync(evidence, { recursive: true });
  const saved = saveReview(temporary, () => { mkdirSync(evidence); return evidence; }, (text: string) => ({ text }));
  assert.deepEqual(saved, { evidence, record: { text: "out.md\n" }, cleanup: null });
  assert.equal(existsSync(temporary), false);
  assert.deepEqual(readdirSync(evidence).sort(), ["diff.patch", "findings.json", "refs.txt", "result.md", "run.log"]);
  assert.deepEqual(JSON.parse(readFileSync(join(evidence, "findings.json"), "utf8")), { text: "out.md\n" });
});

test("review evidence stays saved when only removing the temporary folder fails", (t) => {
  if (process.getuid?.() === 0) return t.skip("root removes from read-only folders");
  const dir = mkdtempSync(join(tmpdir(), "ase-review-evidence-test-"));
  const parent = join(dir, "agent"), temporary = join(parent, "kit-review-x"), evidence = join(dir, "evidence");
  const sources = ["diff.patch", "out.md", "refs.txt", "run.log"];
  mkdirSync(temporary, { recursive: true });
  for (const name of sources) writeFileSync(join(temporary, name), `${name}\n`);
  // A read-only parent lets the files go but not the folder itself.
  chmodSync(parent, 0o555);
  t.after(() => { chmodSync(parent, 0o755); rmSync(dir, { recursive: true, force: true }); });
  const saved = saveReview(temporary, () => { mkdirSync(evidence); return evidence; }, (text: string) => ({ text }));
  assert.equal(saved.evidence, evidence);
  assert.match(saved.cleanup, /EACCES/);
  assert.deepEqual(readdirSync(evidence).sort(), ["diff.patch", "findings.json", "refs.txt", "result.md", "run.log"]);
  assert.equal(readFileSync(join(evidence, "result.md"), "utf8"), "out.md\n");
});

test("kit review keeps its result when only removing the temporary folder fails", (t) => {
  if (process.getuid?.() === 0) return t.skip("root removes from read-only folders");
  const f = fixture(t);
  const artifacts = join(f.root, ".scratch/agent");
  let result;
  try { result = f.run([], { FAKE_LOCK_ARTIFACTS: "1" }); }
  finally { chmodSync(artifacts, 0o755); }
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const [kept] = readdirSync(artifacts).filter(name => name.startsWith("kit-review-"));
  assert.ok(kept, "the empty review folder is left behind");
  assert.ok(result.stderr.includes(`problem: removing ${join(artifacts, kept)} failed: EACCES`), result.stderr);
  assert.match(result.stdout.trim().split("\n").at(-1)!, /^RESULT: ok review /);
  const evidence = f.evidence(result.stdout);
  assert.deepEqual(readdirSync(evidence).sort(), ["diff.patch", "findings.json", "refs.txt", "result.md", "run.log"]);
});

test("evidence timestamp collisions add a suffix and leave existing evidence intact", (t) => {
  const f = fixture(t);
  const parent = join(f.main, ".scratch/reviews/review-owner");
  const occupied: string[] = [];
  // One clock reading for all of them: a second that ticks over between two readings would leave a gap.
  const now = Date.now();
  for (let offset = -1; offset <= 4; offset++) {
    const time = new Date(now + offset * 1000).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
    const path = join(parent, time);
    mkdirSync(path, { recursive: true }); writeFileSync(join(path, "keep"), "old evidence");
    occupied.push(path);
  }
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  assert.match(f.evidence(result.stdout), /Z-1$/);
  for (const path of occupied) assert.equal(readFileSync(join(path, "keep"), "utf8"), "old evidence");
});

test("an explicit ASE_REVIEW_MODEL=gpt-6.1-sol still selects Sol", (t) => {
  const f = fixture(t);
  const result = f.run([], { ASE_REVIEW_MODEL: "gpt-6.1-sol", ASE_REVIEW_BUDGET_GPT: "1" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(f.calls()[0].cli, "codex");
  assert.equal(f.calls()[0].args[f.calls()[0].args.indexOf("-m") + 1], "gpt-6.1-sol");
  assert.match(result.stdout, /^model: gpt-6.1-sol$/m);
  assert.match(result.stdout, /^budget: gpt 1\/1 in /m);
});

test("kit review counts outside reviews per week, refuses at the budget and never counts Claude", (t) => {
  const f = fixture(t);
  const first = f.run(["--base", "HEAD~1"], { ASE_REVIEW_MODEL: "gpt-6.1-sol", ASE_REVIEW_BUDGET_GPT: "1" });
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /^budget: gpt 1\/1 in \d{4}-W\d{2} \(kit-review 1 of its share of 1\)$/m);
  const refused = f.run(["--base", "HEAD~1"], { ASE_REVIEW_MODEL: "gpt-6.1-sol", ASE_REVIEW_BUDGET_GPT: "1" });
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /^problem: gpt review budget used up: 1\/1 in \d{4}-W\d{2}; raise ASE_REVIEW_BUDGET_GPT to override$/m);
  assert.match(refused.stdout.trim().split("\n").at(-1)!, /^RESULT: fail gpt review budget used up: .* evidence none$/);
  assert.equal(f.calls().length, 1);
  const claude = f.run(["--base", "HEAD~1"], { ASE_REVIEW_MODEL: "claude-haiku-5-5", ASE_REVIEW_BUDGET_GPT: "0" });
  assert.equal(claude.status, 0, claude.stderr);
  assert.doesNotMatch(claude.stdout, /^budget:/m);
  // An empty diff never reaches the model, so nothing is reserved for it.
  const empty = f.run(["--base", "HEAD"], { ASE_REVIEW_MODEL: "gpt-6.1-sol", ASE_REVIEW_BUDGET_GPT: "4" });
  assert.equal(empty.status, 3);
  assert.match(empty.stdout, /nothing to review/);
  assert.deepEqual(f.counts(), { gpt: { "kit-review": 1 } });
  assert.equal(f.calls().length, 2);
});

test("kit review refuses an unknown model or a paid OpenCode one before any call or count, and counts openai/… on OpenCode as GPT", (t) => {
  const f = fixture(t);
  withOpencode(f);
  const unknown = (model: string) => `problem: unknown review model ${model}; use claude-*, grok-*, gpt-* or opencode/<model>`;
  for (const [overrides, problem] of [
    [{ ASE_REVIEW_MODEL: "deepseek-v4.1" }, unknown("deepseek-v4.1")],
    [{ ASE_REVIEW_MODEL: "opencod/x" }, unknown("opencod/x")],
    [{ ASE_REVIEW_MODEL: "opencode/big-pickle" }, "problem: OpenCode model opencode/big-pickle is paid and has no weekly count; use a -free model, openai/… (counted as gpt) or xai/… (counted as grok)"],
  ] as const) {
    const result = f.run(["--base", "HEAD~1"], overrides);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.ok(result.stderr.split("\n").includes(problem), result.stderr);
    assert.doesNotMatch(result.stdout, /^budget:/m);
    f.noEvidence(result.stdout);
  }
  assert.ok(!existsSync(f.ledger), "nothing counted");
  const gpt = { ASE_AGENT_CLI: "opencode", ASE_REVIEW_MODEL: "openai/gpt-6.1" };
  const refused = f.run(["--base", "HEAD~1"], { ...gpt, ASE_REVIEW_BUDGET_GPT: "0" });
  assert.equal(refused.status, 1, refused.stdout + refused.stderr);
  assert.match(refused.stderr, /^problem: gpt review budget used up: 0\/0 in \d{4}-W\d{2}; raise ASE_REVIEW_BUDGET_GPT to override$/m);
  f.noEvidence(refused.stdout);
  assert.equal(opencodeCalls(f).length, 0, "no CLI was called");
  assert.deepEqual(JSON.parse(readFileSync(f.ledger, "utf8")), {});
  // xai/… on OpenCode is a Grok review: refused at the Grok limit, before any call.
  const grokRefused = f.run(["--base", "HEAD~1"], { ASE_AGENT_CLI: "opencode", ASE_REVIEW_MODEL: "xai/grok-4.7", ASE_REVIEW_BUDGET_GROK: "0" });
  assert.equal(grokRefused.status, 1, grokRefused.stdout + grokRefused.stderr);
  assert.match(grokRefused.stderr, /^problem: grok review budget used up: 0\/0 in \d{4}-W\d{2}; raise ASE_REVIEW_BUDGET_GROK to override$/m);
  f.noEvidence(grokRefused.stdout);
  assert.equal(opencodeCalls(f).length, 0, "no CLI was called");
  // With room, openai/… on OpenCode runs and is counted as a GPT review.
  const counted = f.run(["--base", "HEAD~1"], { ...gpt, ASE_REVIEW_BUDGET_GPT: "1" });
  assert.equal(counted.status, 0, counted.stdout + counted.stderr);
  assert.match(counted.stdout, /^budget: gpt 1\/1 in \d{4}-W\d{2} \(kit-review 1 of its share of 1\)$/m);
  assert.deepEqual(f.counts(), { gpt: { "kit-review": 1 } });
  const call = opencodeCalls(f).at(-1)!;
  assert.equal(call.args[call.args.indexOf("-m") + 1], "openai/gpt-6.1");
});

test("kit review stops on a machine-ledger count that is not a whole number, before any call, and leaves the ledger as it is", (t) => {
  const f = fixture(t);
  writeFileSync(join(f.dir, "bin", "grok"), fake); chmodSync(join(f.dir, "bin", "grok"), 0o755);
  const week = isoWeek(new Date()), text = JSON.stringify({ [week]: { grok: { a: "3" } } });
  mkdirSync(dirname(f.ledger), { recursive: true });
  writeFileSync(f.ledger, text);
  const result = f.run(["--base", "HEAD~1"], { ASE_REVIEW_MODEL: "grok-4.7" });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  // Every week is checked, so the line names the bad week whatever week the run reads.
  assert.ok(result.stderr.split("\n").includes(`problem: review budget ledger ${f.ledger} ${week} grok a is not a count; fix or delete it`), result.stderr);
  f.noEvidence(result.stdout);
  assert.equal(f.calls().length, 0);
  assert.equal(readFileSync(f.ledger, "utf8"), text);
});

test("kit review keeps the budget counted once the CLI has started, even when it times out silently", (t) => {
  const f = fixture(t);
  const grok = join(f.dir, "bin", "grok");
  writeFileSync(grok, "#!/usr/bin/env node\nsetTimeout(() => {}, 30_000);\n");
  chmodSync(grok, 0o755);
  const result = f.run(["--base", "HEAD~1"], { ASE_REVIEW_MODEL: "grok-4.7", ASE_AGENT_TIMEOUT: "1s" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /exceeded timeout=1s/);
  assert.deepEqual(f.counts(), { grok: { "kit-review": 1 } });
});

test("kit review gives the budget back when the provider refuses on a usage limit", (t) => {
  const f = fixture(t);
  const first = f.run(["--base", "HEAD~1"], { ASE_REVIEW_MODEL: "gpt-6.1-sol", ASE_REVIEW_BUDGET_GPT: "4" });
  assert.equal(first.status, 0, first.stderr);
  const refused = f.run(["--base", "HEAD~1"], { ASE_REVIEW_MODEL: "gpt-6.1-sol", ASE_REVIEW_BUDGET_GPT: "4", FAKE_MODE: "usage-limit" });
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /^problem: gpt usage limit until Oct 25th, 2026 3:14 PM$/m);
  assert.deepEqual(f.counts(), { gpt: { "kit-review": 1 } });
});

test("kit review keeps the spent review when the first call works before the usage limit", (t) => {
  const f = fixture(t);
  const first = f.run(["--base", "HEAD~1"], { ASE_REVIEW_MODEL: "gpt-6.1-sol", ASE_REVIEW_BUDGET_GPT: "4" });
  assert.equal(first.status, 0, first.stderr);
  const late = f.run(["--base", "HEAD~1"], { ASE_REVIEW_MODEL: "gpt-6.1-sol", ASE_REVIEW_BUDGET_GPT: "4", FAKE_MODE: "late-usage-limit" });
  assert.equal(late.status, 1);
  assert.match(late.stderr, /^problem: gpt usage limit until Oct 25th, 2026 3:14 PM$/m);
  assert.deepEqual(f.counts(), { gpt: { "kit-review": 2 } });
});

test("kit review keeps the budget counted when the first call fails for another reason", (t) => {
  const f = fixture(t);
  const failed = f.run(["--base", "HEAD~1"], { ASE_REVIEW_MODEL: "gpt-6.1-sol", ASE_REVIEW_BUDGET_GPT: "4", FAKE_MODE: "retry-fail", FAKE_EXIT: "7" });
  assert.equal(failed.status, 1);
  assert.deepEqual(f.counts(), { gpt: { "kit-review": 1 } });
});

test("kit review keeps the spent review when only the completeness retry is refused", (t) => {
  const f = fixture(t);
  const first = f.run(["--base", "HEAD~1"], { ASE_REVIEW_MODEL: "gpt-6.1-sol", ASE_REVIEW_BUDGET_GPT: "4" });
  assert.equal(first.status, 0, first.stderr);
  assert.deepEqual(f.counts(), { gpt: { "kit-review": 1 } });
  const refused = f.run(["--base", "HEAD~1"], { ASE_REVIEW_MODEL: "gpt-6.1-sol", ASE_REVIEW_BUDGET_GPT: "4", FAKE_MODE: "retry-usage-limit" });
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /^problem: gpt usage limit until Oct 25th, 2026 3:14 PM$/m);
  assert.match(refused.stderr, /result lacks REVIEW_STATUS: complete/);
  assert.equal(f.calls().length, 3);
  assert.deepEqual(f.counts(), { gpt: { "kit-review": 2 } });
});

test("kit review gives the budget back when Grok prints its refusal on stdout", (t) => {
  const f = fixture(t);
  const grok = join(f.dir, "bin", "grok");
  writeFileSync(grok, fake); chmodSync(grok, 0o755);
  const first = f.run(["--base", "HEAD~1"], { ASE_REVIEW_MODEL: "grok-4.7", ASE_REVIEW_BUDGET_GROK: "4" });
  assert.equal(first.status, 0, first.stderr);
  assert.deepEqual(f.counts(), { grok: { "kit-review": 1 } });
  const refused = f.run(["--base", "HEAD~1"], { ASE_REVIEW_MODEL: "grok-4.7", ASE_REVIEW_BUDGET_GROK: "4", FAKE_MODE: "usage-limit" });
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /^problem: grok usage limit until 9:00 AM$/m);
  assert.deepEqual(f.counts(), { grok: { "kit-review": 1 } });
});

test("two projects share one Grok count for the computer", (t) => {
  const state = mkdtempSync(join(tmpdir(), "ase-kit-state-"));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const a = fixture(t, { project: "project-a", state }), b = fixture(t, { project: "project-b", state });
  for (const f of [a, b]) { writeFileSync(join(f.dir, "bin", "grok"), fake); chmodSync(join(f.dir, "bin", "grok"), 0o755); }
  const env = { ASE_REVIEW_MODEL: "grok-4.7", ASE_REVIEW_BUDGET_GROK: "2" };
  const first = a.run(["--base", "HEAD~1"], env);
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /^budget: grok 1\/2 in /m);
  const second = b.run(["--base", "HEAD~1"], env);
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, /^budget: grok 2\/2 in /m);
  const refused = a.run(["--base", "HEAD~1"], env);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /^problem: grok review budget used up: 2\/2 in \d{4}-W\d{2}; raise ASE_REVIEW_BUDGET_GROK to override$/m);
  assert.deepEqual(b.counts(), { grok: { "project-a": 1, "project-b": 1 } });
  // A usage-limit refusal in one project gives the slot back to the shared count.
  const limit = b.run(["--base", "HEAD~1"], { ...env, ASE_REVIEW_BUDGET_GROK: "3", FAKE_MODE: "usage-limit" });
  assert.equal(limit.status, 1);
  assert.match(limit.stderr, /^problem: grok usage limit until 9:00 AM$/m);
  assert.deepEqual(a.counts(), { grok: { "project-a": 1, "project-b": 1 } });
  for (const f of [a, b]) assert.ok(!existsSync(join(f.main, ".scratch/review-budget.json")), "no per-project ledger");
});

test("the first counted review moves the project's old count into the machine ledger once", (t) => {
  const f = fixture(t);
  writeFileSync(join(f.dir, "bin", "grok"), fake); chmodSync(join(f.dir, "bin", "grok"), 0o755);
  const week = isoWeek(), env = { ASE_REVIEW_MODEL: "grok-4.7", ASE_REVIEW_BUDGET_GROK: "8" };
  mkdirSync(join(f.main, ".scratch"), { recursive: true });
  writeFileSync(f.legacy, JSON.stringify({ [week]: { grok: 2, gpt: 1 } }));
  // Claude is never counted, so it leaves the old file alone.
  assert.equal(f.run(["--base", "HEAD~1"], { ASE_REVIEW_MODEL: "claude-opus-5-5" }).status, 0);
  assert.ok(existsSync(f.legacy));
  const first = f.run(["--base", "HEAD~1"], env);
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /^budget: grok 3\/8 in /m);
  assert.ok(!existsSync(f.legacy), "the old ledger is moved, not copied");
  const second = f.run(["--base", "HEAD~1"], env);
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, /^budget: grok 4\/8 in /m);
  assert.deepEqual(JSON.parse(readFileSync(f.ledger, "utf8")), { [week]: { grok: { "kit-review": 4 }, gpt: { "kit-review": 1 } } });
});

test("a refusal right after the old count moves in keeps the moved count", (t) => {
  const f = fixture(t);
  writeFileSync(join(f.dir, "bin", "grok"), fake); chmodSync(join(f.dir, "bin", "grok"), 0o755);
  mkdirSync(join(f.main, ".scratch"), { recursive: true });
  writeFileSync(f.legacy, JSON.stringify({ [isoWeek()]: { grok: 8 } }));
  const refused = f.run(["--base", "HEAD~1"], { ASE_REVIEW_MODEL: "grok-4.7", ASE_REVIEW_BUDGET_GROK: "8" });
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /^problem: grok review budget used up: 8\/8 in /m);
  assert.equal(f.calls().length, 0);
  assert.ok(!existsSync(f.legacy), "the old ledger is moved even when the review is refused");
  assert.deepEqual(f.counts(), { grok: { "kit-review": 8 } });
});

test("kit review keeps the spent review when Grok works on stderr before its stdout refusal", (t) => {
  const f = fixture(t);
  const grok = join(f.dir, "bin", "grok");
  writeFileSync(grok, fake); chmodSync(grok, 0o755);
  const first = f.run(["--base", "HEAD~1"], { ASE_REVIEW_MODEL: "grok-4.7", ASE_REVIEW_BUDGET_GROK: "4" });
  assert.equal(first.status, 0, first.stderr);
  const late = f.run(["--base", "HEAD~1"], { ASE_REVIEW_MODEL: "grok-4.7", ASE_REVIEW_BUDGET_GROK: "4", FAKE_MODE: "late-usage-limit" });
  assert.equal(late.status, 1);
  assert.match(late.stderr, /^problem: grok usage limit until 9:00 AM$/m);
  assert.deepEqual(f.counts(), { grok: { "kit-review": 2 } });
});

test("an empty Grok account after a turn skips the review with exit 3 and gives the count back", (t) => {
  const f = fixture(t);
  const grok = join(f.dir, "bin", "grok");
  writeFileSync(grok, fake); chmodSync(grok, 0o755);
  const first = f.run(["--base", "HEAD~1"], { ASE_REVIEW_MODEL: "grok-4.7", ASE_REVIEW_BUDGET_GROK: "4" });
  assert.equal(first.status, 0, first.stderr);
  assert.deepEqual(f.counts(), { grok: { "kit-review": 1 } });
  const empty = f.run(["--base", "HEAD~1"], { ASE_REVIEW_MODEL: "grok-4.7", ASE_REVIEW_BUDGET_GROK: "4", FAKE_MODE: "out-of-credit" }, true);
  assert.equal(empty.status, 3, empty.stdout + empty.stderr);
  assert.match(empty.stdout, /^budget: grok 2\/4 in /m);
  const problems = empty.stderr.trimEnd().split("\n").filter(line => line.startsWith("problem: "));
  assert.equal(problems.at(-1), "problem: grok out of credit: 402 Payment Required: Grok Build usage balance exhausted");
  assert.equal(empty.stdout.trim().split("\n").at(-1), "RESULT: skip review out of credit (grok-4.7)");
  const evidence = /^evidence: (.+)$/m.exec(empty.stdout)?.[1];
  assert.ok(evidence && existsSync(join(evidence, "run.log")), empty.stdout);
  assert.match(readFileSync(join(evidence, "run.log"), "utf8"), /402 Payment Required/);
  assert.deepEqual(f.counts(), { grok: { "kit-review": 1 } });
});

test("a Grok first call that prints only the 402 line gives the count back once", (t) => {
  const f = fixture(t);
  const grok = join(f.dir, "bin", "grok");
  writeFileSync(grok, fake); chmodSync(grok, 0o755);
  const first = f.run(["--base", "HEAD~1"], { ASE_REVIEW_MODEL: "grok-4.7", ASE_REVIEW_BUDGET_GROK: "4" });
  assert.equal(first.status, 0, first.stderr);
  const empty = f.run(["--base", "HEAD~1"], { ASE_REVIEW_MODEL: "grok-4.7", ASE_REVIEW_BUDGET_GROK: "4", FAKE_MODE: "out-of-credit-only" });
  assert.equal(empty.status, 3, empty.stdout + empty.stderr);
  assert.equal(empty.stdout.trim().split("\n").at(-1), "RESULT: skip review out of credit (grok-4.7)");
  assert.deepEqual(f.counts(), { grok: { "kit-review": 1 } });
});

test("an empty Grok account on the completeness retry still skips the review and gives the count back", (t) => {
  const f = fixture(t);
  const grok = join(f.dir, "bin", "grok");
  writeFileSync(grok, fake); chmodSync(grok, 0o755);
  const result = f.run(["--base", "HEAD~1"], { ASE_REVIEW_MODEL: "grok-4.7", ASE_REVIEW_BUDGET_GROK: "4", FAKE_MODE: "retry-out-of-credit" });
  assert.equal(result.status, 3, result.stdout + result.stderr);
  assert.equal(f.calls().length, 2);
  assert.ok(f.calls()[1].args.includes("--resume"));
  const problems = result.stderr.trimEnd().split("\n").filter(line => line.startsWith("problem: "));
  assert.equal(problems.at(-1), "problem: grok out of credit: 402 Payment Required: Grok Build usage balance exhausted");
  assert.equal(result.stdout.trim().split("\n").at(-1), "RESULT: skip review out of credit (grok-4.7)");
  assert.deepEqual(f.counts(), { grok: { "kit-review": 0 } });
});

test("a failed Grok run whose tool trace names 402 is a failed review, not out of credit", (t) => {
  const f = fixture(t);
  const grok = join(f.dir, "bin", "grok");
  writeFileSync(grok, fake); chmodSync(grok, 0o755);
  const first = f.run(["--base", "HEAD~1"], { ASE_REVIEW_MODEL: "grok-4.7", ASE_REVIEW_BUDGET_GROK: "4" });
  assert.equal(first.status, 0, first.stderr);
  const failed = f.run(["--base", "HEAD~1"], { ASE_REVIEW_MODEL: "grok-4.7", ASE_REVIEW_BUDGET_GROK: "4", FAKE_MODE: "trace-402" });
  assert.equal(failed.status, 1, failed.stdout + failed.stderr);
  assert.doesNotMatch(failed.stderr, /out of credit/);
  assert.match(failed.stdout.trim().split("\n").at(-1)!, /^RESULT: fail /);
  assert.deepEqual(f.counts(), { grok: { "kit-review": 2 } });
});

test("an out-of-credit run whose evidence cannot be saved fails with exit 1 and still gives the count back", (t) => {
  const f = fixture(t);
  const grok = join(f.dir, "bin", "grok");
  writeFileSync(grok, fake); chmodSync(grok, 0o755);
  const first = f.run(["--base", "HEAD~1"], { ASE_REVIEW_MODEL: "grok-4.7", ASE_REVIEW_BUDGET_GROK: "4" });
  assert.equal(first.status, 0, first.stderr);
  const result = f.run(["--base", "HEAD~1"], { ASE_REVIEW_MODEL: "grok-4.7", ASE_REVIEW_BUDGET_GROK: "4", FAKE_MODE: "out-of-credit", FAKE_LOCK_DIFF: "1" });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout.trim().split("\n").at(-1)!, /^RESULT: fail saving evidence failed: /);
  assert.doesNotMatch(result.stdout, /RESULT: skip/);
  // No review came back, so the slot is free whatever happened to the evidence.
  assert.deepEqual(f.counts(), { grok: { "kit-review": 1 } });
});

test("an out-of-credit run whose count cannot be given back says so on its skip line", (t) => {
  const f = fixture(t);
  const grok = join(f.dir, "bin", "grok");
  writeFileSync(grok, fake); chmodSync(grok, 0o755);
  const result = f.run(["--base", "HEAD~1"], { ASE_REVIEW_MODEL: "grok-4.7", FAKE_MODE: "out-of-credit",
    FAKE_LOCK_LEDGER: `${f.ledger}.lock`, ASE_REVIEW_BUDGET_LOCK_MS: "200" });
  assert.equal(result.status, 3, result.stdout + result.stderr);
  assert.match(result.stderr, /^problem: releasing review budget failed: review budget lock .* is held/m);
  assert.equal(result.stdout.trim().split("\n").at(-1), "RESULT: skip review out of credit (grok-4.7); count not given back");
  assert.deepEqual(f.counts(), { grok: { "kit-review": 1 } });
});

test("uppercase GROK-4.7 selects Grok, its budget and the build variant end to end", (t) => {
  const f = fixture(t);
  const grok = join(f.dir, "bin", "grok");
  writeFileSync(grok, fake); chmodSync(grok, 0o755);
  const result = f.run(["--base", "HEAD~1"], { ASE_REVIEW_MODEL: "GROK-4.7", FAKE_RESULT_MODEL: "grok-4.7-build", ASE_REVIEW_BUDGET_GROK: "2" });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^budget: grok 1\/2 in /m);
  assert.equal(f.calls()[0].cli, "grok");
  const args = f.calls()[0].args;
  assert.equal(args[args.indexOf("-m") + 1], "grok-4.7");
  assert.deepEqual(f.counts(), { grok: { "kit-review": 1 } });
});

test("kit review gives the slot back right after the old count moves in", (t) => {
  const f = fixture(t);
  // Only node joins the fake bin: a grok installed beside node must not be found.
  const nodeBin = join(f.dir, "node-bin");
  mkdirSync(nodeBin);
  symlinkSync(process.execPath, join(nodeBin, "node"));
  mkdirSync(join(f.main, ".scratch"), { recursive: true });
  writeFileSync(f.legacy, JSON.stringify({ [isoWeek()]: { grok: 3 } }));
  const result = f.run(["--base", "HEAD~1"], { ASE_REVIEW_MODEL: "grok-4.7", PATH: `${join(f.dir, "bin")}:${nodeBin}:/usr/bin:/bin` });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /^budget: grok 4\/8 in /m);
  assert.deepEqual(f.counts(), { grok: { "kit-review": 3 } });
  assert.ok(!existsSync(f.legacy));
});

test("kit review gives the budget back when the Grok CLI is missing", (t) => {
  const f = fixture(t);
  // Only node joins the fake bin: a grok installed beside node must not be found.
  const nodeBin = join(f.dir, "node-bin");
  mkdirSync(nodeBin);
  symlinkSync(process.execPath, join(nodeBin, "node"));
  const path = `${join(f.dir, "bin")}:${nodeBin}:/usr/bin:/bin`;
  const result = f.run(["--base", "HEAD~1"], { ASE_REVIEW_MODEL: "grok-4.7", PATH: path });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /^budget: grok 1\/8 in /m);
  assert.deepEqual(f.counts(), { grok: { "kit-review": 0 } });
  // No report at all: no result.md, so no findings record and no findings line.
  assert.doesNotMatch(result.stdout, /^findings /m);
  const evidence = / evidence (.+)$/m.exec(result.stdout)?.[1];
  assert.ok(evidence, result.stdout);
  if (evidence !== "none") {
    assert.equal(existsSync(join(evidence, "result.md")), false);
    assert.equal(existsSync(join(evidence, "findings.json")), false);
  }
});

// A fake opencode: `run` reads the brief on stdin and prints JSON events; `export` names the model of each answer so far.
// It is OpenCode 2 (2.2.5), which refuses --pure and --dir and exports with `session export`, unless FAKE_OPENCODE_VERSION=1.
const fakeOpencode = `#!/usr/bin/env node
import { appendFileSync, existsSync, fstatSync, readFileSync, writeSync } from "node:fs";
const args = process.argv.slice(2);
const answers = process.env.FAKE_CALLS + ".answers";
const v1 = process.env.FAKE_OPENCODE_VERSION === "1";
// The key lock (TOOLS-285): what each call could read, the help probe and the export included: a dummy key file and the token variable.
if (process.env.FAKE_LOCK_PROBE) {
  let key; try { key = readFileSync(process.env.FAKE_KEY, "utf8").trim(); } catch (error) { key = "refused " + error.code; }
  appendFileSync(process.env.FAKE_LOCK_PROBE, JSON.stringify({ call: args.includes("--help") ? "help" : args.includes("export") ? "export" : args[0], token: process.env.GH_TOKEN ?? "", key }) + "\\n");
}
if (args.includes("--help")) {
  if (process.env.FAKE_OPENCODE_VERSION === "broken") { console.error("Error: unknown command run"); process.exit(2); }
  console.log(v1 ? "opencode run [message..]\\n  --pure  run without external plugins\\n  --dir  directory to run in" : "USAGE\\n  opencode run [flags]\\nGLOBAL FLAGS\\n  --standalone  Run with a private server instead of the background service");
  process.exit(0);
}
const unknown = v1 ? [] : args.filter(arg => arg === "--pure" || arg === "--dir");
// Mimics what was seen on the real 2.2.5: a worktree plugin loads unless OPENCODE_DISABLE_PROJECT_CONFIG=1. The test
// using it shows the kit sets that switch, as call.noProject does; it is no proof about the real CLI.
if (!v1 && existsSync(".opencode/plugin") && process.env.OPENCODE_DISABLE_PROJECT_CONFIG !== "1") { console.error("plugin loaded from the worktree"); process.exit(1); }
if (unknown.length) { console.error("ERRORS\\n" + unknown.map(flag => "  Unrecognized flag: " + flag + " in command opencode " + args[0]).join("\\n")); process.exit(1); }
if (v1 ? args[0] === "export" : args[0] === "session" && args[1] === "export") {
  appendFileSync(process.env.FAKE_CALLS + ".exports", args.at(-1) + "\\n");
  appendFileSync(process.env.FAKE_CALLS + ".export-args", JSON.stringify(args) + "\\n");
  appendFileSync(process.env.FAKE_CALLS + ".export-xdg", (process.env.XDG_CONFIG_HOME ?? "none") + "\\n");
  appendFileSync(process.env.FAKE_CALLS + ".export-config", JSON.stringify([process.env.OPENCODE_CONFIG ?? null, process.env.OPENCODE_CONFIG_DIR ?? null]) + "\\n");
  if (process.env.FAKE_EXPORT === "fail") { console.error("Exporting session: " + args.at(-1) + "\\nError: session not found"); process.exit(1); }
  if (process.env.FAKE_EXPORT === "hang") await new Promise(done => setTimeout(done, 30_000));
  // Leaves a child holding stderr open, as a private server would, and records its pid; noisy-child says a lot on stderr first.
  if (process.env.FAKE_EXPORT === "noisy-child") process.stderr.write("\\u0001".repeat(300 * 1024));
  if (process.env.FAKE_EXPORT === "leave-child" || process.env.FAKE_EXPORT === "noisy-child") {
    const { spawn } = await import("node:child_process");
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30_000)"], { stdio: ["ignore", "ignore", "inherit"] });
    child.unref();
    appendFileSync(process.env.FAKE_CALLS + ".export-child", child.pid + "\\n");
  }
  const models = existsSync(answers) ? readFileSync(answers, "utf8").trim().split("\\n") : [];
  console.error("Exporting session: " + args.at(-1));
  const exported = JSON.stringify({ info: { id: args.at(-1) }, messages: models.flatMap(model => v1 ? [{ info: { role: "user" } },
    { info: { role: "assistant", providerID: model.split("/")[0], modelID: model.split("/").slice(1).join("/") } }]
    : [{ type: "user", text: "brief" }, { type: "assistant", model: { providerID: model.split("/")[0], id: model.split("/").slice(1).join("/"), variant: "default" } }]),
    ...(process.env.FAKE_EXPORT === "big" ? { padding: "x".repeat(400_000) } : {}) }) + "\\n";
  // Like the real CLI, which exits before a pipe drains: anything but a file gets only the first 192 KiB.
  writeSync(1, !fstatSync(1).isFile() ? exported.slice(0, 196_608) : exported);
  process.exit(0);
}
const input = readFileSync(0, "utf8");
const resumed = args.includes("--session");
appendFileSync(process.env.FAKE_CALLS, JSON.stringify({ cli: "opencode", args, input, cwd: process.cwd(), config: process.env.OPENCODE_CONFIG_CONTENT, xdg: process.env.XDG_CONFIG_HOME,
  noProject: process.env.OPENCODE_DISABLE_PROJECT_CONFIG, noClaude: process.env.OPENCODE_DISABLE_CLAUDE_CODE,
  configFile: process.env.OPENCODE_CONFIG, configDir: process.env.OPENCODE_CONFIG_DIR }) + "\\n");
const emit = (type, extra = {}) => console.log(JSON.stringify({ type, timestamp: Date.now(), sessionID: "ses_fake", ...extra }));
const mode = process.env.FAKE_OPENCODE_MODE || process.env.FAKE_MODE || "pass";
// A provider that is down: no event at all, as on 2026-10-27.
if (process.env.FAKE_OPENCODE_SILENT || (mode === "retry-silent" && resumed)) await new Promise(done => setTimeout(done, 30_000));
emit("step_start", { part: { type: "step-start", messageID: "m0" } });
// A private server the call leaves behind, holding the call's output open, as OpenCode 2's could: it records its pid.
if (process.env.FAKE_RUN_CHILD) {
  const { spawn } = await import("node:child_process");
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30_000)"], { stdio: ["ignore", "inherit", "inherit"] });
  child.unref();
  appendFileSync(process.env.FAKE_CALLS + ".run-child", child.pid + "\\n");
}
// A reviewer that crashes: the OS ends it with a signal.
if (mode === "crash" && (!process.env.FAKE_CRASH_CLI || process.env.FAKE_CRASH_CLI === "opencode")) process.kill(process.pid, "SIGKILL");
if (mode === "error-502" || mode === "error-502-exit1") {
  emit("error", { error: { name: "APIError", data: { message: "Bad gateway", statusCode: 502 } } });
  process.exit(mode === "error-502" ? 0 : 1);
}
// An empty account, said as an error event or as a bare 402 line on stderr.
if (mode === "out-of-credit" || mode === "out-of-credit-exit0") {
  emit("error", { error: { name: "APIError", data: { message: "balance exhausted", statusCode: 402 } } });
  process.exit(mode === "out-of-credit" ? 1 : 0);
}
if (mode === "stderr-402") { console.error("402"); process.exit(1); }
// A limit then an empty account; a gateway error that names 402; a passing error then the fatal one.
const fail = (...errors) => { for (const [message, statusCode] of errors) emit("error", { error: { name: "APIError", data: { message, statusCode } } }); process.exit(1); };
if (mode === "limit-then-402") fail(["Rate limit exceeded. Please try again later.", 429], ["balance exhausted", 402]);
if (mode === "error-502-names-402") fail(["Bad gateway (request 402)", 502]);
if (mode === "two-errors") fail(["Overloaded", 529], ["Bad gateway", 502]);
if (mode === "usage-limit" || mode === "usage-limit-exit0" || (mode === "retry-limit" && resumed)) {
  emit("error", { error: { name: "APIError", data: { message: "Rate limit exceeded. Please try again later.", statusCode: 429 } } });
  process.exit(mode === "usage-limit" ? 1 : 0);
}
// A limit said only as plain text on stderr, with no error event.
if (mode === "stderr-limit") { console.error("You've hit your usage limit for this model; try again at 5pm."); process.exit(1); }
// Stops after naming its session, as a crash would, or hangs there until the runner's limit kills it.
if (mode === "stopped") process.exit(1);
if (mode === "hang") await new Promise(done => setTimeout(done, 30_000));
appendFileSync(answers, args[args.indexOf("-m") + 1] + "\\n");
emit("text", { part: { type: "text", messageID: "m1", text: "Reading the diff first." } });
emit("tool_use", { part: { type: "tool", tool: "read", state: { status: "completed" } } });
const report = (mode === "retry-pass" || mode === "retry-fail" || mode === "retry-limit" || mode === "retry-silent") && !resumed || mode === "retry-fail" ? "incomplete reply" : process.env.FAKE_REPORT || ${JSON.stringify(complete)};
emit("text", { part: { type: "text", messageID: "m2", text: report } });
emit("step_finish", { part: { type: "step-finish", reason: "stop", cost: 0 } });
`;

// What the fake opencode records for each run call.
interface OpencodeCall { cli: string; args: string[]; input: string; cwd: string; config: string; xdg?: string; noProject: string; noClaude: string; configFile?: string; configDir?: string }

function opencodeCalls(f: ReturnType<typeof fixture>): OpencodeCall[] {
  const file = join(f.dir, "calls.jsonl");
  return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
}

function withOpencode(f: ReturnType<typeof fixture>) {
  writeFileSync(join(f.dir, "bin", "opencode"), fakeOpencode); chmodSync(join(f.dir, "bin", "opencode"), 0o755);
  // Grok too, to show an OpenCode review leaves its count alone.
  writeFileSync(join(f.dir, "bin", "grok"), fake); chmodSync(join(f.dir, "bin", "grok"), 0o755);
}

const opencodeModel = "opencode/deepseek-v4.1-flash-free";

test("an OpenCode review's help probe, its run and its export all start inside the key lock, without the token variables", { skip: insideKitPrLock }, (t) => {
  const f = fixture(t);
  withOpencode(f);
  const keys = join(f.dir, "keys"), probe = join(f.dir, "lock-probe.jsonl");
  mkdirSync(keys); writeFileSync(join(keys, "token"), "dummy-key-not-real\n");
  const report = "REVIEW_STATUS: complete\nSpec defects: none.\nStandards defects: none.\nValidation gaps: none.\nOptional nits: none.\n";
  const result = f.run(["--base", "HEAD~1"], { ASE_REVIEW_MODEL: opencodeModel, FAKE_REPORT: report, GH_TOKEN: "dummy-token-not-real", KIT_KEY_PATHS: keys,
    FAKE_KEY: join(keys, "token"), FAKE_LOCK_PROBE: probe });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const seen: { call: string; token: string; key: string }[] = readFileSync(probe, "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual([...new Set(seen.map(call => call.call))].sort(), ["export", "help", "run"]);
  for (const call of seen) assert.deepEqual({ token: call.token, key: call.key }, { token: "", key: "refused ENOENT" }, call.call);
});

test("kit review runs opencode/<model> read-only, saves findings with severities and leaves the Grok count alone", (t) => {
  const f = fixture(t);
  withOpencode(f);
  const grok = f.run(["--base", "HEAD~1"], { ASE_REVIEW_MODEL: "grok-4.7", ASE_REVIEW_BUDGET_GROK: "1" });
  assert.equal(grok.status, 0, grok.stderr);
  assert.deepEqual(f.counts(), { grok: { "kit-review": 1 } });
  const report = "REVIEW_STATUS: complete\nSpec defects:\n- file.txt:1 — P1 ticket: the ticket asks for counts.\nStandards defects:\n- file.txt:1 — P3 style: rename it.\nValidation gaps: none.\nOptional nits: none.\n";
  // The Grok budget is used up; OpenCode is not counted, so it still runs.
  const result = f.run(["--base", "HEAD~1"], { ASE_REVIEW_MODEL: opencodeModel, ASE_REVIEW_BUDGET_GROK: "1", FAKE_REPORT: report }, true);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, new RegExp(`^model: ${opencodeModel}$`, "m"));
  assert.doesNotMatch(result.stdout, /^budget:/m);
  assert.match(result.stdout, /^findings 2: ticket 1, style 1; P1 1, P3 1$/m);
  assert.deepEqual(f.counts(), { grok: { "kit-review": 1 } });
  const call = opencodeCalls(f).at(-1)!;
  assert.equal(call.cli, "opencode");
  assert.equal(call.cwd, f.root);
  // OpenCode 2 runs in the review's folder with a private server; it has no --pure or --dir.
  assert.deepEqual(call.args, ["run", "--standalone", "--agent", "ase-review", "--format", "json", "-m", opencodeModel]);
  assert.deepEqual(readFileSync(join(f.dir, "calls.jsonl.export-args"), "utf8").trim().split("\n").map(line => JSON.parse(line)),
    [["session", "export", "--standalone", "ses_fake"]]);
  // OpenCode 2's run and export get an empty config folder in the run's folder, so the machine's plugins stay out.
  assert.match(call.xdg!, /\/opencode-config$/);
  assert.ok(!call.xdg!.startsWith(f.home), call.xdg);
  assert.equal(readFileSync(join(f.dir, "calls.jsonl.export-xdg"), "utf8").trim(), call.xdg);
  assert.deepEqual(JSON.parse(call.config).agent["ase-review"].permission, { "*": "deny", read: "allow", grep: "allow", glob: "allow", list: "allow" });
  assert.equal(call.noProject, "1");
  assert.equal(call.noClaude, "1");
  assert.ok(call.input.includes("Review scope: git diff"));
  const evidence = f.evidence(result.stdout);
  assert.deepEqual(readdirSync(evidence).sort(), ["diff.patch", "findings.json", "refs.txt", "result.md", "run.log"]);
  // Only the last message is the report; earlier narration is dropped.
  assert.equal(readFileSync(join(evidence, "result.md"), "utf8").trimEnd(), report.trimEnd());
  const findings = JSON.parse(readFileSync(join(evidence, "findings.json"), "utf8"));
  assert.equal(findings.model, opencodeModel);
  // No effort reaches OpenCode, so none is recorded.
  assert.equal(findings.effort, null);
  assert.deepEqual(findings.findings.map((finding: { severity: string }) => finding.severity), ["P1", "P3"]);
});

test("an incomplete OpenCode answer is re-asked once in the same session", (t) => {
  for (const mode of ["retry-pass", "retry-fail"]) {
    const f = fixture(t);
    withOpencode(f);
    const result = f.run(["--base", "HEAD~1"], { ASE_REVIEW_MODEL: opencodeModel, FAKE_MODE: mode });
    assert.equal(result.status, mode === "retry-pass" ? 0 : 1, result.stderr);
    const calls = opencodeCalls(f);
    assert.equal(calls.length, 2);
    assert.ok(!calls[0].args.includes("--session"));
    assert.equal(calls[1].args[calls[1].args.indexOf("--session") + 1], "ses_fake");
    assert.equal(calls[1].args[calls[1].args.indexOf("--agent") + 1], "ase-review");
    // OpenCode 2 reopens the session with its own private server too, and the same empty config folder as the first call and the export.
    assert.ok(calls[1].args.includes("--standalone"));
    assert.match(calls[0].xdg!, /\/opencode-config$/);
    assert.equal(calls[1].xdg, calls[0].xdg);
    if (mode === "retry-pass") for (const xdg of readFileSync(join(f.dir, "calls.jsonl.export-xdg"), "utf8").trim().split("\n")) assert.equal(xdg, calls[0].xdg);
    assert.match(calls[1].input, /^Your reply must start with the line REVIEW_STATUS: complete/);
    const evidence = f.evidence(result.stdout);
    if (mode === "retry-pass") assert.equal(readFileSync(join(evidence, "result.md"), "utf8").trimEnd(), complete.trimEnd());
    else assert.match(result.stderr, /problem: result lacks REVIEW_STATUS: complete/);
  }
});

test("an OpenCode answer from another model fails the model check", (t) => {
  const f = fixture(t);
  withOpencode(f);
  writeFileSync(`${join(f.dir, "calls.jsonl")}.answers`, "opencode/other-free\n");
  const result = f.run(["--base", "HEAD~1"], { ASE_REVIEW_MODEL: opencodeModel });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /OpenCode session does not name requested model opencode\/deepseek-v4\.1-flash-free \(actual: opencode\/other-free, opencode\/deepseek-v4\.1-flash-free\)/);
});

test("on OpenCode 2 a plugin in the reviewed worktree stays out, and help naming neither flag stops the review in plain words", (t) => {
  const f = fixture(t);
  withOpencode(f);
  mkdirSync(join(f.root, ".opencode", "plugin"), { recursive: true });
  writeFileSync(join(f.root, ".opencode", "plugin", "x.js"), "export const X = async () => ({});\n");
  // A config file or folder named in the caller's environment reaches neither the run nor the export.
  const result = f.run(["--base", "HEAD~1"], { ASE_REVIEW_MODEL: opencodeModel, OPENCODE_CONFIG: join(f.dir, "elsewhere.json"), OPENCODE_CONFIG_DIR: join(f.dir, "elsewhere") }, true);
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stderr, /plugin loaded/);
  const run = opencodeCalls(f).at(-1)!;
  assert.equal(run.configFile, undefined);
  assert.equal(run.configDir, undefined);
  assert.deepEqual(JSON.parse(readFileSync(join(f.dir, "calls.jsonl.export-config"), "utf8").trim()), [null, null]);
  const broken = f.run(["--base", "HEAD~1"], { ASE_REVIEW_MODEL: opencodeModel, FAKE_OPENCODE_VERSION: "broken" });
  assert.notEqual(broken.status, 0);
  assert.match(broken.stderr, /could not tell how to run this OpenCode read-only: `opencode run --help` lists neither --standalone \(OpenCode 2\) nor --pure \(OpenCode 1\); it said: Error: unknown command run \/ \(opencode run --help failed \(exit 2\)\)$/m);
  assert.match(broken.stdout.trimEnd().split("\n").at(-1)!, /^RESULT: fail .*could not tell how to run this OpenCode read-only/);
  assert.equal(opencodeCalls(f).length, 1, "no run call after the failed probe");
});

test("with no OpenCode on the machine a review on OpenCode still fails as a missing CLI and gives its count back", (t) => {
  const f = fixture(t);
  // Only node joins the fake bin: an opencode installed beside node must not be found.
  const nodeBin = join(f.dir, "node-bin");
  mkdirSync(nodeBin);
  symlinkSync(process.execPath, join(nodeBin, "node"));
  const path = `${join(f.dir, "bin")}:${nodeBin}:/usr/bin:/bin`;
  // An opencode in /usr/bin or /bin would be found and run for real: on such a machine this test cannot show a missing CLI.
  if (spawnSync("sh", ["-c", "command -v opencode"], { env: { PATH: path } }).status === 0) {
    t.skip("an opencode is installed in /usr/bin or /bin");
    return;
  }
  const result = f.run(["--base", "HEAD~1"], { ASE_AGENT_CLI: "opencode", ASE_REVIEW_MODEL: "xai/grok-4.7", ASE_REVIEW_BUDGET_GROK: "1", PATH: path });
  assert.notEqual(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stderr, /spawn opencode ENOENT/);
  assert.doesNotMatch(result.stderr, /could not tell how to run this OpenCode/);
  assert.deepEqual(f.counts(), { grok: { "kit-review": 0 } }, "the count reserved for the call is given back");
});

test("kit review still runs an older OpenCode, whose run --help lists --pure and --dir, with the arguments it took before", (t) => {
  const f = fixture(t);
  withOpencode(f);
  // The caller's own config folder and file reach OpenCode 1, run and export alike, as before.
  const config = { XDG_CONFIG_HOME: join(f.dir, "xdg-config"), OPENCODE_CONFIG: join(f.dir, "opencode.json") };
  const result = f.run(["--base", "HEAD~1"], { ASE_REVIEW_MODEL: opencodeModel, FAKE_OPENCODE_VERSION: "1", ...config }, true);
  assert.equal(result.status, 0, result.stderr);
  const call = opencodeCalls(f).at(-1)!;
  assert.equal(call.cwd, f.root);
  assert.equal(call.xdg, config.XDG_CONFIG_HOME, "OpenCode 1 keeps the caller's config; --pure drops its plugins");
  assert.equal(call.configFile, config.OPENCODE_CONFIG);
  assert.equal(readFileSync(join(f.dir, "calls.jsonl.export-xdg"), "utf8").trim(), config.XDG_CONFIG_HOME);
  assert.deepEqual(JSON.parse(readFileSync(join(f.dir, "calls.jsonl.export-config"), "utf8").trim()), [config.OPENCODE_CONFIG, null]);
  assert.deepEqual(call.args, ["run", "--pure", "--agent", "ase-review", "--format", "json", "-m", opencodeModel, "--dir", f.root]);
  assert.deepEqual(readFileSync(join(f.dir, "calls.jsonl.export-args"), "utf8").trim().split("\n").map(line => JSON.parse(line)),
    [["export", "--pure", "ses_fake"]]);
  assert.deepEqual(JSON.parse(call.config).agent["ase-review"].permission, { "*": "deny", read: "allow", grep: "allow", glob: "allow", list: "allow" });
});

test("an OpenCode rate-limit refusal prints the opencode usage-limit problem and counts nothing, whatever its exit", (t) => {
  for (const mode of ["usage-limit", "usage-limit-exit0"]) {
    const f = fixture(t);
    withOpencode(f);
    const result = f.run(["--base", "HEAD~1"], { ASE_REVIEW_MODEL: opencodeModel, FAKE_MODE: mode });
    assert.equal(result.status, 1);
    assert.equal(result.stderr.trimEnd().split("\n").at(-1), "problem: opencode usage limit: Rate limit exceeded. Please try again later.");
    assert.match(result.stdout.trim().split("\n").at(-1)!, /^RESULT: fail opencode usage limit: Rate limit exceeded\. Please try again later\. evidence /);
    // The failed run is never exported or retried.
    assert.equal(opencodeCalls(f).length, 1);
    assert.equal(existsSync(f.ledger), false);
  }
});

test("a counted OpenCode review gives its count back when the first call is refused outright or no session opens, and keeps it after work", (t) => {
  const gpt = { ASE_AGENT_CLI: "opencode", ASE_REVIEW_MODEL: "openai/gpt-6.1", ASE_REVIEW_BUDGET_GPT: "1" };
  for (const [overrides, problem] of [
    [{ FAKE_MODE: "usage-limit" }, "problem: opencode usage limit: Rate limit exceeded. Please try again later."],
    [{ FAKE_MODE: "usage-limit-exit0" }, "problem: opencode usage limit: Rate limit exceeded. Please try again later."],
    [{ FAKE_OPENCODE_SILENT: "1", ASE_OPENCODE_START_TIMEOUT_MS: "500" }, "problem: opencode unavailable: no session within 0.5s"],
  ] as const) {
    const f = fixture(t);
    withOpencode(f);
    const result = f.run(["--base", "HEAD~1"], { ...gpt, ...overrides });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout, /^budget: gpt 1\/1 in /m);
    assert.ok(result.stderr.split("\n").includes(problem), result.stderr);
    assert.deepEqual(f.counts(), { gpt: { "kit-review": 0 } });
    assert.equal(opencodeCalls(f).length, 1);
  }
  // A first call that worked before the retry's limit spent the review.
  const f = fixture(t);
  withOpencode(f);
  const spent = f.run(["--base", "HEAD~1"], { ...gpt, FAKE_MODE: "retry-limit" });
  assert.equal(spent.status, 1, spent.stdout + spent.stderr);
  assert.match(spent.stderr, /^problem: opencode usage limit: /m);
  assert.deepEqual(f.counts(), { gpt: { "kit-review": 1 } });
});

test("a counted OpenCode review that answered on its first call keeps its count when the retry opens no session", (t) => {
  for (const model of ["openai/gpt-6.1", "xai/grok-4.7"]) {
    const family = model.startsWith("openai/") ? "gpt" : "grok";
    const f = fixture(t);
    withOpencode(f);
    const result = f.run(["--base", "HEAD~1"], { ASE_AGENT_CLI: "opencode", ASE_REVIEW_MODEL: model, ASE_REVIEW_BUDGET_GPT: "1", ASE_REVIEW_BUDGET_GROK: "1",
      FAKE_MODE: "retry-silent", ASE_OPENCODE_START_TIMEOUT_MS: "500" });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.ok(result.stderr.split("\n").includes("problem: opencode unavailable: no session within 0.5s"), result.stderr);
    // It still fails with the outage as its reason.
    assert.match(result.stdout.trim().split("\n").at(-1)!, /^RESULT: fail opencode unavailable: no session within 0\.5s /);
    assert.equal(opencodeCalls(f).length, 2);
    assert.deepEqual(f.counts(), { [family]: { "kit-review": 1 } });
  }
  // Each review starts with a clean record: a second such run is counted too.
  const twice = fixture(t);
  withOpencode(twice);
  for (let run = 0; run < 2; run++) {
    const result = twice.run(["--base", "HEAD~1"], { ASE_AGENT_CLI: "opencode", ASE_REVIEW_MODEL: "openai/gpt-6.1", ASE_REVIEW_BUDGET_GPT: "4",
      FAKE_MODE: "retry-silent", ASE_OPENCODE_START_TIMEOUT_MS: "500" });
    assert.equal(result.status, 1, result.stdout + result.stderr);
  }
  assert.deepEqual(twice.counts(), { gpt: { "kit-review": 2 } });
  // The free model stays uncounted either way.
  const f = fixture(t);
  withOpencode(f);
  const free = f.run(["--base", "HEAD~1"], { ASE_REVIEW_MODEL: opencodeModel, FAKE_MODE: "retry-silent", ASE_OPENCODE_START_TIMEOUT_MS: "500" });
  assert.equal(free.status, 1, free.stdout + free.stderr);
  assert.doesNotMatch(free.stdout, /^budget:/m);
  assert.equal(existsSync(f.ledger), false);
});

test("an OpenCode limit said only on stderr, with no error event, prints the opencode usage-limit problem", (t) => {
  const f = fixture(t);
  withOpencode(f);
  const result = f.run(["--base", "HEAD~1"], { ASE_REVIEW_MODEL: opencodeModel, FAKE_MODE: "stderr-limit" });
  assert.equal(result.status, 1);
  assert.equal(result.stderr.trimEnd().split("\n").at(-1), "problem: opencode usage limit until 5pm");
  assert.equal(existsSync(join(f.dir, "calls.jsonl.exports")), false);
  assert.equal(opencodeCalls(f).length, 1);
  assert.equal(existsSync(f.ledger), false);
});

test("an OpenCode error that is not a limit fails once, unexported and unretried", (t) => {
  const f = fixture(t);
  withOpencode(f);
  const result = f.run(["--base", "HEAD~1"], { ASE_REVIEW_MODEL: opencodeModel, FAKE_MODE: "error-502" });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /^problem: OpenCode reported an error: Bad gateway; see .*run\.log$/m);
  assert.doesNotMatch(result.stderr, /opencode usage limit/);
  assert.equal(existsSync(join(f.dir, "calls.jsonl.exports")), false);
  assert.equal(opencodeCalls(f).length, 1);
});

test("an OpenCode error that is not a limit, with a non-zero exit, is the last problem line", (t) => {
  for (const [mode, message] of [["error-502-exit1", "Bad gateway"], ["two-errors", "Bad gateway"], ["error-502-names-402", "Bad gateway (request 402)"]]) {
    const f = fixture(t);
    withOpencode(f);
    const result = f.run(["--base", "HEAD~1"], { ASE_REVIEW_MODEL: opencodeModel, FAKE_MODE: mode });
    assert.equal(result.status, 1, result.stderr);
    const problems = result.stderr.trimEnd().split("\n").filter(line => line.startsWith("problem: "));
    assert.equal(problems.at(-1), `problem: OpenCode reported an error: ${message}`);
    assert.doesNotMatch(result.stderr, /opencode failed|out of credit/);
    assert.ok(result.stdout.trim().split("\n").at(-1)!.startsWith(`RESULT: fail OpenCode reported an error: ${message} evidence `), result.stdout);
  }
});

test("an empty OpenCode account, as an error event or a bare 402 line, skips the review with exit 3, even after a usage limit", (t) => {
  for (const [mode, problem] of [["out-of-credit", "problem: opencode out of credit: balance exhausted"], ["out-of-credit-exit0", "problem: opencode out of credit: balance exhausted"],
    ["stderr-402", "problem: opencode out of credit: 402"], ["limit-then-402", "problem: opencode out of credit: balance exhausted"]]) {
    const f = fixture(t);
    withOpencode(f);
    const result = f.run(["--base", "HEAD~1"], { ASE_REVIEW_MODEL: opencodeModel, FAKE_MODE: mode }, true);
    assert.equal(result.status, 3, result.stdout + result.stderr);
    const problems = result.stderr.trimEnd().split("\n").filter(line => line.startsWith("problem: "));
    assert.equal(problems.at(-1), problem);
    assert.equal(result.stdout.trim().split("\n").at(-1), `RESULT: skip review out of credit (${opencodeModel})`);
    assert.equal(existsSync(join(f.dir, "calls.jsonl.exports")), false);
    assert.equal(existsSync(f.ledger), false);
  }
});

test("a bad ASE_OPENCODE_EXPORT_TIMEOUT_MS fails kit review before opencode runs", (t) => {
  const f = fixture(t);
  withOpencode(f);
  const result = f.run(["--base", "HEAD~1"], { ASE_REVIEW_MODEL: opencodeModel, ASE_OPENCODE_EXPORT_TIMEOUT_MS: "abc" }, true);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /^problem: ASE_OPENCODE_EXPORT_TIMEOUT_MS must be a positive integer$/m);
  assert.match(result.stdout.trim().split("\n").at(-1)!, /^RESULT: fail ASE_OPENCODE_EXPORT_TIMEOUT_MS must be a positive integer evidence /);
  assert.equal(opencodeCalls(f).length, 0);
});

test("a complete review that quotes 402 Payment Required from its diff stays a passing review", (t) => {
  const quote = "402 Payment Required: Grok Build usage balance exhausted";
  for (const model of ["grok-4.7", opencodeModel]) {
    const f = fixture(t);
    withOpencode(f);
    writeFileSync(join(f.root, "file.txt"), `${quote}\n`);
    f.git("commit", "-am", "quote the error");
    const report = `REVIEW_STATUS: complete\nDefects: none; file.txt quotes "${quote}".\n`;
    const result = f.run(["--base", "HEAD~1"], { ASE_REVIEW_MODEL: model, FAKE_REPORT: report });
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stderr, /out of credit/);
    assert.match(readFileSync(join(f.evidence(result.stdout), "result.md"), "utf8"), /402 Payment Required/);
  }
});

test("a usage limit on the completeness retry is the last problem line", (t) => {
  const f = fixture(t);
  withOpencode(f);
  const result = f.run(["--base", "HEAD~1"], { ASE_REVIEW_MODEL: opencodeModel, FAKE_MODE: "retry-limit" });
  assert.equal(result.status, 1, result.stderr);
  const calls = opencodeCalls(f);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].args[calls[1].args.indexOf("--session") + 1], "ses_fake");
  const problems = result.stderr.trimEnd().split("\n").filter(line => line.startsWith("problem: "));
  assert.equal(problems.at(-1), "problem: opencode usage limit: Rate limit exceeded. Please try again later.");
  assert.ok(problems.includes("problem: result lacks REVIEW_STATUS: complete"), result.stderr);
});

test("a failed or hung OpenCode export fails the review with a named problem", (t) => {
  for (const [mode, problem] of [["fail", /^problem: OpenCode export for ses_fake failed: exit 1: Error: session not found; see .*run\.log$/m],
    ["hang", /^problem: OpenCode export for ses_fake failed: timed out after 0\.5s; see .*run\.log$/m]] as const) {
    const f = fixture(t);
    withOpencode(f);
    const started = Date.now();
    const result = f.run(["--base", "HEAD~1"], { ASE_REVIEW_MODEL: opencodeModel, FAKE_EXPORT: mode, ASE_OPENCODE_EXPORT_TIMEOUT_MS: "500" });
    assert.equal(result.status, 1, result.stderr);
    assert.ok(Date.now() - started < 10_000, "the export limit stops a hung export");
    assert.match(result.stderr, problem);
  }
});

test("an OpenCode export that leaves a child holding its output ends on time, and the child is stopped", (t) => {
  const f = fixture(t);
  withOpencode(f);
  const started = Date.now();
  // Quiet, and then with stderr far past what the helper keeps, in control characters, which grow sixfold in JSON.
  for (const mode of ["leave-child", "noisy-child"]) {
    rmSync(join(f.dir, "calls.jsonl.export-child"), { force: true });
    const result = f.run(["--base", "HEAD~1"], { ASE_REVIEW_MODEL: opencodeModel, FAKE_EXPORT: mode });
    assert.equal(result.status, 0, `${mode}: ${result.stderr}`);
    assert.ok(Date.now() - started < 20_000, `the review took ${Date.now() - started} ms`);
    const pid = Number(readFileSync(join(f.dir, "calls.jsonl.export-child"), "utf8").trim());
    const gone = () => { try { process.kill(pid, 0); return false; } catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; } };
    for (let i = 0; i < 50 && !gone(); i++) spawnSync("sleep", ["0.05"]);
    assert.ok(gone(), `${mode}: the export's child ${pid} is still running`);
  }
});

test("a review call stops what its CLI left running when the CLI exits, so no review waits for the time limit", (t) => {
  const f = fixture(t);
  withOpencode(f);
  const started = Date.now();
  // The child holds the call's output open for 30 s; the fixture's own limit is 10 s, so a review that waited for it would fail.
  const result = f.run(["--base", "HEAD~1"], { ASE_REVIEW_MODEL: opencodeModel, FAKE_RUN_CHILD: "1" });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.ok(Date.now() - started < 9_000, `the review took ${Date.now() - started} ms`);
  const pid = Number(readFileSync(join(f.dir, "calls.jsonl.run-child"), "utf8").trim());
  const gone = () => { try { process.kill(pid, 0); return false; } catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; } };
  for (let i = 0; i < 50 && !gone(); i++) spawnSync("sleep", ["0.05"]);
  assert.ok(gone(), `the call's child ${pid} is still running`);
});

test("a large OpenCode export is read whole, not cut where a pipe would stop", (t) => {
  const f = fixture(t);
  withOpencode(f);
  const result = f.run(["--base", "HEAD~1"], { ASE_REVIEW_MODEL: opencodeModel, FAKE_EXPORT: "big" });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^RESULT: ok /m);
});

test("a failed or timed-out OpenCode call is not exported and reports only its own cause", (t) => {
  for (const mode of ["stopped", "hang"]) {
    const f = fixture(t);
    withOpencode(f);
    const started = Date.now();
    const result = f.run(["--base", "HEAD~1"], { ASE_REVIEW_MODEL: opencodeModel, FAKE_MODE: mode, ASE_AGENT_TIMEOUT: "1s" });
    assert.equal(result.status, 1, result.stderr);
    assert.ok(Date.now() - started < 10_000, "no export wait after the call failed");
    assert.equal(existsSync(join(f.dir, "calls.jsonl.exports")), false, "no export call");
    assert.doesNotMatch(result.stderr, /does not name requested model/);
    assert.match(result.stderr.trimEnd().split("\n").at(-1)!, mode === "hang" ? /^problem: agent exceeded timeout=1s; process group killed; see / : /^problem: opencode failed \(1\); see /);
  }
});

test("agent.sh --resume continues the OpenCode session recorded from its first event", (t) => {
  const f = fixture(t);
  withOpencode(f);
  const stopped = f.runAgent(["--base", "HEAD~1"], { ASE_REVIEW_MODEL: opencodeModel, FAKE_MODE: "stopped" });
  assert.equal(stopped.status, 1, stopped.stderr);
  assert.match(stopped.stderr, /^problem: opencode failed \(1\); see /m);
  const status = JSON.parse(readFileSync(join(f.out, "status.json"), "utf8"));
  assert.equal(status.cli, "opencode");
  assert.equal(status.session, "ses_fake");
  const resumed = f.invoke(agent, ["--resume", f.out], {}, true);
  assert.equal(resumed.status, 0, resumed.stderr);
  const call = opencodeCalls(f).at(-1)!;
  assert.equal(call.args[call.args.indexOf("--session") + 1], "ses_fake");
  assert.equal(call.args[call.args.indexOf("--agent") + 1], "ase-review");
  // On OpenCode 2 the resumed run asks the help again and keeps the first call's arguments and config folder.
  assert.deepEqual(call.args, ["run", "--standalone", "--agent", "ase-review", "--format", "json", "-m", opencodeModel, "--session", "ses_fake"]);
  assert.equal(call.xdg, opencodeCalls(f)[0].xdg);
  assert.equal(call.xdg, join(f.out, "opencode-config"));
  assert.deepEqual(readFileSync(join(f.dir, "calls.jsonl.export-args"), "utf8").trim().split("\n").map(line => JSON.parse(line)),
    [["session", "export", "--standalone", "ses_fake"]]);
  assert.equal(readFileSync(join(f.dir, "calls.jsonl.export-xdg"), "utf8").trim(), call.xdg);
  assert.match(readFileSync(join(f.out, "out.md"), "utf8"), /^REVIEW_STATUS: complete/);
});

// A second-look table with a different model per kind, so each pick shows which row it came from. A { model, fallback }
// row is written as the two-model order; `extra` adds top-level keys (the effort per model).
type LookRow = { model: string; fallback: string } | { order: unknown };
function lookTable(f: ReturnType<typeof fixture>, kinds: Record<string, LookRow> = {
  code: { model: "grok-4.7", fallback: opencodeModel }, ux: { model: "grok-4.6", fallback: opencodeModel },
  dx: { model: "grok-4.5", fallback: opencodeModel }, agent: { model: opencodeModel, fallback: "grok-4.7" },
}, extra: Record<string, unknown> = {}) {
  const path = join(f.dir, "second-look.json");
  const order = (row: LookRow) => "order" in row ? row.order : [row.model, row.fallback];
  writeFileSync(path, JSON.stringify({ ...extra, kinds: Object.fromEntries(Object.entries(kinds).map(([kind, row]) => [kind, { order: order(row), checked: "2026-10-27" }])) }));
  // UX and DX come from the settings' paths.
  writeFileSync(join(f.root, "scripts/agents/kit.json"), JSON.stringify({ project: "kit-review", branches: { land: "dev" }, standards: "CODING_STANDARDS.md",
    paths: { docs: ["^docs/"], visible: ["^src/ui/"] } }));
  return path;
}

function commitFiles(f: ReturnType<typeof fixture>, files: string[]) {
  for (const file of files) { mkdirSync(join(f.root, file, ".."), { recursive: true }); writeFileSync(join(f.root, file), `${file}\n`); }
  f.git("add", "--", ...files); f.git("commit", "-m", files.join(" "));
}

test("kit review --second-look picks each kind's table model, and a mixed change picks agent, then UX, then DX, else code", (t) => {
  for (const [files, kind, path, model] of [
    [["src/x.ts"], "code", "src/x.ts", "grok-4.7"],
    [["src/ui/panel.ts"], "ux", "src/ui/panel.ts", "grok-4.6"],
    [["docs/guide.md"], "dx", "docs/guide.md", "grok-4.5"],
    [["scripts/agents/x.mjs"], "agent", "scripts/agents/x.mjs", opencodeModel],
    [["docs/guide.md", "src/ui/panel.ts", "src/x.ts", "AGENTS.md"], "agent", "AGENTS.md", opencodeModel],
    [["docs/guide.md", "src/ui/panel.ts", "src/x.ts"], "ux", "src/ui/panel.ts", "grok-4.6"],
    [["docs/guide.md", "src/x.ts"], "dx", "docs/guide.md", "grok-4.5"],
  ] as const) {
    const f = fixture(t); withOpencode(f);
    const table = lookTable(f);
    commitFiles(f, [...files]);
    const result = f.run(["--commit", "HEAD", "--second-look"], { ASE_SECOND_LOOK: table }, true);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, new RegExp(`^second look: ${kind} \\(${path.replaceAll(".", "\\.")}\\) ${model.replaceAll(".", "\\.")}$`, "m"), files.join(" "));
    assert.match(result.stdout, new RegExp(`^model: ${model.replaceAll(".", "\\.")}$`, "m"));
    const call = f.calls().at(-1)!;
    assert.equal(call.cli, model.startsWith("opencode/") ? "opencode" : "grok");
    assert.equal(call.args[call.args.indexOf("-m") + 1], model);
    // A second look with no effort in the table runs Grok at medium, not the main review's high (ASE_REVIEW_EFFORT is for the main review).
    if (call.cli === "grok") assert.equal(call.args[call.args.indexOf("--reasoning-effort") + 1], "medium");
    if (call.cli === "grok" && kind === "code") {
      // ASE_REVIEW_EFFORT is the main review's: a second look keeps its own effort.
      const again = f.run(["--commit", "HEAD", "--second-look"], { ASE_SECOND_LOOK: table, ASE_REVIEW_EFFORT: "xhigh" }, true);
      assert.equal(again.status, 0, again.stdout + again.stderr);
      const look = f.calls().at(-1)!;
      assert.equal(look.args[look.args.indexOf("--reasoning-effort") + 1], "medium");
    }
    assert.deepEqual(JSON.parse(readFileSync(join(f.evidence(result.stdout), "second-look.json"), "utf8")), { kind, model, ok: true, branch: "feature/review" });
  }
});

test("a Grok count at its limit hands the second look to OpenCode; when OpenCode cannot run either, it is skipped with exit 3", (t) => {
  const f = fixture(t); withOpencode(f);
  const table = lookTable(f), budget = { ASE_REVIEW_BUDGET_GROK: "1", ASE_SECOND_LOOK: table };
  assert.equal(f.run(["--base", "HEAD~1"], { ...budget, ASE_REVIEW_MODEL: "grok-4.7" }).status, 0);
  const handed = f.run(["--base", "HEAD~1", "--second-look"], budget);
  assert.equal(handed.status, 0, handed.stdout + handed.stderr);
  assert.match(handed.stdout, /^second look: code \(file\.txt\) grok-4\.7$/m);
  assert.match(handed.stdout, /^second look: opencode\/deepseek-v4\.1-flash-free takes it \(grok-4\.7 grok review budget used up: 1\/1 in \S+; raise ASE_REVIEW_BUDGET_GROK to override\)$/m);
  assert.deepEqual(JSON.parse(readFileSync(join(f.evidence(handed.stdout), "second-look.json"), "utf8")), { kind: "code", model: opencodeModel, ok: true, branch: "feature/review" });
  assert.deepEqual(f.counts(), { grok: { "kit-review": 1 } });
  const skipped = f.run(["--base", "HEAD~1", "--second-look"], { ...budget, FAKE_MODE: "out-of-credit" });
  assert.equal(skipped.status, 3, skipped.stdout + skipped.stderr);
  const reason = "grok-4.7 grok review budget used up: 1/1 in \\S+; raise ASE_REVIEW_BUDGET_GROK to override; opencode/deepseek-v4\\.1-flash-free out of credit";
  assert.match(skipped.stdout, new RegExp(`^second look: skipped \\(${reason}\\)$`, "m"));
  const lines = skipped.stdout.trim().split("\n");
  assert.equal(lines.filter(line => line.startsWith("RESULT: ")).length, 1);
  assert.match(lines.at(-1)!, new RegExp(`^RESULT: skip second look \\(${reason}\\)$`));
  // The failed OpenCode run's evidence is marked, so no lookup takes it for Claude's review or a second look that ran.
  const evidence = /^evidence: (.+)$/m.exec(skipped.stdout)?.[1];
  assert.ok(evidence, skipped.stdout);
  assert.deepEqual(JSON.parse(readFileSync(join(evidence, "second-look.json"), "utf8")), { kind: "code", model: opencodeModel, ok: false, branch: "feature/review" });
});

test("ASE_AGENT_CLI and ASE_REVIEW_MODEL cannot redirect the second look, and a broken order is refused", (t) => {
  const f = fixture(t); withOpencode(f);
  const table = lookTable(f);
  const result = f.run(["--base", "HEAD~1", "--second-look"], { ASE_SECOND_LOOK: table, ASE_AGENT_CLI: "codex", ASE_REVIEW_MODEL: "gpt-6.1-sol" });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(f.calls().map(call => call.cli), ["grok"]);
  // The agent kind's row is OpenCode: it runs OpenCode, never Codex.
  commitFiles(f, ["scripts/agents/x.mjs"]);
  const agent = f.run(["--commit", "HEAD", "--second-look"], { ASE_SECOND_LOOK: table, ASE_AGENT_CLI: "codex", ASE_REVIEW_MODEL: "gpt-6.1-sol" });
  assert.equal(agent.status, 0, agent.stdout + agent.stderr);
  assert.match(agent.stdout, /^second look: agent \(scripts\/agents\/x\.mjs\) opencode\/deepseek-v4\.1-flash-free$/m);
  assert.deepEqual(f.calls().map(call => call.cli), ["grok", "opencode"]);
  for (const [order, problem] of [
    [["grok-4.7", "grok-4.6"], "each family (gpt, grok, opencode) may appear once in the order"],
    [["opencode/x", "claude-opus-5-5"], "the order lists 1 to 3 models, each gpt-<model>, grok-<model> or opencode/<model>"],
    [[], "the order lists 1 to 3 models, each gpt-<model>, grok-<model> or opencode/<model>"],
    ["grok-4.7", "the order lists 1 to 3 models, each gpt-<model>, grok-<model> or opencode/<model>"],
  ] as const) {
    const row = { order };
    const bad = lookTable(f, { code: row, ux: row, dx: row, agent: row });
    const refused = f.run(["--base", "HEAD~1", "--second-look"], { ASE_SECOND_LOOK: bad });
    assert.equal(refused.status, 1, refused.stdout + refused.stderr);
    assert.equal(refused.stdout.trim().split("\n").at(-1), `RESULT: fail second-look table ${bad} agent: ${problem} evidence none`);
  }
  // An effort is one word per model.
  const effort = lookTable(f, undefined, { effort: { "gpt-6.1-sol": "very high" } });
  const badEffort = f.run(["--base", "HEAD~1", "--second-look"], { ASE_SECOND_LOOK: effort });
  assert.equal(badEffort.status, 1, badEffort.stdout + badEffort.stderr);
  assert.equal(badEffort.stdout.trim().split("\n").at(-1), `RESULT: fail second-look table ${effort}: the effort for gpt-6.1-sol must be one word such as high evidence none`);
  // A paid OpenCode row is a broken table, named before any review runs, not a failed review with no handover.
  const paid = lookTable(f, { code: { model: "grok-4.7", fallback: opencodeModel }, ux: { model: "grok-4.7", fallback: opencodeModel },
    dx: { model: "grok-4.7", fallback: opencodeModel }, agent: { model: "grok-4.7", fallback: "opencode/big-pickle" } });
  const refused = f.run(["--base", "HEAD~1", "--second-look"], { ASE_SECOND_LOOK: paid });
  assert.equal(refused.status, 1, refused.stdout + refused.stderr);
  assert.equal(refused.stdout.trim().split("\n").at(-1),
    `RESULT: fail second-look table ${paid} agent: opencode/big-pickle is a paid OpenCode model; a second look on OpenCode must be a -free model evidence none`);
  assert.doesNotMatch(refused.stdout, /^second look: agent/m);
  // So is one in a kind this change does not pick.
  const unpicked = lookTable(f, { code: { model: "grok-4.7", fallback: opencodeModel }, ux: { model: "grok-4.7", fallback: "opencode/big-pickle" },
    dx: { model: "grok-4.7", fallback: opencodeModel }, agent: { model: "grok-4.7", fallback: opencodeModel } });
  const other = f.run(["--base", "HEAD~1", "--second-look"], { ASE_SECOND_LOOK: unpicked });
  assert.equal(other.status, 1, other.stdout + other.stderr);
  assert.equal(other.stdout.trim().split("\n").at(-1),
    `RESULT: fail second-look table ${unpicked} ux: opencode/big-pickle is a paid OpenCode model; a second look on OpenCode must be a -free model evidence none`);
  assert.deepEqual(f.calls().map(call => call.cli), ["grok", "opencode"]);
});

test("the feature list a visible change updates leaves the kind to the change; alone it is agent setup", async () => {
  // @ts-expect-error The agent helpers are plain JavaScript without declarations.
  const { reviewKind } = await import("../pr-tier.mjs");
  const settings = { featureList: "docs/agents/features.md", paths: { visible: ["^src/ui/"] } };
  const change = (...paths: string[]) => paths.map(path => ({ status: "M", path }));
  assert.deepEqual(reviewKind(change("docs/agents/features.md", "src/ui/panel.ts"), settings), { kind: "ux", path: "src/ui/panel.ts" });
  assert.deepEqual(reviewKind(change("docs/agents/features.md"), settings), { kind: "agent", path: "docs/agents/features.md" });
});

test("the kit's own second-look table has every kind, GPT through Codex first at high effort, then Grok, then a free OpenCode model, and a checked date", async () => {
  // @ts-expect-error The agent helpers are plain JavaScript without declarations.
  const { reviewKinds, secondLookTable, secondLookEffort } = await import("../pr-tier.mjs");
  const path = resolve("second-look.json"), table = secondLookTable(path);
  assert.deepEqual(Object.keys(table).sort(), [...reviewKinds].sort());
  for (const kind of reviewKinds) {
    const { order, checked } = table[kind];
    assert.equal(order.length, 3, kind);
    assert.match(order[0], /^gpt-/, kind);
    assert.match(order[1], /^grok-/, kind);
    assert.match(order[2], /^opencode\/.+-free$/, kind);
    // An OpenCode row is a free model: a paid one is refused before it runs.
    assert.ok(opencodeModelRuns(order[2]), kind);
    assert.equal(secondLookEffort(order[0], path), "high", kind);
    assert.match(checked, /^\d{4}-\d{2}-\d{2}$/);
  }
});

const gptOrder = { order: ["gpt-6.1-sol", "grok-4.7", opencodeModel] };
const gptTable = (f: ReturnType<typeof fixture>) => lookTable(f, { code: gptOrder, ux: gptOrder, dx: gptOrder, agent: gptOrder }, { effort: { "gpt-6.1-sol": "high" } });

test("a GPT row runs Codex read-only at the table's effort, once per PR: a later look on that PR or branch goes to the next model", (t) => {
  const f = fixture(t); withOpencode(f);
  const table = gptTable(f);
  const first = f.run(["--base", "HEAD~1", "--second-look", "--pr", "12"], { ASE_SECOND_LOOK: table });
  assert.equal(first.status, 0, first.stdout + first.stderr);
  assert.match(first.stdout, /^second look: code \(file\.txt\) gpt-6\.1-sol$/m);
  const call = f.calls().at(-1)!;
  assert.equal(call.cli, "codex");
  assert.equal(call.args[call.args.indexOf("-m") + 1], "gpt-6.1-sol");
  assert.ok(call.args.includes("model_reasoning_effort=high"), call.args.join(" "));
  assert.ok(call.args.includes('default_permissions="kit-review"'), call.args.join(" "));
  // The review runs in its own Codex home, never the user's: only the login is shared.
  assert.notEqual(call.home, f.home);
  const firstEvidence = f.evidence(first.stdout);
  assert.deepEqual(JSON.parse(readFileSync(join(firstEvidence, "second-look.json"), "utf8")), { kind: "code", model: "gpt-6.1-sol", ok: true, branch: "feature/review", pr: "12" });
  // GPT is counted in the weekly GPT budget like any GPT review.
  assert.deepEqual(f.counts(), { gpt: { "kit-review": 1 } });
  commitFiles(f, ["src/y.ts"]);
  for (const args of [["--pr", "12"], []]) {
    const again = f.run(["--base", "HEAD~1", "--second-look", ...args], { ASE_SECOND_LOOK: table });
    assert.equal(again.status, 0, again.stdout + again.stderr);
    assert.match(again.stdout, new RegExp(`^second look: gpt-6\\.1-sol not used \\(one GPT second look per PR, done in ${firstEvidence.replaceAll(/[.()]/g, "\\$&")}\\)$`, "m"));
    assert.match(again.stdout, /^second look: code \(src\/y\.ts\) grok-4\.7$/m);
    assert.equal(f.calls().at(-1)!.cli, "grok");
  }
  // Another branch and PR may have its own GPT look.
  f.git("switch", "-q", "-c", "feature/other");
  const other = f.run(["--base", "HEAD~1", "--second-look", "--pr", "13"], { ASE_SECOND_LOOK: table });
  assert.equal(other.status, 0, other.stdout + other.stderr);
  assert.match(other.stdout, /^second look: code \(src\/y\.ts\) gpt-6\.1-sol$/m);
  assert.deepEqual(f.calls().map(call => call.cli), ["codex", "grok", "grok", "codex"]);
});

test("the once-per-PR GPT check: another owner's look counts, a look that did not come back does not, a new PR on a reused branch name gets its own", (t) => {
  const f = fixture(t); withOpencode(f);
  const table = gptTable(f);
  const head = f.git("rev-parse", "HEAD").trim();
  const mark = (owner: string, name: string, body: Record<string, unknown>, looked = head) => {
    const folder = join(f.main, ".scratch/reviews", owner, name);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "second-look.json"), JSON.stringify({ kind: "code", model: "gpt-6.1-sol", branch: "feature/review", ...body }));
    writeFileSync(join(folder, "refs.txt"), `${looked}\n${f.commits[0]}\n`);
    return folder;
  };
  // A GPT look that did not come back leaves the PR's one GPT look unused.
  mark("review-owner", "20261101T000000Z", { ok: false, pr: "12" });
  const failed = f.run(["--base", "HEAD~1", "--second-look", "--pr", "12"], { ASE_SECOND_LOOK: table });
  assert.equal(failed.status, 0, failed.stdout + failed.stderr);
  assert.match(failed.stdout, /^second look: code \(file\.txt\) gpt-6\.1-sol$/m);
  // A look on the same branch for an earlier PR does not count for a new PR.
  rmSync(join(f.main, ".scratch/reviews"), { recursive: true, force: true });
  mark("builder", "20261101T000000Z", { ok: true, pr: "11" });
  const renamed = f.run(["--base", "HEAD~1", "--second-look", "--pr", "13"], { ASE_SECOND_LOOK: table });
  assert.equal(renamed.status, 0, renamed.stdout + renamed.stderr);
  assert.match(renamed.stdout, /^second look: code \(file\.txt\) gpt-6\.1-sol$/m);
  // A lead landing a builder's PR: the builder's GPT look (another owner's folder, no PR yet) counts.
  rmSync(join(f.main, ".scratch/reviews"), { recursive: true, force: true });
  const builder = mark("builder", "20261101T000000Z", { ok: true });
  const lead = f.run(["--base", "HEAD~1", "--second-look", "--pr", "12"], { ASE_SECOND_LOOK: table, ASE_OWNER: "fleet-lead" });
  assert.equal(lead.status, 0, lead.stdout + lead.stderr);
  assert.ok(lead.stdout.includes(`second look: gpt-6.1-sol not used (one GPT second look per PR, done in ${builder})`), lead.stdout);
  // A look on the same branch name whose HEAD is not part of this branch came from an earlier PR: GPT looks again.
  rmSync(join(f.main, ".scratch/reviews"), { recursive: true, force: true });
  const elsewhere = f.git("commit-tree", "HEAD^{tree}", "-m", "an earlier PR's branch").trim();
  mark("builder", "20261101T000000Z", { ok: true, pr: "11" }, elsewhere);
  mark("builder", "20261102T000000Z", { ok: true }, elsewhere);
  for (const args of [[], ["--pr", "13"]]) {
    rmSync(join(f.main, ".scratch/reviews/review-owner"), { recursive: true, force: true });
    const reused = f.run(["--base", "HEAD~1", "--second-look", ...args], { ASE_SECOND_LOOK: table });
    assert.equal(reused.status, 0, reused.stdout + reused.stderr);
    assert.match(reused.stdout, /^second look: code \(file\.txt\) gpt-6\.1-sol$/m, args.join(" "));
  }
  assert.deepEqual(f.calls().map(call => call.cli), ["codex", "codex", "grok", "codex", "codex"]);
});

test("an earlier PR's GPT look on a branch name that comes back does not count once its work is in the base", (t) => {
  const f = fixture(t); withOpencode(f);
  const table = gptTable(f);
  f.git("commit", "-qam", "settings");
  const earlier = f.run(["--base", "origin/dev", "--second-look"], { ASE_SECOND_LOOK: table });
  assert.equal(earlier.status, 0, earlier.stdout + earlier.stderr);
  // The earlier PR landed: its work is in the base, and the same branch name goes on with new work.
  f.git("update-ref", "refs/remotes/origin/dev", "HEAD");
  commitFiles(f, ["src/next.ts"]);
  const next = f.run(["--base", "origin/dev", "--second-look", "--pr", "13"], { ASE_SECOND_LOOK: table });
  assert.equal(next.status, 0, next.stdout + next.stderr);
  assert.doesNotMatch(next.stdout, /one GPT second look per PR/);
  assert.deepEqual(f.calls().map(call => call.cli), ["codex", "codex"]);
});

test("the slice's GPT look still counts for its PR after kit pr rebases the branch onto a newer base", (t) => {
  const f = fixture(t); withOpencode(f);
  const table = gptTable(f);
  f.git("commit", "-qam", "settings");
  const slice = f.run(["--base", "origin/dev", "--second-look"], { ASE_SECOND_LOOK: table });
  assert.equal(slice.status, 0, slice.stdout + slice.stderr);
  const looked = f.evidence(slice.stdout);
  // The base moves on, and the branch is rebased onto it: every commit is new, with the same patches.
  f.git("switch", "-q", "-c", "upstream", f.commits[0]);
  writeFileSync(join(f.root, "upstream.txt"), "upstream\n");
  f.git("add", "upstream.txt"); f.git("commit", "-q", "-m", "upstream");
  f.git("update-ref", "refs/remotes/origin/dev", "HEAD");
  f.git("switch", "-q", "feature/review"); f.git("rebase", "-q", "origin/dev");
  const landing = f.run(["--base", "origin/dev", "--second-look", "--pr", "12"], { ASE_SECOND_LOOK: table });
  assert.equal(landing.status, 0, landing.stdout + landing.stderr);
  assert.ok(landing.stdout.includes(`second look: gpt-6.1-sol not used (one GPT second look per PR, done in ${looked})`), landing.stdout);
  assert.deepEqual(f.calls().map(call => call.cli), ["codex", "grok"]);
});

test("no Codex login: the second look hands GPT's turn to Grok, and --second gpt skips with no other model", (t) => {
  const f = fixture(t); withOpencode(f);
  const table = gptTable(f), empty = join(f.dir, "no-codex-login");
  mkdirSync(empty);
  const handed = f.run(["--base", "HEAD~1", "--second-look"], { ASE_SECOND_LOOK: table, CODEX_HOME: empty });
  assert.equal(handed.status, 0, handed.stdout + handed.stderr);
  assert.match(handed.stdout, /^second look: grok-4\.7 takes it \(gpt-6\.1-sol no Codex auth at .+\)$/m);
  const asked = f.run(["--base", "HEAD~1", "--second", "gpt"], { ASE_SECOND_LOOK: table, CODEX_HOME: empty });
  assert.equal(asked.status, 3, asked.stdout + asked.stderr);
  assert.match(asked.stdout.trim().split("\n").at(-1)!, /^RESULT: skip second look \(gpt-6\.1-sol no Codex auth at .+\)$/);
  assert.deepEqual(f.calls().map(call => call.cli), ["grok"]);
  // No count is kept for a review that never started.
  assert.equal(existsSync(f.ledger) ? f.counts()?.gpt?.["kit-review"] ?? 0 : 0, 0);
});

test("GPT's weekly count used up hands the second look to Grok", (t) => {
  const f = fixture(t); withOpencode(f);
  const table = gptTable(f), budget = { ASE_REVIEW_BUDGET_GPT: "1", ASE_SECOND_LOOK: table };
  assert.equal(f.run(["--base", "HEAD~1"], { ...budget, ASE_REVIEW_MODEL: "gpt-6.1-sol" }).status, 0);
  const handed = f.run(["--base", "HEAD~1", "--second-look"], budget);
  assert.equal(handed.status, 0, handed.stdout + handed.stderr);
  assert.match(handed.stdout, /^second look: grok-4\.7 takes it \(gpt-6\.1-sol gpt review budget used up: 1\/1 in \S+; raise ASE_REVIEW_BUDGET_GPT to override\)$/m);
  assert.deepEqual(f.calls().map(call => call.cli), ["codex", "grok"]);
});

test("a model the account's plan refuses is not counted, and the second look hands over to Grok", (t) => {
  const f = fixture(t); withOpencode(f);
  const env = { ASE_REVIEW_BUDGET_GPT: "4", FAKE_MODE: "model-refused" };
  const refused = f.run(["--base", "HEAD~1"], { ...env, ASE_REVIEW_MODEL: "gpt-6.1-sol" });
  assert.notEqual(refused.status, 0, refused.stdout + refused.stderr);
  assert.match(refused.stderr, /^problem: gpt model refused: The 'gpt-6\.1-sol' model is not supported when using Codex with a ChatGPT account\.$/m);
  assert.ok(!f.counts()?.gpt?.["kit-review"], "the refused call is given back");
  const handed = f.run(["--base", "HEAD~1", "--second-look"], { ...env, ASE_SECOND_LOOK: gptTable(f) });
  assert.equal(handed.status, 0, handed.stdout + handed.stderr);
  assert.match(handed.stdout, /^second look: grok-4\.7 takes it \(gpt-6\.1-sol gpt model refused: The 'gpt-6\.1-sol' model is not supported/m);
  assert.deepEqual(f.calls().map(call => call.cli), ["codex", "codex", "grok"]);
  assert.ok(!f.counts()?.gpt?.["kit-review"], "still nothing counted for GPT");
});

test("a project at its share of GPT hands the second look to Grok without calling Codex", (t) => {
  const f = fixture(t); withOpencode(f);
  const week = isoWeek();
  mkdirSync(dirname(f.ledger), { recursive: true });
  writeFileSync(f.ledger, JSON.stringify({ [week]: { gpt: { "kit-review": 2 } } }));
  const handed = f.run(["--base", "HEAD~1", "--second-look"], { ASE_REVIEW_BUDGET_GPT: "4", ASE_SECOND_LOOK: gptTable(f) });
  assert.equal(handed.status, 0, handed.stdout + handed.stderr);
  assert.ok(handed.stdout.includes(`second look: grok-4.7 takes it (gpt-6.1-sol gpt review share used up: kit-review used 2 of its 2 in ${week} (4 a week split into 2 equal shares: 1 active project, never fewer than two shares);`), handed.stdout);
  assert.deepEqual(f.calls().map(call => call.cli), ["grok"]);
  assert.equal(f.counts()?.gpt?.["kit-review"], 2);
});

// GPT looked once on PR 12 already; its row is passed over, so the free OpenCode model is the last one in the order.
const gptThenOpencode = { order: ["gpt-6.1-sol", opencodeModel] };
function gptAlreadyLooked(f: ReturnType<typeof fixture>, extra: NodeJS.ProcessEnv = {}) {
  const table = lookTable(f, { code: gptThenOpencode, ux: gptThenOpencode, dx: gptThenOpencode, agent: gptThenOpencode }, { effort: { "gpt-6.1-sol": "high" } });
  const first = f.run(["--base", "HEAD~1", "--second-look", "--pr", "12"], { ASE_SECOND_LOOK: table, ...extra });
  assert.equal(first.status, 0, first.stdout + first.stderr);
  assert.match(first.stdout, /^second look: code \(file\.txt\) gpt-6\.1-sol$/m);
  return { table, firstEvidence: f.evidence(first.stdout) };
}

test("OpenCode at its usage limit hands the second look back to GPT, though GPT already looked once on the PR", (t) => {
  const f = fixture(t); withOpencode(f);
  const { table, firstEvidence } = gptAlreadyLooked(f, { ASE_REVIEW_BUDGET_GPT: "999" });
  const fallback = f.run(["--base", "HEAD~1", "--second-look", "--pr", "12"], { ASE_SECOND_LOOK: table, ASE_REVIEW_BUDGET_GPT: "999", FAKE_OPENCODE_MODE: "usage-limit" });
  assert.equal(fallback.status, 0, fallback.stdout + fallback.stderr);
  assert.ok(fallback.stdout.includes(`second look: gpt-6.1-sol not used (one GPT second look per PR, done in ${firstEvidence})`), fallback.stdout);
  assert.match(fallback.stdout, /^second look: code \(file\.txt\) opencode\/deepseek-v4\.1-flash-free$/m);
  assert.match(fallback.stdout, /^second look: gpt-6\.1-sol takes it again \(opencode\/deepseek-v4\.1-flash-free opencode usage limit: Rate limit exceeded\. Please try again later\.; GPT looked once already on this PR or branch\)$/m);
  assert.deepEqual(f.calls().map(call => call.cli), ["codex", "opencode", "codex"]);
  // It is the PR's second look: the mark names GPT and the look is counted like any GPT review.
  assert.deepEqual(JSON.parse(readFileSync(join(f.evidence(fallback.stdout), "second-look.json"), "utf8")), { kind: "code", model: "gpt-6.1-sol", ok: true, branch: "feature/review", pr: "12" });
  assert.deepEqual(f.counts(), { gpt: { "kit-review": 2 } });
  const call = f.calls().at(-1)!;
  assert.ok(call.args.includes("model_reasoning_effort=high"), call.args.join(" "));
  assert.ok(call.args.includes('default_permissions="kit-review"'), call.args.join(" "));
});

test("a Grok that is out of credit, then an OpenCode at its limit, ends on GPT; a working OpenCode never does", (t) => {
  const f = fixture(t); withOpencode(f);
  const { firstEvidence } = gptAlreadyLooked(f, { ASE_REVIEW_BUDGET_GPT: "999" });
  const table = gptTable(f), budget = { ASE_SECOND_LOOK: table, ASE_REVIEW_BUDGET_GPT: "999" };
  const fallback = f.run(["--base", "HEAD~1", "--second-look", "--pr", "12"], { ...budget, FAKE_MODE: "out-of-credit-event", FAKE_OPENCODE_MODE: "usage-limit" });
  assert.equal(fallback.status, 0, fallback.stdout + fallback.stderr);
  assert.match(fallback.stdout, /^second look: opencode\/deepseek-v4\.1-flash-free takes it \(grok-4\.7 out of credit\)$/m);
  assert.match(fallback.stdout, /^second look: gpt-6\.1-sol takes it again \(opencode\/deepseek-v4\.1-flash-free opencode usage limit: /m);
  assert.deepEqual(f.calls().map(call => call.cli), ["codex", "grok", "opencode", "codex"]);
  assert.ok(firstEvidence);
  // OpenCode works (Grok does not): the look stays with OpenCode, and GPT is not asked a second time.
  const works = f.run(["--base", "HEAD~1", "--second-look", "--pr", "12"], { ...budget, FAKE_MODE: "out-of-credit-event" });
  assert.equal(works.status, 0, works.stdout + works.stderr);
  assert.doesNotMatch(works.stdout, /takes it again/);
  assert.deepEqual(f.calls().map(call => call.cli).slice(4), ["grok", "opencode"]);
});

test("OpenCode that hangs past the look's time limit hands the second look back to GPT, which gets its own time", (t) => {
  const f = fixture(t); withOpencode(f);
  const { table } = gptAlreadyLooked(f, { ASE_REVIEW_BUDGET_GPT: "999" });
  const started = Date.now();
  const fallback = f.run(["--base", "HEAD~1", "--second-look", "--pr", "12"], { ASE_SECOND_LOOK: table, ASE_REVIEW_BUDGET_GPT: "999", FAKE_OPENCODE_MODE: "hang", ASE_AGENT_TIMEOUT: "20s", ASE_SECOND_LOOK_TIMEOUT: "2s" });
  assert.equal(fallback.status, 0, fallback.stdout + fallback.stderr);
  assert.ok(Date.now() - started < 15_000, "OpenCode stopped at the look's limit, with its processes gone");
  assert.match(fallback.stdout, /^second look: gpt-6\.1-sol takes it again \(opencode\/deepseek-v4\.1-flash-free timed out after 2s; GPT looked once already on this PR or branch\)$/m);
  assert.deepEqual(f.calls().map(call => call.cli), ["codex", "opencode", "codex"]);
  assert.equal(JSON.parse(readFileSync(join(f.evidence(fallback.stdout), "second-look.json"), "utf8")).model, "gpt-6.1-sol");
});

test("OpenCode that fails for a reason of its own (not an outage) also hands the second look back to GPT, found by branch when no PR is named", (t) => {
  const f = fixture(t); withOpencode(f);
  const table = lookTable(f, { code: gptThenOpencode, ux: gptThenOpencode, dx: gptThenOpencode, agent: gptThenOpencode }, { effort: { "gpt-6.1-sol": "high" } });
  const budget = { ASE_SECOND_LOOK: table, ASE_REVIEW_BUDGET_GPT: "999" };
  assert.equal(f.run(["--base", "HEAD~1", "--second-look"], budget).status, 0);
  // An answer that stays incomplete after its retry is a failed review, not an outage; with GPT able to look again it goes on to GPT.
  const fallback = f.run(["--base", "HEAD~1", "--second-look"], { ...budget, FAKE_OPENCODE_MODE: "retry-fail" });
  assert.equal(fallback.status, 0, fallback.stdout + fallback.stderr);
  assert.match(fallback.stdout, /^second look: gpt-6\.1-sol takes it again \(opencode\/deepseek-v4\.1-flash-free .+; GPT looked once already on this PR or branch\)$/m);
  assert.deepEqual(f.calls().map(call => call.cli), ["codex", "opencode", "opencode", "codex"]);
  assert.equal(JSON.parse(readFileSync(join(f.evidence(fallback.stdout), "second-look.json"), "utf8")).model, "gpt-6.1-sol");
  // GPT's repeat that fails for a real reason is a failed review, never reported as a skip.
  const broken = f.run(["--base", "HEAD~1", "--second-look"], { ...budget, FAKE_OPENCODE_MODE: "usage-limit", FAKE_MODE: "retry-fail" });
  assert.equal(broken.status, 1, broken.stdout + broken.stderr);
  assert.doesNotMatch(broken.stdout, /second look: skipped|^RESULT: skip /m);
  assert.match(broken.stdout.trim().split("\n").at(-1)!, /^RESULT: fail /);
  // With no earlier GPT look to repeat, OpenCode's own failure still fails the look and GPT is not asked.
  const lone = fixture(t); withOpencode(lone);
  const loneTable = lookTable(lone, { code: { order: [opencodeModel] }, ux: { order: [opencodeModel] }, dx: { order: [opencodeModel] }, agent: { order: [opencodeModel] } });
  const failed = lone.run(["--base", "HEAD~1", "--second-look"], { ASE_SECOND_LOOK: loneTable, ASE_REVIEW_BUDGET_GPT: "999", FAKE_OPENCODE_MODE: "retry-fail" });
  assert.equal(failed.status, 1, failed.stdout + failed.stderr);
  assert.deepEqual(lone.calls().map(call => call.cli), ["opencode", "opencode"]);
});

test("OpenCode failing for its own reason with GPT's count used up is a skip; a failed PR comment stops the look instead of going to GPT", (t) => {
  const f = fixture(t); withOpencode(f);
  const { table } = gptAlreadyLooked(f, { ASE_REVIEW_BUDGET_GPT: "1" });
  const skipped = f.run(["--base", "HEAD~1", "--second-look", "--pr", "12"], { ASE_SECOND_LOOK: table, ASE_REVIEW_BUDGET_GPT: "1", FAKE_OPENCODE_MODE: "retry-fail" });
  assert.equal(skipped.status, 3, skipped.stdout + skipped.stderr);
  assert.match(skipped.stdout.trim().split("\n").at(-1)!, /^RESULT: skip second look \(opencode\/deepseek-v4\.1-flash-free .+; gpt-6\.1-sol gpt review budget used up: 1\/1 in \S+; raise ASE_REVIEW_BUDGET_GPT to override\)$/);
  assert.deepEqual(f.calls().map(call => call.cli), ["codex", "opencode", "opencode"]);
  // OpenCode's review came back but posting it to the PR failed: that is kit's own failure, which GPT would meet too.
  const g = fixture(t); withOpencode(g);
  const { table: again } = gptAlreadyLooked(g, { ASE_REVIEW_BUDGET_GPT: "999" });
  const stopped = g.run(["--base", "HEAD~1", "--second-look", "--pr", "12"], { ASE_SECOND_LOOK: again, ASE_REVIEW_BUDGET_GPT: "999", FAKE_GH_EXIT: "1" });
  assert.equal(stopped.status, 1, stopped.stdout + stopped.stderr);
  assert.match(stopped.stdout.trim().split("\n").at(-1)!, /^RESULT: fail gh pr comment failed/);
  assert.doesNotMatch(stopped.stdout, /takes it again/);
});

test("GPT looks again only after every other model in the order was tried: with OpenCode before Grok, a working Grok takes it", (t) => {
  const f = fixture(t); withOpencode(f);
  const order = { order: ["gpt-6.1-sol", opencodeModel, "grok-4.7"] };
  const table = lookTable(f, { code: order, ux: order, dx: order, agent: order }, { effort: { "gpt-6.1-sol": "high" } });
  const budget = { ASE_SECOND_LOOK: table, ASE_REVIEW_BUDGET_GPT: "1" };
  assert.equal(f.run(["--base", "HEAD~1", "--second-look", "--pr", "12"], budget).status, 0);
  const handed = f.run(["--base", "HEAD~1", "--second-look", "--pr", "12"], { ...budget, FAKE_OPENCODE_MODE: "usage-limit" });
  assert.equal(handed.status, 0, handed.stdout + handed.stderr);
  assert.match(handed.stdout, /^second look: grok-4\.7 takes it \(opencode\/deepseek-v4\.1-flash-free opencode usage limit: /m);
  assert.doesNotMatch(handed.stdout, /takes it again/);
  assert.deepEqual(f.calls().map(call => call.cli), ["codex", "opencode", "grok"]);
  assert.equal(JSON.parse(readFileSync(join(f.evidence(handed.stdout), "second-look.json"), "utf8")).model, "grok-4.7");
});

test("GPT is not asked again when OpenCode never started for lack of time", (t) => {
  const f = fixture(t); withOpencode(f);
  const table = gptTable(f), budget = { ASE_SECOND_LOOK: table, ASE_REVIEW_BUDGET_GPT: "999" };
  const first = f.run(["--base", "HEAD~1", "--second-look", "--pr", "12"], budget);
  assert.equal(first.status, 0, first.stdout + first.stderr);
  // A 30s look leaves under a minute for any fallback, so OpenCode is not started and nothing says it failed.
  const short = f.run(["--base", "HEAD~1", "--second-look", "--pr", "12"], { ...budget, FAKE_MODE: "out-of-credit-event", ASE_SECOND_LOOK_TIMEOUT: "30s" });
  assert.equal(short.status, 3, short.stdout + short.stderr);
  assert.doesNotMatch(short.stdout, /takes it again/);
  assert.match(short.stdout.trim().split("\n").at(-1)!, /^RESULT: skip second look \(gpt-6\.1-sol not used: one GPT second look per PR, done in .+; grok-4\.7 out of credit; opencode\/deepseek-v4\.1-flash-free not started: under a minute left of 30s\)$/);
  assert.deepEqual(f.calls().map(call => call.cli), ["codex", "grok"]);
});

test("when GPT's weekly count is used up too, the OpenCode failure ends the second look as skipped, with the reason in plain words", (t) => {
  const f = fixture(t); withOpencode(f);
  const { table } = gptAlreadyLooked(f, { ASE_REVIEW_BUDGET_GPT: "1" });
  const skipped = f.run(["--base", "HEAD~1", "--second-look", "--pr", "12"], { ASE_SECOND_LOOK: table, ASE_REVIEW_BUDGET_GPT: "1", FAKE_OPENCODE_MODE: "usage-limit" });
  assert.equal(skipped.status, 3, skipped.stdout + skipped.stderr);
  const last = skipped.stdout.trim().split("\n").at(-1)!;
  assert.match(last, /^RESULT: skip second look \(opencode\/deepseek-v4\.1-flash-free opencode usage limit: Rate limit exceeded\. Please try again later\.; gpt-6\.1-sol gpt review budget used up: 1\/1 in \S+; raise ASE_REVIEW_BUDGET_GPT to override\)$/);
  assert.doesNotMatch(last, /not used/, "GPT was asked, so it is not named as left unused");
  assert.match(skipped.stdout, /^second look: skipped \(opencode\/deepseek-v4\.1-flash-free opencode usage limit/m);
  // Only the first look reached Codex: the refused second ask made no call.
  assert.deepEqual(f.calls().map(call => call.cli), ["codex", "opencode"]);
  assert.deepEqual(f.counts(), { gpt: { "kit-review": 1 } });
});

test("GPT is not asked again for a docs-only change, nor when GPT's first look never came back", (t) => {
  const f = fixture(t); withOpencode(f);
  const table = lookTable(f, { code: gptThenOpencode, ux: gptThenOpencode, dx: gptThenOpencode, agent: gptThenOpencode });
  commitFiles(f, ["docs/guide.md"]);
  const docs = f.run(["--commit", "HEAD", "--second-look", "--pr", "12"], { ASE_SECOND_LOOK: table, ASE_REVIEW_BUDGET_GPT: "999", FAKE_OPENCODE_MODE: "usage-limit" });
  assert.equal(docs.status, 3, docs.stdout + docs.stderr);
  assert.doesNotMatch(docs.stdout, /takes it again/);
  assert.match(docs.stdout.trim().split("\n").at(-1)!, /^RESULT: skip second look \(gpt-6\.1-sol not used: docs-only change; opencode\/deepseek-v4\.1-flash-free opencode usage limit: /);
  assert.deepEqual(f.calls().map(call => call.cli), ["opencode"]);
  // No earlier GPT look on this PR: GPT went first, so it is not repeated after OpenCode.
  const fresh = fixture(t); withOpencode(fresh);
  const freshTable = lookTable(fresh, { code: gptThenOpencode, ux: gptThenOpencode, dx: gptThenOpencode, agent: gptThenOpencode });
  const gone = fresh.run(["--base", "HEAD~1", "--second-look", "--pr", "12"], { ASE_SECOND_LOOK: freshTable, ASE_REVIEW_BUDGET_GPT: "999", FAKE_MODE: "usage-limit" });
  assert.equal(gone.status, 3, gone.stdout + gone.stderr);
  assert.doesNotMatch(gone.stdout, /takes it again/);
  assert.deepEqual(fresh.calls().map(call => call.cli), ["codex", "opencode"]);
});

test("a docs-only change never gets a GPT second look; with GPT alone in the order it is skipped", (t) => {
  const f = fixture(t); withOpencode(f);
  const table = gptTable(f);
  commitFiles(f, ["docs/guide.md"]);
  const docs = f.run(["--commit", "HEAD", "--second-look"], { ASE_SECOND_LOOK: table });
  assert.equal(docs.status, 0, docs.stdout + docs.stderr);
  assert.match(docs.stdout, /^second look: gpt-6\.1-sol not used \(docs-only change\)$/m);
  assert.match(docs.stdout, /^second look: dx \(docs\/guide\.md\) grok-4\.7$/m);
  assert.deepEqual(f.calls().map(call => call.cli), ["grok"]);
  const alone = { order: ["gpt-6.1-sol"] };
  const only = lookTable(f, { code: alone, ux: alone, dx: alone, agent: alone });
  const skipped = f.run(["--commit", "HEAD", "--second-look"], { ASE_SECOND_LOOK: only });
  assert.equal(skipped.status, 3, skipped.stdout + skipped.stderr);
  assert.equal(skipped.stdout.trim().split("\n").at(-1), "RESULT: skip second look (gpt-6.1-sol not used: docs-only change)");
  // Asked on purpose, GPT still never looks at a docs-only change.
  const asked = f.run(["--commit", "HEAD", "--second", "gpt"], { ASE_SECOND_LOOK: table });
  assert.equal(asked.status, 3, asked.stdout + asked.stderr);
  assert.equal(asked.stdout.trim().split("\n").at(-1), "RESULT: skip second look (gpt-6.1-sol not used: docs-only change)");
  assert.deepEqual(f.calls().map(call => call.cli), ["grok"]);
});

test("a prose-only change counts as docs-only for GPT even when the project sets no paths.docs; code beside it still gets GPT", (t) => {
  // techies-playground sets no paths.docs, and its docs-only PR #34 (docs/changes/*.md) got a GPT second look as code.
  const f = fixture(t); withOpencode(f);
  const table = gptTable(f);
  writeFileSync(join(f.root, "scripts/agents/kit.json"), JSON.stringify({ project: "techies-playground", branches: { land: "dev" }, standards: "CODING_STANDARDS.md" }));
  f.git("add", "scripts/agents/kit.json"); f.git("commit", "-m", "no paths.docs");
  commitFiles(f, ["docs/changes/2026-11-15-note.md", "README.markdown"]);
  const docs = f.run(["--commit", "HEAD", "--second-look"], { ASE_SECOND_LOOK: table, ASE_REVIEW_BUDGET_GPT: "999" });
  assert.equal(docs.status, 0, docs.stdout + docs.stderr);
  assert.match(docs.stdout, /^second look: gpt-6\.1-sol not used \(docs-only change\)$/m);
  assert.deepEqual(f.calls().map(call => call.cli), ["grok"]);
  commitFiles(f, ["docs/changes/2026-11-16-note.md", "src/app.js"]);
  const code = f.run(["--commit", "HEAD", "--second-look"], { ASE_SECOND_LOOK: table, ASE_REVIEW_BUDGET_GPT: "999" });
  assert.equal(code.status, 0, code.stdout + code.stderr);
  assert.doesNotMatch(code.stdout, /docs-only/);
  assert.deepEqual(f.calls().map(call => call.cli), ["grok", "codex"]);
});

test("kit review --second gpt asks GPT on purpose, even after the PR's GPT look, with no fallback when GPT cannot run", (t) => {
  const f = fixture(t); withOpencode(f);
  const table = gptTable(f);
  assert.equal(f.run(["--base", "HEAD~1", "--second-look", "--pr", "12"], { ASE_SECOND_LOOK: table }).status, 0);
  const asked = f.run(["--base", "HEAD~1", "--second", "gpt", "--pr", "12"], { ASE_SECOND_LOOK: table });
  assert.equal(asked.status, 0, asked.stdout + asked.stderr);
  assert.match(asked.stdout, /^second look: code \(file\.txt\) gpt-6\.1-sol \(asked with --second gpt\)$/m);
  assert.deepEqual(JSON.parse(readFileSync(join(f.evidence(asked.stdout), "second-look.json"), "utf8")), { kind: "code", model: "gpt-6.1-sol", ok: true, branch: "feature/review", pr: "12" });
  assert.deepEqual(f.calls().map(call => call.cli), ["codex", "codex"]);
  // GPT at its usage limit: skipped, and no other model is asked in its place.
  const limited = f.run(["--base", "HEAD~1", "--second", "gpt"], { ASE_SECOND_LOOK: table, FAKE_MODE: "usage-limit" });
  assert.equal(limited.status, 3, limited.stdout + limited.stderr);
  assert.match(limited.stdout.trim().split("\n").at(-1)!, /^RESULT: skip second look \(gpt-6\.1-sol gpt usage limit until Oct 25th, 2026 3:14 PM\)$/);
  assert.deepEqual(f.calls().map(call => call.cli), ["codex", "codex", "codex"]);
  // A kind whose order names no GPT model has nothing to ask.
  const none = lookTable(f);
  const missing = f.run(["--base", "HEAD~1", "--second", "gpt"], { ASE_SECOND_LOOK: none });
  assert.equal(missing.status, 1, missing.stdout + missing.stderr);
  assert.equal(missing.stdout.trim().split("\n").at(-1), `RESULT: fail --second gpt: second-look table ${none} names no GPT model for code evidence none`);
  for (const [args, problem] of [
    [["--second", "grok"], "--second takes gpt, not grok"], [["--second", "gpt", "--second-look"], "--second and --second-look are mutually exclusive"],
    [["--second"], "--second needs a value: gpt"], [["--second", "--pr", "12"], "--second needs a value: gpt"],
  ] as const) {
    const refused = f.run(["--base", "HEAD~1", ...args], { ASE_SECOND_LOOK: table });
    assert.equal(refused.status, 2, args.join(" ") + refused.stdout + refused.stderr);
    assert.match(refused.stderr, new RegExp(`^problem: ${problem}$`, "m"), args.join(" "));
  }
  assert.equal(f.calls().length, 3);
});

test("a second look whose model runs but fails is a failed review, with no handover and no skip; a usage limit hands over", (t) => {
  const f = fixture(t); withOpencode(f);
  const table = lookTable(f);
  const failed = f.run(["--base", "HEAD~1", "--second-look"], { ASE_SECOND_LOOK: table, FAKE_MODE: "retry-fail" });
  assert.equal(failed.status, 1, failed.stdout + failed.stderr);
  assert.doesNotMatch(failed.stdout, / takes it |^RESULT: skip /m);
  assert.match(failed.stdout.trim().split("\n").at(-1)!, /^RESULT: fail .* evidence \//);
  assert.deepEqual([...new Set(f.calls().map(call => call.cli))], ["grok"]);
  // Both models at a usage limit: each could not run, so the second look is skipped.
  const limited = f.run(["--base", "HEAD~1", "--second-look"], { ASE_SECOND_LOOK: table, FAKE_MODE: "usage-limit" });
  assert.equal(limited.status, 3, limited.stdout + limited.stderr);
  assert.match(limited.stdout, /^second look: opencode\/deepseek-v4\.1-flash-free takes it \(grok-4\.7 grok usage limit/m);
  assert.match(limited.stdout.trim().split("\n").at(-1)!, /^RESULT: skip second look \(grok-4\.7 grok usage limit.*; opencode\/deepseek-v4\.1-flash-free opencode usage limit: /);
});

test("a second look's evidence folder is marked before its files land, so a failed save never leaves an unmarked review", (t) => {
  if (process.getuid?.() === 0) return t.skip("root reads unreadable files");
  const f = fixture(t); withOpencode(f);
  const result = f.run(["--base", "HEAD~1", "--second-look"], { ASE_SECOND_LOOK: lookTable(f), FAKE_LOCK_DIFF: "1" });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.doesNotMatch(result.stdout, / takes it /);
  const evidence = / evidence (\/.+)$/.exec(result.stdout.trim().split("\n").at(-1)!)?.[1];
  assert.ok(evidence, result.stdout);
  // The answer was copied before the diff failed: the folder holds a complete report, marked as a second look that did not come back.
  assert.ok(existsSync(join(evidence, "result.md")));
  assert.deepEqual(JSON.parse(readFileSync(join(evidence, "second-look.json"), "utf8")), { kind: "code", model: "grok-4.7", ok: false, branch: "feature/review" });
});

test("Grok's own out-of-credit error event skips its review, and hands the second look to OpenCode", (t) => {
  const f = fixture(t); withOpencode(f);
  const empty = f.run(["--base", "HEAD~1"], { ASE_REVIEW_MODEL: "grok-4.7", ASE_REVIEW_BUDGET_GROK: "4", FAKE_MODE: "out-of-credit-event" });
  assert.equal(empty.status, 3, empty.stdout + empty.stderr);
  const problems = empty.stderr.trimEnd().split("\n").filter(line => line.startsWith("problem: "));
  assert.equal(problems.at(-1), "problem: grok out of credit: API error (status 402 Payment Required): Grok Build usage balance exhausted");
  assert.equal(empty.stdout.trim().split("\n").at(-1), "RESULT: skip review out of credit (grok-4.7)");
  assert.deepEqual(f.counts(), { grok: { "kit-review": 0 } });
  const handed = f.run(["--base", "HEAD~1", "--second-look"], { ASE_SECOND_LOOK: lookTable(f), FAKE_MODE: "out-of-credit-event" });
  assert.equal(handed.status, 0, handed.stdout + handed.stderr);
  assert.match(handed.stdout, /^second look: opencode\/deepseek-v4\.1-flash-free takes it \(grok-4\.7 out of credit\)$/m);
  assert.deepEqual(JSON.parse(readFileSync(join(f.evidence(handed.stdout), "second-look.json"), "utf8")), { kind: "code", model: opencodeModel, ok: true, branch: "feature/review" });
});

test("an OpenCode call that names no session within its start limit is down: with Grok out of credit the second look is skipped", (t) => {
  const f = fixture(t); withOpencode(f);
  const silent = { ASE_SECOND_LOOK: lookTable(f), FAKE_MODE: "out-of-credit-event", FAKE_OPENCODE_SILENT: "1", ASE_OPENCODE_START_TIMEOUT_MS: "500" };
  const started = Date.now(), skipped = f.run(["--base", "HEAD~1", "--second-look"], silent);
  assert.equal(skipped.status, 3, skipped.stdout + skipped.stderr);
  assert.ok(Date.now() - started < 20_000, "stopped at the start limit, not the review timeout");
  const reason = "grok-4\\.7 out of credit; opencode/deepseek-v4\\.1-flash-free opencode unavailable: no session within 0\\.5s";
  assert.match(skipped.stdout, new RegExp(`^second look: skipped \\(${reason}\\)$`, "m"));
  assert.match(skipped.stdout.trim().split("\n").at(-1)!, new RegExp(`^RESULT: skip second look \\(${reason}\\)$`));
  // Alone, the silent call is a failed review that names why, not a skip.
  const alone = f.run(["--base", "HEAD~1"], { ASE_REVIEW_MODEL: opencodeModel, FAKE_OPENCODE_SILENT: "1", ASE_OPENCODE_START_TIMEOUT_MS: "500" });
  assert.equal(alone.status, 1, alone.stdout + alone.stderr);
  assert.match(alone.stdout.trim().split("\n").at(-1)!, /^RESULT: fail opencode unavailable: no session within 0\.5s /);
});

test("an OpenCode second look whose retry opens no session still hands over, though it gives no count back", (t) => {
  const f = fixture(t); withOpencode(f);
  const free = { model: opencodeModel, fallback: "grok-4.7" };
  const table = lookTable(f, { code: free, ux: free, dx: free, agent: free });
  const handed = f.run(["--base", "HEAD~1", "--second-look"], { ASE_SECOND_LOOK: table, FAKE_MODE: "retry-silent", ASE_OPENCODE_START_TIMEOUT_MS: "500" });
  assert.equal(handed.status, 0, handed.stdout + handed.stderr);
  assert.match(handed.stdout, /^second look: grok-4\.7 takes it \(opencode\/deepseek-v4\.1-flash-free opencode unavailable: no session within 0\.5s\)$/m);
  assert.equal(opencodeCalls(f).filter(call => call.cli === "opencode").length, 2);
  // Only Grok's own review is counted: the free model adds nothing to the ledger.
  assert.deepEqual(f.counts(), { grok: { "kit-review": 1 } });
});

test("a second look that opened a session but never finishes stops at its overall limit and is skipped as timed out", (t) => {
  const f = fixture(t); withOpencode(f);
  const free = { model: opencodeModel, fallback: "grok-4.7" };
  const table = lookTable(f, { code: free, ux: free, dx: free, agent: free });
  // The runner's own limit (20s) is far off; the second look's limit (2s) covers the whole look, fallback included.
  const started = Date.now();
  const hung = f.run(["--base", "HEAD~1", "--second-look"], { ASE_SECOND_LOOK: table, FAKE_MODE: "hang", ASE_AGENT_TIMEOUT: "20s", ASE_SECOND_LOOK_TIMEOUT: "2s" });
  assert.equal(hung.status, 3, hung.stdout + hung.stderr);
  assert.ok(Date.now() - started < 15_000, "stopped at the second look's limit, with the reviewer's processes gone");
  const reason = "opencode/deepseek-v4\\.1-flash-free timed out after 2s";
  assert.match(hung.stdout, new RegExp(`^second look: skipped \\(${reason}\\)$`, "m"));
  assert.match(hung.stdout.trim().split("\n").at(-1)!, new RegExp(`^RESULT: skip second look \\(${reason}\\)$`));
  assert.doesNotMatch(hung.stdout, /takes it/, "the time limit is spent, so the other family does not start");
  assert.equal(opencodeCalls(f).filter(call => call.cli === "grok").length, 0);
  const bad = f.run(["--base", "HEAD~1", "--second-look"], { ASE_SECOND_LOOK: table, ASE_SECOND_LOOK_TIMEOUT: "soon" });
  assert.equal(bad.status, 1, bad.stdout + bad.stderr);
  assert.match(bad.stdout.trim().split("\n").at(-1)!, /^RESULT: fail ASE_SECOND_LOOK_TIMEOUT must be a duration such as 25m \(got soon\) evidence none$/);
});

test("a Grok second look stopped at the overall limit keeps its count and hands nothing to OpenCode", (t) => {
  const f = fixture(t); withOpencode(f);
  const hung = f.run(["--base", "HEAD~1", "--second-look"], { ASE_SECOND_LOOK: lookTable(f), FAKE_MODE: "grok-hang", ASE_AGENT_TIMEOUT: "20s", ASE_SECOND_LOOK_TIMEOUT: "2s" });
  assert.equal(hung.status, 3, hung.stdout + hung.stderr);
  assert.match(hung.stdout.trim().split("\n").at(-1)!, /^RESULT: skip second look \(grok-4\.7 timed out after 2s\)$/);
  assert.equal(opencodeCalls(f).filter(call => call.cli === "opencode").length, 0);
  assert.deepEqual(f.counts(), { grok: { "kit-review": 1 } });
});

test("a Grok call that gives no answer before the timeout hands the second look to OpenCode", (t) => {
  const f = fixture(t); withOpencode(f);
  const hung = f.run(["--base", "HEAD~1", "--second-look"], { ASE_SECOND_LOOK: lookTable(f), FAKE_MODE: "grok-hang", ASE_AGENT_TIMEOUT: "3s" });
  assert.equal(hung.status, 0, hung.stdout + hung.stderr);
  assert.match(hung.stdout, /^second look: opencode\/deepseek-v4\.1-flash-free takes it \(grok-4\.7 grok unavailable: no answer within 3s\)$/m);
  assert.deepEqual(JSON.parse(readFileSync(join(f.evidence(hung.stdout), "second-look.json"), "utf8")), { kind: "code", model: opencodeModel, ok: true, branch: "feature/review" });
});

test("a missing Grok CLI or a Grok outage hands the second look to OpenCode", (t) => {
  const f = fixture(t);
  writeFileSync(join(f.dir, "bin", "opencode"), fakeOpencode); chmodSync(join(f.dir, "bin", "opencode"), 0o755);
  const table = lookTable(f);
  // Only node joins the fake bin, so no grok is found.
  const nodeBin = join(f.dir, "node-bin");
  mkdirSync(nodeBin);
  symlinkSync(process.execPath, join(nodeBin, "node"));
  const missing = f.run(["--base", "HEAD~1", "--second-look"], { ASE_SECOND_LOOK: table, PATH: `${join(f.dir, "bin")}:${nodeBin}:/usr/bin:/bin` });
  assert.equal(missing.status, 0, missing.stdout + missing.stderr);
  assert.match(missing.stdout, /^second look: opencode\/deepseek-v4\.1-flash-free takes it \(grok-4\.7 CLI missing: grok not found \(ENOENT\)\)$/m);
  assert.deepEqual(JSON.parse(readFileSync(join(f.evidence(missing.stdout), "second-look.json"), "utf8")), { kind: "code", model: opencodeModel, ok: true, branch: "feature/review" });
  writeFileSync(join(f.dir, "bin", "grok"), fake); chmodSync(join(f.dir, "bin", "grok"), 0o755);
  const down = f.run(["--base", "HEAD~1", "--second-look"], { ASE_SECOND_LOOK: table, FAKE_MODE: "outage" });
  assert.equal(down.status, 0, down.stdout + down.stderr);
  assert.match(down.stderr, /^problem: grok unavailable: 503 Service Unavailable$/m);
  assert.match(down.stdout, /^second look: opencode\/deepseek-v4\.1-flash-free takes it \(grok-4\.7 grok unavailable: 503 Service Unavailable\)$/m);
  assert.deepEqual(JSON.parse(readFileSync(join(f.evidence(down.stdout), "second-look.json"), "utf8")), { kind: "code", model: opencodeModel, ok: true, branch: "feature/review" });
  // Neither Grok run came back with a review, so neither keeps its count.
  assert.deepEqual(f.counts(), { grok: { "kit-review": 0 } });
  const traced = f.run(["--base", "HEAD~1", "--second-look"], { ASE_SECOND_LOOK: table, FAKE_MODE: "trace-503" });
  assert.equal(traced.status, 1, traced.stdout + traced.stderr);
  assert.doesNotMatch(traced.stdout, / takes it /);
  assert.doesNotMatch(traced.stderr, /grok unavailable/);
  assert.match(traced.stdout.trim().split("\n").at(-1)!, /^RESULT: fail grok failed \(1\)/);
});

test("a second look on an empty diff is skipped as nothing to review, with no call, no count and no evidence", (t) => {
  const f = fixture(t); withOpencode(f);
  const table = lookTable(f);
  for (const args of [["--second-look"], ["--second", "gpt"]]) {
    const result = f.run(["--base", "HEAD", ...args], { ASE_SECOND_LOOK: table, ASE_REVIEW_BUDGET_GROK: "1" });
    assert.equal(result.status, 3, result.stdout + result.stderr);
    assert.doesNotMatch(result.stderr, /problem:/);
    assert.ok(result.stdout.includes(`second look: skipped (nothing to review: git diff ${f.commits[2]}...HEAD is empty)`), result.stdout);
    assert.equal(result.stdout.trim().split("\n").at(-1), `RESULT: skip second look (nothing to review: git diff ${f.commits[2]}...HEAD is empty)`);
  }
  assert.equal(f.calls().length, 0);
  assert.equal(existsSync(join(f.main, ".scratch/reviews")), false);
  assert.equal(existsSync(f.ledger), false);
});

test("a second look whose reviewer crashes counts as unavailable: the next model takes it, else it is skipped, and no count is kept", { skip: insideKitPrLock }, (t) => {
  const f = fixture(t); withOpencode(f);
  const table = lookTable(f);
  const budget = { ASE_SECOND_LOOK: table, ASE_REVIEW_BUDGET_GROK: "3", FAKE_MODE: "crash" };
  const handed = f.run(["--base", "HEAD~1", "--second-look"], { ...budget, FAKE_CRASH_CLI: "grok" });
  assert.equal(handed.status, 0, handed.stdout + handed.stderr);
  assert.match(handed.stderr, /^problem: grok crashed \(exit 137, which bwrap gives for signal SIGKILL\); see /m);
  assert.match(handed.stdout, /^second look: opencode\/deepseek-v4\.1-flash-free takes it \(grok-4\.7 grok crashed \(exit 137, which bwrap gives for signal SIGKILL\); see .*\)$/m);
  assert.deepEqual(JSON.parse(readFileSync(join(f.evidence(handed.stdout), "second-look.json"), "utf8")), { kind: "code", model: opencodeModel, ok: true, branch: "feature/review" });
  // No review came back from the crashed run, so its count is given back.
  assert.deepEqual(f.counts(), { grok: { "kit-review": 0 } });
  // An exit above 128, the status a shell reports for a crash, counts the same. Inside the key lock bwrap reports a
  // killed CLI with such an exit too, so the words name the signal the number stands for (139: SIGSEGV) beside it.
  const exited = f.run(["--base", "HEAD~1", "--second-look"], { ...budget, FAKE_MODE: "crash-exit", FAKE_CRASH_CLI: "grok" });
  assert.equal(exited.status, 0, exited.stdout + exited.stderr);
  assert.match(exited.stdout, /^second look: opencode\/deepseek-v4\.1-flash-free takes it \(grok-4\.7 grok crashed \(exit 139, which bwrap gives for signal SIGSEGV\); see /m);
  assert.deepEqual(f.counts(), { grok: { "kit-review": 0 } });
  // Both crash: nothing could look, so the look is skipped, never failed.
  const skipped = f.run(["--base", "HEAD~1", "--second-look"], budget);
  assert.equal(skipped.status, 3, skipped.stdout + skipped.stderr);
  assert.match(skipped.stdout.trim().split("\n").at(-1)!, /^RESULT: skip second look \(grok-4\.7 grok crashed .*; opencode\/deepseek-v4\.1-flash-free opencode crashed .*\)$/);
  assert.doesNotMatch(skipped.stdout, /^RESULT: fail/m);
  assert.deepEqual(f.counts(), { grok: { "kit-review": 0 } });
  // The main review has no stand-in: a crash there still fails it.
  const main = f.run(["--base", "HEAD~1"], { FAKE_MODE: "crash" });
  assert.equal(main.status, 1, main.stdout + main.stderr);
  assert.match(main.stdout.trim().split("\n").at(-1)!, /^RESULT: fail claude crashed \(exit 137, which bwrap gives for signal SIGKILL\)/);
});

test("a crash on a later call, after the first call used the review, is a failed second look, not a handover", (t) => {
  const f = fixture(t); withOpencode(f);
  const result = f.run(["--base", "HEAD~1", "--second-look"], { ASE_SECOND_LOOK: lookTable(f), ASE_REVIEW_BUDGET_GROK: "3", FAKE_MODE: "retry-crash", FAKE_CRASH_CLI: "grok" });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout.trim().split("\n").at(-1)!, /^RESULT: fail /);
  assert.doesNotMatch(result.stdout, /takes it/);
  assert.doesNotMatch(result.stdout, /^RESULT: skip/m);
  // The first call reached the model and spent the count, so the crash gives nothing back.
  assert.deepEqual(f.counts(), { grok: { "kit-review": 1 } });
});

test("kit review --second-look --pr posts the second look's outcome and model", (t) => {
  const f = fixture(t); withOpencode(f);
  const result = f.run(["--base", "HEAD~1", "--second-look", "--pr", "7"], { ASE_SECOND_LOOK: lookTable(f) });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const posted = JSON.parse(readFileSync(f.ghFile, "utf8"));
  assert.deepEqual(posted.args.slice(0, 3), ["pr", "comment", "7"]);
  assert.ok(posted.body.startsWith("Second look: complete\nModel: grok-4.7\n"), posted.body);
});

test("a second look that fails before its CLI starts is a failed review, not a handover or a skip", (t) => {
  const f = fixture(t); withOpencode(f);
  const result = f.run(["--base", "HEAD~1", "--ticket", "docs/missing.md", "--second-look"], { ASE_SECOND_LOOK: lookTable(f) });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.doesNotMatch(result.stdout, / takes it |^RESULT: skip /m);
  assert.match(result.stdout.trim().split("\n").at(-1)!, /^RESULT: fail .*missing\.md.* evidence none$/);
  assert.deepEqual(f.calls(), []);
});

test("ticket files leave the second look's kind alone unless nothing else changed", (t) => {
  for (const [files, ticket, kind, path] of [
    [["src/x.ts", "docs/wayfinder/m/build/tickets/01-x.md"], undefined, "code", "src/x.ts"],
    [["src/x.ts", "docs/notes/01-x.md"], "docs/notes/01-x.md", "code", "src/x.ts"],
    [["docs/wayfinder/m/build/tickets/01-x.md"], undefined, "dx", "docs/wayfinder/m/build/tickets/01-x.md"],
  ] as const) {
    const f = fixture(t); withOpencode(f);
    const table = lookTable(f);
    commitFiles(f, [...files]);
    const result = f.run(["--commit", "HEAD", ...(ticket ? ["--ticket", ticket] : []), "--second-look"], { ASE_SECOND_LOOK: table });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, new RegExp(`^second look: ${kind} \\(${path.replaceAll(".", "\\.")}\\) `, "m"), files.join(" "));
  }
});

test("the review brief names the skills map's UI review skills for a ticket touching UI, and none otherwise", (t) => {
  const f = fixture(t);
  const ui = "---\ntitle: A colour menu\n---\n\n## Files\n\n- `src/ui/menu.css`\n\n## Done when\n\n- done\n";
  const brief = reviewBrief("ticket.md", ui, "HEAD^", f.root);
  assert.match(brief, /^Skills for this UI change \(house rules beat skill advice\):$/m);
  for (const name of ["emil-ui-review", "emil-unslop-design", "break-ui"]) assert.match(brief, new RegExp(`^- /${name} — `, "m"));
  assert.doesNotMatch(brief, /good-css/);
  assert.doesNotMatch(reviewBrief("ticket.md", ui, "HEAD^", f.root, [], false), /Skills for this UI change/);
  assert.doesNotMatch(reviewBrief("ticket.md", "## Files\n\n- `kit.d/go`\n", "HEAD^", f.root), /Skills for/);
  // A second look on Grok or OpenCode gets the kit's own lines, never a skill it cannot load.
  const second = reviewBrief("ticket.md", ui, "HEAD^", f.root, [], true, "grok-4.7");
  assert.match(second, /^- UI review: /m);
  assert.doesNotMatch(second, /\/emil-ui-review|\$emil-ui-review/);
});

test("a review without a ticket takes skills from the changed files and keeps the no-ticket spec axis", (t) => {
  const f = fixture(t);
  const brief = reviewBrief("", "", "HEAD^", f.root, [], true, "claude-opus-5-5", "## Files\n- `src/ui/menu.css`\n- `docs/map/spec.md`\n");
  assert.match(brief, /^Spec axis: no ticket supplied/m);
  assert.match(brief, /^- \/emil-ui-review — /m);
});

test("review loop: round 1 is a full review with ids; a later review of changed code gets the open ids and the diff since, and its marks make the ledger", async (t) => {
  const f = fixture(t);
  const loop = await import("../review-loop.mjs");
  const records = await import("../review-records.mjs");
  const first = f.run([], { FAKE_REPORT: "REVIEW_STATUS: complete\nDefects:\n- file.txt:1 — P1 fault: the save drops the second write.\nValidation gaps: none.\n", ASE_REVIEW_MODEL: "claude-opus-5-5" });
  assert.equal(first.status, 0, first.stderr);
  const firstEvidence = f.evidence(first.stdout);
  assert.ok(!f.calls().at(-1)!.input.includes("Review loop: round"), "round 1 is a full review with no loop section");
  const firstRecord = JSON.parse(readFileSync(join(firstEvidence, "findings.json"), "utf8"));
  assert.equal(firstRecord.round, 1);
  assert.deepEqual(firstRecord.findings.map((item: { id: string }) => item.id), ["R1-1"]);
  // The builder fixes it: a new commit; the next review answers the first.
  const reviewedHead = f.commits[2];
  writeFileSync(join(f.root, "file.txt"), "fixed\n");
  f.git("add", "file.txt"); f.git("commit", "-m", "fix the second write");
  const second = f.run([], { FAKE_REPORT: "REVIEW_STATUS: complete\nPrevious findings:\n- R1-1: resolved\n\nDefects: none\nValidation gaps: none.\n", ASE_REVIEW_MODEL: "claude-opus-5-5" });
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, /^review loop: round 2, answering \S+ \(1 open findings\)$/m);
  const brief = f.calls().at(-1)!.input;
  assert.match(brief, /^## Review loop: review round 2, after 1 fix round \(at most 3 fix rounds\)$/m);
  assert.ok(brief.includes(`Review only the code changed since ${reviewedHead}`), "only the code changed since the last reviewed head");
  assert.ok(f.calls().at(-1)!.input.includes("Changes since the last review (git diff " + reviewedHead), "the runner prepared the changes since the last review as a file");
  assert.match(brief, /- R1-1 \(P1 fault\): file\.txt:1 — P1 fault: the save drops the second write\./);
  const secondEvidence = f.evidence(second.stdout);
  const secondRecord = JSON.parse(readFileSync(join(secondEvidence, "findings.json"), "utf8"));
  assert.equal(secondRecord.round, 2);
  assert.equal(secondRecord.previous, firstEvidence.split("/").at(-1));
  assert.deepEqual(loop.ledgerRows(records.reviewChain(secondEvidence)), [{ id: "R1-1", severity: "blocker", outcome: "resolved" }]);
  // A review that found nothing leaves nothing to answer: the next review is a fresh round 1.
  writeFileSync(join(f.root, "file.txt"), "again\n");
  f.git("add", "file.txt"); f.git("commit", "-m", "another change");
  const third = f.run([], { FAKE_REPORT: "REVIEW_STATUS: complete\nDefects: none\nValidation gaps: none.\n", ASE_REVIEW_MODEL: "claude-opus-5-5" });
  assert.equal(third.status, 0, third.stderr);
  // After a review that found nothing no ids carry over (no loop section), but the rounds still link, so the PR line and ledger keep every round.
  assert.ok(!f.calls().at(-1)!.input.includes("Review loop: review round"));
  assert.ok(f.calls().at(-1)!.input.includes("## Review loop rules for the reviewer"), "every round carries the reviewer's rules");
  const thirdRecord = JSON.parse(readFileSync(join(f.evidence(third.stdout), "findings.json"), "utf8"));
  assert.equal(thirdRecord.round, 3);
  assert.equal(thirdRecord.previous, secondEvidence.split("/").at(-1));
  assert.equal(records.reviewChain(f.evidence(third.stdout)).length, 3);
  // Round 1 is told the rules too.
  assert.ok(first.stdout && f.calls()[0].input.includes("start no subagents"));
});

test("review loop: a later review that leaves an earlier id out is incomplete and fails; a moved base and a same-head review still make round 2", async (t) => {
  const f = fixture(t);
  const first = f.run([], { FAKE_REPORT: "REVIEW_STATUS: complete\nDefects:\n- file.txt:1 — P1 fault: the save drops the second write.\nValidation gaps: none.\n", ASE_REVIEW_MODEL: "claude-opus-5-5" });
  assert.equal(first.status, 0, first.stderr);
  const firstEvidence = f.evidence(first.stdout);
  // Another change lands on the base meanwhile: origin/dev moves forward, and the builder commits a fix.
  f.git("update-ref", "refs/remotes/origin/dev", f.commits[1]);
  writeFileSync(join(f.root, "file.txt"), "fixed\n");
  f.git("add", "file.txt"); f.git("commit", "-m", "fix");
  const left = f.run([], { FAKE_REPORT: "REVIEW_STATUS: complete\nDefects: none\nValidation gaps: none.\n", ASE_REVIEW_MODEL: "claude-opus-5-5" });
  assert.notEqual(left.status, 0, left.stdout);
  assert.match(left.stderr, /^problem: the review left out R1-1: every earlier finding must be marked resolved or still open$/m);
  // Its evidence says so, so kit pr never reuses it and the next round never answers it.
  assert.equal(JSON.parse(readFileSync(join(/ evidence (\S+)$/m.exec(left.stdout)![1], "findings.json"), "utf8")).incomplete, true);
  const failed = f.run([], { FAKE_REPORT: "REVIEW_STATUS: complete\nDefects: none\nValidation gaps: none.\n", ASE_REVIEW_MODEL: "claude-opus-5-5" });
  assert.notEqual(failed.status, 0);
  // The incomplete reviews saved no round: the next one still answers the first, although the base moved.
  const second = f.run([], { FAKE_REPORT: "REVIEW_STATUS: complete\nPrevious findings:\nR1-1: still open (P1): still drops\n\nDefects: none\nValidation gaps: none.\n", ASE_REVIEW_MODEL: "claude-opus-5-5" });
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, /^review loop: round 2, answering /m);
  const secondRecord = JSON.parse(readFileSync(join(f.evidence(second.stdout), "findings.json"), "utf8"));
  assert.equal(secondRecord.round, 2); assert.equal(secondRecord.previous, firstEvidence.split("/").at(-1));
  assert.equal(secondRecord.findings[0].group, "Previous findings");
  // The "still open" mark keeps the original finding's text, so a later round and the fix builder still read what it was about.
  assert.match(secondRecord.findings[0].text, /^R1-1 still open: still drops \(original finding: .*the save drops the second write\./);
  // The builder declined a finding in this round (kit fix saves it on the review's record): a same-head rerun lists it in its brief.
  const secondFile = join(f.evidence(second.stdout), "findings.json");
  writeFileSync(secondFile, JSON.stringify({ ...secondRecord, declined: [{ text: "file.txt:1 — P2 style: rename it", reason: "the spec keeps the name", round: 1 }] }));
  // A review of the same head (the builder declined everything: no commit) is the next round, with its own ids.
  const same = f.run([], { FAKE_REPORT: "REVIEW_STATUS: complete\nPrevious findings:\nR2-1: resolved\n\nDefects: none\nValidation gaps: none.\n", ASE_REVIEW_MODEL: "claude-opus-5-5" });
  assert.equal(same.status, 0, same.stderr);
  assert.match(same.stdout, /^review loop: round 3, answering /m);
  assert.match(f.calls().at(-1)!.input, /review round 3, after 2 fix rounds/);
  assert.match(f.calls().at(-1)!.input, /No commit came after the last review/);
  assert.match(f.calls().at(-1)!.input, /Declined by the builder \(with reasons\):\n- file\.txt:1 — P2 style: rename it — reason: the spec keeps the name/);
  assert.match(f.calls().at(-1)!.input, /its declined findings and their reasons are listed below/);
});

const oneFinding = "REVIEW_STATUS: complete\nDefects:\n- file.txt:1 — P1 fault: the save drops the second write.\nValidation gaps: none.\n";
const resolved = "REVIEW_STATUS: complete\nPrevious findings:\n- R1-1: resolved\n\nDefects: none\nValidation gaps: none.\n";

test("review loop: after a merge from the base, the 'changes since' file holds the branch's own commits and nothing that landed on the base", t => {
  const f = fixture(t);
  assert.equal(f.run([], { FAKE_REPORT: oneFinding, ASE_REVIEW_MODEL: "claude-opus-5-5" }).status, 0);
  // Another change lands on the base; the builder merges it in and commits the fix.
  f.git("switch", "-q", "-c", "side", f.commits[0]);
  writeFileSync(join(f.root, "landed.txt"), "landed on the base\n"); f.git("add", "landed.txt"); f.git("commit", "-q", "-m", "landed on the base");
  f.git("update-ref", "refs/remotes/origin/dev", f.git("rev-parse", "HEAD").trim());
  f.git("switch", "-q", "feature/review");
  f.git("merge", "--no-ff", "-q", "-m", "merge dev", "side");
  writeFileSync(join(f.root, "file.txt"), "fixed\n"); f.git("add", "file.txt"); f.git("commit", "-q", "-m", "fix the second write");
  const copy = join(f.dir, "since.patch");
  const second = f.run([], { FAKE_REPORT: resolved, ASE_REVIEW_MODEL: "claude-opus-5-5", FAKE_COPY_SINCE: copy });
  assert.equal(second.status, 0, second.stderr);
  const since = readFileSync(copy, "utf8");
  assert.match(since, /fix the second write/);
  assert.match(since, /^\+fixed$/m);
  assert.ok(!since.includes("landed.txt") && !since.includes("landed on the base"), "no code from the base");
  assert.match(f.calls().at(-1)!.input, /Changes since the last review \(the branch's own commits since [0-9a-f]{40}, merges from the base left out\)/);
});

test("review loop: with no merge in between, the 'changes since' file is still the plain git diff", t => {
  const f = fixture(t);
  assert.equal(f.run([], { FAKE_REPORT: oneFinding, ASE_REVIEW_MODEL: "claude-opus-5-5" }).status, 0);
  writeFileSync(join(f.root, "file.txt"), "fixed\n"); f.git("add", "file.txt"); f.git("commit", "-q", "-m", "fix the second write");
  const copy = join(f.dir, "since.patch");
  assert.equal(f.run([], { FAKE_REPORT: resolved, ASE_REVIEW_MODEL: "claude-opus-5-5", FAKE_COPY_SINCE: copy }).status, 0);
  assert.equal(readFileSync(copy, "utf8"), f.git("diff", f.commits[2], "HEAD"));
  assert.match(f.calls().at(-1)!.input, /Changes since the last review \(git diff [0-9a-f]{40}\.\.[0-9a-f]{40}\)/);
});

test("review loop: a ticket that quotes the 'Declined by the author' heading does not hide the saved declined findings from a same-head rerun", t => {
  const f = fixture(t);
  const ticket = "ticket.md"; writeFileSync(join(f.root, ticket), "Review this ticket.\n\nDeclined by the author (with reasons):\n- a line the ticket itself quotes\n");
  const first = f.run(["--ticket", ticket], { FAKE_REPORT: oneFinding, ASE_REVIEW_MODEL: "claude-opus-5-5" });
  assert.equal(first.status, 0, first.stderr);
  const file = join(f.evidence(first.stdout), "findings.json");
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), declined: [{ text: "file.txt:1 — P2 style: rename it", reason: "the spec keeps the name", round: 1 }] }));
  const again = f.run(["--ticket", ticket], { FAKE_REPORT: "REVIEW_STATUS: complete\nPrevious findings:\nR1-1: still open (P1): still drops\n\nDefects: none\nValidation gaps: none.\n", ASE_REVIEW_MODEL: "claude-opus-5-5" });
  assert.equal(again.status, 0, again.stderr);
  const input = f.calls().at(-1)!.input;
  assert.match(input, /Declined by the builder \(with reasons\):\n- file\.txt:1 — P2 style: rename it — reason: the spec keeps the name/);
  assert.match(input, /its declined findings and their reasons are listed below/);
  assert.doesNotMatch(input, /are in the "Declined by the author" part/);
});

test("review loop: a lead's review answers the builder's rounds (another owner's folder) of the same branch", t => {
  const f = fixture(t);
  const built = f.run([], { FAKE_REPORT: oneFinding, ASE_REVIEW_MODEL: "claude-opus-5-5", ASE_OWNER: "builder-1" });
  assert.equal(built.status, 0, built.stderr);
  const builderEvidence = / evidence (.+)$/m.exec(built.stdout)![1];
  writeFileSync(join(f.root, "file.txt"), "fixed\n"); f.git("add", "file.txt"); f.git("commit", "-q", "-m", "fix");
  const lead = f.run([], { FAKE_REPORT: resolved, ASE_REVIEW_MODEL: "claude-opus-5-5", ASE_OWNER: "fleet-lead" });
  assert.equal(lead.status, 0, lead.stderr);
  assert.match(lead.stdout, /^review loop: round 2, answering \.\.\/builder-1\/\S+ \(1 open findings\)$/m);
  const record = JSON.parse(readFileSync(join(/ evidence (.+)$/m.exec(lead.stdout)![1], "findings.json"), "utf8"));
  assert.equal(record.round, 2);
  assert.equal(record.previous, `../builder-1/${builderEvidence.split("/").at(-1)}`);
});

test("review loop: a re-cut release after dev changed is a later round on what dev changed and on the merge itself (TOOLS-310)", t => {
  const f = fixture(t);
  // main has a hotfix on the line dev edits; kit pr's cut is dev with origin/main merged in, the conflict resolved in the merge.
  f.git("switch", "-q", "-c", "main", f.commits[0]);
  writeFileSync(join(f.root, "file.txt"), "hotfix\n"); f.git("commit", "-q", "-am", "hotfix on main");
  f.git("update-ref", "refs/remotes/origin/main", f.git("rev-parse", "HEAD").trim());
  const cut = (resolution: string) => {
    f.git("switch", "-q", "-C", "release/cut", "feature/review");
    spawnSync("git", ["-C", f.root, "merge", "-q", "--no-edit", "origin/main"], { encoding: "utf8" });
    writeFileSync(join(f.root, "file.txt"), `${resolution}\n`); f.git("add", "file.txt");
    f.git("commit", "-q", "-m", "Merge origin/main into the release cut");
    return f.git("rev-parse", "HEAD").trim();
  };
  const first = cut("resolved once");
  assert.equal(f.run(["--base", "origin/main"], { FAKE_REPORT: oneFinding, ASE_REVIEW_MODEL: "claude-opus-5-5" }).status, 0);
  // dev takes another change; the re-cut makes a new merge commit whose resolution differs too.
  f.git("switch", "-q", "feature/review");
  writeFileSync(join(f.root, "other.txt"), "landed on dev later\n"); f.git("add", "other.txt"); f.git("commit", "-q", "-m", "landed on dev later");
  const second = cut("resolved twice");
  const copy = join(f.dir, "since.patch");
  const run = f.run(["--base", "origin/main"], { FAKE_REPORT: resolved, ASE_REVIEW_MODEL: "claude-opus-5-5", FAKE_COPY_SINCE: copy });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^review loop: round 2, answering /m);
  const since = readFileSync(copy, "utf8");
  assert.equal(since, f.git("diff", first, second));
  assert.match(since, /^\+landed on dev later$/m, "what dev changed since the reviewed cut");
  assert.match(since, /^\+resolved twice$/m, "the merge itself");
  assert.match(f.calls().at(-1)!.input, new RegExp(`Changes since the last review \\(the earlier release cut ${first} to this one, git diff: what dev changed since then and the merge itself\\)`));
});

test("standalone review comments give only the outcome, model and counts for both looks", t => {
  const stale = fixture(t);
  const moved = stale.run(["--base", "HEAD^", "--pr", "7"], { FAKE_STALE_REFS: "LOCAL_ONLY_672" });
  assert.equal(moved.status, 1, moved.stdout + moved.stderr);
  assert.equal(existsSync(stale.ghFile), false);
  const unreadable = fixture(t);
  const bad = unreadable.run(["--base", "HEAD^", "--pr", "7"], { FAKE_REPORT: "REVIEW_STATUS: complete\nLOCAL_ONLY_672\n" });
  assert.equal(bad.status, 0, bad.stdout + bad.stderr);
  assert.equal(JSON.parse(readFileSync(unreadable.ghFile, "utf8")).body, "Review: unreadable\nModel: claude-opus-5-5\nfindings unreadable\n");
  for (const visibility of ["PRIVATE", "PUBLIC", "UNKNOWN"]) for (const second of [false, true]) {
    const f = fixture(t), report = "REVIEW_STATUS: complete\nDefects:\n- Spec: file.txt:1 P1 fault: private-detail.\n";
    const result = f.run(["--base", "HEAD^", "--pr", "7", ...(second ? ["--second-look"] : [])],
      { FAKE_VISIBILITY: visibility, FAKE_REPORT: report });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const calls = readFileSync(f.ghFile + ".args", "utf8").trim().split("\n").map(line => JSON.parse(line) as string[]);
    assert.ok(calls.some(args => args[1] === "comment"));
    assert.ok(!calls.some(args => args[0] === "repo" || args.some(arg => /\bvisibility\b/i.test(arg))));
    const posted = JSON.parse(readFileSync(f.ghFile, "utf8"));
    assert.match(posted.body, new RegExp(`^${second ? "Second look" : "Review"}: complete\\nModel: [^\\n]+\\nfindings 1: fault 1; P1 1\\n$`));
    assert.match(readFileSync(join(f.evidence(result.stdout), "result.md"), "utf8"), /private-detail/);
  }
});

test("a review with a generic ticket follows the branch card outside a map", t => {
  const f = fixture(t);
  f.git("checkout", "-qb", "chore/sweep-paths-tools-646");
  writeFileSync(join(f.root, "brief.md"), "A generic brief\n");
  const result = f.run(["--base", "HEAD^", "--ticket", "brief.md"]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const board = join(f.main, ".scratch/scoreboard");
  assert.deepEqual(readdirSync(board), ["TOOLS-646"]);
  f.git("checkout", "-qb", "fix/unrelated");
  const other = f.run(["--base", "HEAD^", "--ticket", "brief.md"]);
  assert.equal(other.status, 0, other.stdout + other.stderr);
  const untracked = join(board, "_untracked/brief.json"), before = readFileSync(untracked, "utf8");
  f.git("checkout", "-qb", "build/TOOLS-700-x");
  const next = f.run(["--base", "HEAD^", "--ticket", "brief.md"]);
  assert.equal(next.status, 0, next.stdout + next.stderr);
  assert.equal(readFileSync(untracked, "utf8"), before);
  for (const [folder, run] of [["TOOLS-646", result], ["_untracked", other], ["TOOLS-700", next]] as const) {
    const record = JSON.parse(readFileSync(join(board, folder, "brief.json"), "utf8"));
    assert.deepEqual(record.reviews.map((review: { dir: string }) => review.dir), [f.evidence(run.stdout)]);
  }
});
