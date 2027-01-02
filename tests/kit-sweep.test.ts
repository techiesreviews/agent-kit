import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
// @ts-expect-error The agent helpers are plain JavaScript without declarations.
import { isoWeek } from "../review-budget.mjs";
import { kitEnv } from "./support/kit-env.ts";

const script = resolve("kit.d/sweep"), kit = resolve("kit");
// Node loads this extensionless executable as ESM; a URL keeps tsx from resolving it as TS.
type Counts = { px: number; radii: number; shadows: number; timings: number };
type Sweep = {
  bundleLimit: number;
  parseArgs(args: string[]): { since: string };
  handTyped(text: string): Counts;
  unitOutcomes(log: string): [string, string[]][];
  specOutcomes(report: unknown): [string, string[]][];
  flippedTests(runs: { worktree: string; path: string; time: number; outcomes: [string, string[]][] }[]): { name: string; times: number; worktrees: Set<string> }[];
  codeSections(now: Map<string, string>, then: Map<string, string>, sharedFile: string | null): Section[];
  sweepPaths(value: unknown): { paths: string[]; problem: string | null };
  cssText(file: string, text: string): string | null;
  reviewSection(main: string, start: Date, boards?: { own?: string; keys?: string[] }): Section;
  correctionsSection(root: string, then: string, head: string, maps: string | null): Section;
  staleDebtSection(root: string, now: number, techDebt: string | null): Section;
  grokSection(env: NodeJS.ProcessEnv, now: number, main: string | null, project: string | null): Section;
  flakySection(env: NodeJS.ProcessEnv, now: number, project: string | null): Section | null;
  runDoctor(root: string, env: NodeJS.ProcessEnv, seconds?: number): { status: number | null; output: string; error?: string };
  doctorProblem(run: { status: number | null; output: string; error?: string }): string;
  kitProblemsSection(env: NodeJS.ProcessEnv, own: { project: string; root: string } | null,
    doctor?: (root: string, env: NodeJS.ProcessEnv) => { status: number | null; output: string; error?: string }): Section | null;
};
type Section = { title: string; priority: number; lines: string[] };
const sweep: Sweep = await import(pathToFileURL(script).href);

const day = 86_400_000;
const pad = (number: number) => String(number).padStart(2, "0");
const localDate = (date: Date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
const stamp = (time: number) => new Date(time).toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");

function write(path: string, text: string, time?: number) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  if (time !== undefined) utimesSync(path, new Date(time), new Date(time));
}

function commit(repo: string, time: number, message: string) {
  const date = new Date(time).toISOString();
  const env = { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date };
  execFileSync("git", ["-C", repo, "add", "-A"], { env });
  execFileSync("git", ["-C", repo, "commit", "-q", "-m", message], { env });
}

function repository(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "kit-sweep-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, "repo");
  mkdirSync(repo);
  execFileSync("git", ["-C", repo, "init", "-q", "-b", "dev"]);
  execFileSync("git", ["-C", repo, "config", "user.email", "sweep@example.test"]);
  execFileSync("git", ["-C", repo, "config", "user.name", "Sweep"]);
  write(join(repo, ".gitignore"), ".scratch/\n");
  write(join(repo, "scripts/agents/kit.json"), JSON.stringify({ project: "kit-sweep", branches: { land: "dev" },
    maps: "docs/wayfinder", sharedFile: "src/main.ts", techDebt: "docs/work/tech-debt/issues" }));
  return { dir, repo };
}

// The machine ledger lives under XDG_STATE_HOME; by default each repository's own temp folder holds it.
function run(repo: string, args: string[] = [], root = repo, env: NodeJS.ProcessEnv = {}) {
  return spawnSync("bash", [kit, "sweep", ...args], { cwd: root, encoding: "utf8", timeout: 20_000,
    env: { ...kitEnv(), KIT_ROOT: root, KIT_MAIN_ROOT: repo, ASE_SKIP_DOCTOR: "1", XDG_STATE_HOME: join(dirname(repo), "state"), ASE_REVIEW_BUDGET_GROK: "", ...env } });
}

const bundleOf = (output: string) => {
  const path = /^RESULT: ok sweep bundle (.+)$/m.exec(output)?.[1];
  assert.ok(path, output);
  return { path, text: readFileSync(path, "utf8") };
};
const section = (bundle: string, title: string) => {
  const start = bundle.indexOf(`\n## ${title}\n`);
  assert.ok(start >= 0, `missing section ${title}:\n${bundle}`);
  return bundle.slice(start + title.length + 5).split("\n## ")[0].trim().split("\n");
};

const flipNote = "- A removed worktree takes its runs with it, so a low count does not prove steady tests; unit tests are matched by name only.";
const firstCss = ".a {\n  padding: 4px 8px;\n  border-radius: 6px;\n  box-shadow: 0 1px 2px #000;\n  transition: opacity 120ms;\n}\n";
const secondCss = firstCss.replace("}\n", "  margin: 2px;\n  border-radius: var(--r);\n  box-shadow: var(--s);\n  border-top-left-radius: 50%;\n  text-shadow: none;\n  /* padding: 9px; */\n}\n");
const lines = (count: number) => Array.from({ length: count }, (_, index) => `export const line${index} = ${index};`).join("\n") + "\n";
const report = (tests: [string, string][]) => JSON.stringify({ suites: [{ title: "native-save/x.spec.ts", file: "native-save/x.spec.ts",
  specs: tests.map(([title, status]) => ({ title, file: "native-save/x.spec.ts", tests: [{ status }] })) }] });

test("each number in the bundle comes from the fixture repo, logs, records and feedback", (t) => {
  const { dir, repo } = repository(t);
  const now = Date.now();
  write(join(repo, "docs/work/tech-debt/issues/01-old.md"), "---\ntitle: Old debt\nstatus: needs-triage\nassignee:\nblocked_by: []\n---\n");
  write(join(repo, "docs/work/tech-debt/issues/02-done.md"), "---\ntitle: Done debt\nstatus: closed\nassignee:\nblocked_by: []\n---\n");
  commit(repo, now - 40 * day, "debt");
  write(join(repo, "src/main.ts"), lines(3));
  write(join(repo, "src/big.ts"), lines(10));
  write(join(repo, "src/a.css"), firstCss);
  // Shell scripts count; data files and binary blobs do not.
  write(join(repo, "scripts/x.sh"), "#!/usr/bin/env bash\n".repeat(6));
  write(join(repo, "scripts/data.json"), "{}\n".repeat(50));
  write(join(repo, "scripts/blob"), "a\0b\n".repeat(50));
  commit(repo, now - 10 * day, "code");
  // Corrections count by the commit that adds them, not the date they carry.
  const [d0, d1, d3, d8, d9] = [0, 1, 3, 8, 9].map(days => localDate(new Date(now - days * day)));
  const feedback = join(repo, "docs/wayfinder/demo/build/feedback.md");
  const log = (...entries: string[]) => write(feedback, ["# Feedback: demo", "", "## Feedback", "", ...entries, ""].join("\n"));
  const lastWeek = (fix: string) => `- ${d8} · workflow · Last week · after release: no · fix: ${fix}`;
  log(lastWeek("open"));
  // At noon of its day, so a run just after midnight still has it inside a window that starts at d8's midnight.
  commit(repo, Date.parse(`${d8}T12:00:00`), "last week's feedback");
  // Added this week: a line dated last week that landed late, and last week's line with its fix filled in.
  log(`- ${d1} · fault · Save lost a page · after release: yes · fix: open`, `- ${d3} · too-much · Too many hints · after release: no · fix: PR #4`,
    `- ${d9} · felt-wrong · Landed late · after release: no · fix: open`, lastWeek("PR #5"));
  write(join(repo, "src/main.ts"), lines(5));
  write(join(repo, "src/new.ts"), lines(4));
  write(join(repo, "src/a.css"), secondCss);
  write(join(repo, "scripts/agents/kit.d/foo"), "#!/usr/bin/env node\n".repeat(7));
  write(join(repo, "docs/work/tech-debt/issues/03-fresh.md"), "---\ntitle: Fresh debt\nstatus: ready-for-agent\nassignee:\nblocked_by: []\n---\n");
  commit(repo, now - day, "grow");

  // kit pr runs: two in the window here, one before it, three in a second worktree.
  const w2 = join(dir, "w2");
  execFileSync("git", ["-C", repo, "worktree", "add", "-q", "-b", "other", w2]);
  const prRun = (root: string, name: string, time: number, unit: string, specs?: [string, [string, string][]]) => {
    write(join(root, ".scratch/pr", name, "unit.log"), unit, time);
    if (!specs) return;
    write(join(root, ".scratch/kit-specs", specs[0], "0-default.json"), report(specs[1]));
    write(join(root, ".scratch/pr", name, "specs.log"), `owner: x\nlog: ${join(root, ".scratch/kit-specs", specs[0], "0-default.log")}\n`, time);
  };
  prRun(repo, "c", now - 20 * day, "✖ old (1ms)\n");
  prRun(repo, "a", now - 2 * day, "✖ adds one (1.5ms)\n✔ keeps two (2ms)\nℹ tests 2\n✖ failing tests:\n\n✖ adds one (1.5ms)\n",
    ["run-a", [["saves", "unexpected"], ["loads", "flaky"]]]);
  write(join(repo, ".scratch/unit/b.log"), "✔ adds one (1ms)\n✔ keeps two (1ms)\n✔ old (1ms)\n");
  prRun(repo, "b", now - day, "pass 3, fail 0\nlog: .scratch/unit/b.log\n", ["run-b", [["saves", "expected"]]]);
  // TAP, as npm test writes to a pipe on older Node: a skipped test neither passes nor fails.
  prRun(repo, "t1", now - 2 * day, "TAP version 13\n# Subtest: tap one\nnot ok 1 - tap one\nok 2 - tap skipped # SKIP\n");
  prRun(repo, "t2", now - day, "TAP version 13\nok 1 - tap one\nnot ok 2 - tap skipped # SKIP\n");
  prRun(w2, "e", now - 3 * day, "✖ keeps two (1ms)\n");
  prRun(w2, "f", now - 2 * day, "✖ shared (1ms)\n");
  prRun(w2, "g", now - day, "  ✔ shared (1ms)\n");
  write(join(repo, "tests/known-failures.json"), JSON.stringify([{ spec: "native-save/x.spec.ts", title: "loads", status: "flaky", reason: "slow CI" }]));

  // Scoreboard: a review in the window, one before it, and one found by its record's phase end.
  const counts = (kind: Record<string, number>, severity: Record<string, number>) => ({
    kind: { fault: 0, ticket: 0, race: 0, style: 0, unsorted: 0, gap: 0, ...kind }, severity: { P0: 0, P1: 0, P2: 0, P3: 0, none: 0, gap: 0, ...severity } });
  const records = join(repo, ".scratch/scoreboard/demo");
  write(join(records, "01-a.json"), JSON.stringify({ reviews: [
    { dir: join(repo, ".scratch/reviews/demo-01", stamp(now - 2 * day)), counts: counts({ fault: 2, ticket: 1 }, { P2: 2, P3: 1 }), declined: [{ text: "x", reason: "y" }] },
    { dir: join(repo, ".scratch/reviews/demo-01", stamp(now - 20 * day)), counts: counts({ race: 9 }, { P1: 9 }), declined: [] }] }));
  write(join(records, "02-b.json"), JSON.stringify({ reviews: [{ dir: join(repo, ".scratch/reviews/demo-02", stamp(now - 9 * day)), counts: counts({ gap: 4 }, {}) }] }));
  write(join(records, "03-c.json"), JSON.stringify({ phases: [{ name: "review", start: new Date(now - day - 60_000).toISOString(), end: new Date(now - day).toISOString() }],
    reviews: [{ dir: join(repo, "reviews/plain"), counts: counts({ style: 1 }, { P3: 1 }) }] }));

  // Not committed yet: next week's sweep counts it once it lands.
  writeFileSync(feedback, readFileSync(feedback, "utf8").replace("## Feedback\n\n", `## Feedback\n\n- ${d0} · workflow · Not committed · after release: no · fix: open\n`));

  const before = Date.now(), result = run(repo), after = Date.now();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const { path, text } = bundleOf(result.stdout);
  // The sweep dates its bundle by its own clock, read during the run.
  assert.ok([before, after].some(time => path === join(repo, ".scratch/sweep", localDate(new Date(time)), "bundle.md")), path);
  assert.match(result.stdout, /^## Lex's corrections \(\d+ bytes\)$/m);
  assert.deepEqual(section(text, "src/main.ts"), ["- 5 lines (+2)"]);
  assert.deepEqual(section(text, "Biggest source files"), ["- src/a.css: 12 lines (+6)", "- src/big.ts: 10 lines (0)",
    "- scripts/agents/kit.d/foo: 7 lines (+7)", "- scripts/x.sh: 6 lines (0)", "- src/main.ts: 5 lines (+2)", "- src/new.ts: 4 lines (+4)"]);
  assert.deepEqual(section(text, "Biggest growth"), ["- scripts/agents/kit.d/foo: +7 to 7 lines", "- src/a.css: +6 to 12 lines", "- src/new.ts: +4 to 4 lines", "- src/main.ts: +2 to 5 lines"]);
  assert.deepEqual(section(text, "Hand-typed values in CSS files and HTML <style> blocks"), ["- raw px spacing: 3 (+1)", "- raw radii: 2 (+1)", "- bespoke shadows: 1 (0)",
    "- hand-timed transitions: 1 (0)", "", "Files with the most (px, radii, shadows, timings; change):", "- src/a.css: 3, 2, 1, 1; +2"]);
  assert.deepEqual(section(text, "Tests that failed then passed in kit pr runs"), ["- 7 kit pr runs read from 2 live worktrees, 5 tests flipped", flipNote,
    "- native-save/x.spec.ts › loads: 1× in repo", "- native-save/x.spec.ts › saves: 1× in repo", "- unit › adds one: 1× in repo", "- unit › shared: 1× in w2", "- unit › tap one: 1× in repo"]);
  assert.deepEqual(section(text, "Known failures (tests/known-failures.json)"), ["- native-save/x.spec.ts › loads · flaky · slow CI"]);
  assert.deepEqual(section(text, "Review findings by kind"), ["- 2 reviews of 2 pieces, 1 findings declined", "- by kind: fault 2, ticket 1, style 1",
    "- by severity: P2 2, P3 2", "- demo/01-a: fault 2, ticket 1 (1 review)", "- demo/03-c: style 1 (1 review)"]);
  const corrections = (...extra: string[]) => [`- ${d1} · fault · Save lost a page · demo · after release: yes · fix: open`,
    `- ${d3} · too-much · Too many hints · demo · after release: no · fix: PR #4`, ...extra, `- ${d9} · felt-wrong · Landed late · demo · after release: no · fix: open`];
  assert.deepEqual(section(text, "Lex's corrections"), ["- 3 corrections committed in the window; by kind: fault 1, too-much 1, felt-wrong 1", ...corrections()]);
  assert.deepEqual(section(text, "Tech-debt issues untouched 30+ days"), ["- 01-old.md: Old debt · needs-triage · untouched 40 days"]);
  assert.equal(execFileSync("git", ["-C", repo, "status", "--porcelain", "--untracked-files=no"], { encoding: "utf8" }), " M docs/wayfinder/demo/build/feedback.md\n",
    "the sweep changes nothing tracked beyond the fixture's own uncommitted line");

  // A worktree folder deleted without git worktree remove is still listed by git, but it is not live; its runs are gone.
  rmSync(w2, { recursive: true, force: true });
  assert.match(execFileSync("git", ["-C", repo, "worktree", "list", "--porcelain"], { encoding: "utf8" }), /^prunable/m);
  assert.deepEqual(section(bundleOf(run(repo).stdout).text, "Tests that failed then passed in kit pr runs"), ["- 4 kit pr runs read from 1 live worktree, 4 tests flipped",
    flipNote, "- native-save/x.spec.ts › loads: 1× in repo", "- native-save/x.spec.ts › saves: 1× in repo", "- unit › adds one: 1× in repo", "- unit › tap one: 1× in repo"]);
  execFileSync("git", ["-C", repo, "worktree", "prune"]);

  // Last week's sweep, run on last week's checkout, counted last week's line and not the late one: each counts once.
  const lastCheckout = join(dir, "last-week");
  execFileSync("git", ["-C", repo, "worktree", "add", "-q", "--detach", lastCheckout, "HEAD~1"]);
  assert.deepEqual(section(bundleOf(run(repo, ["--since", "14d"], lastCheckout).stdout).text, "Lex's corrections"),
    ["- 1 corrections committed in the window; by kind: workflow 1", `- ${d8} · workflow · Last week · demo · after release: no · fix: open`]);

  // A date starts at its local midnight; the code commit is the last one before it, and last week's line now counts.
  const dated = bundleOf(run(repo, ["--since", d8]).stdout).text;
  const code = execFileSync("git", ["-C", repo, "rev-parse", "HEAD~2"], { encoding: "utf8" }).slice(0, 9);
  assert.match(dated, new RegExp(`^Since ${new Date(`${d8}T00:00:00`).toISOString().replace(/\./g, "\\.")} \\(--since ${d8}\\); code at \\w{9} against ${code}, the last commit before the window\\.`, "m"));
  assert.deepEqual(section(dated, "Lex's corrections"), ["- 4 corrections committed in the window; by kind: fault 1, too-much 1, workflow 1, felt-wrong 1",
    ...corrections(`- ${d8} · workflow · Last week · demo · after release: no · fix: PR #5`)]);

  // A wider window reaches the older run, review and correction; before the first commit nothing grew.
  const wide = section(bundleOf(run(repo, ["--since", "30d"]).stdout).text, "Review findings by kind");
  assert.equal(wide[1], "- by kind: fault 2, ticket 1, race 9, style 1, gap 4");
  assert.deepEqual(section(bundleOf(run(repo, ["--since", "60d"]).stdout).text, "src/main.ts"), ["- 5 lines (+5)"]);
});

test("a huge week is trimmed under the size limit and keeps the top sections", (t) => {
  const { repo } = repository(t);
  write(join(repo, "src/main.ts"), lines(2));
  commit(repo, Date.now() - day, "start");
  const names = Array.from({ length: 4000 }, (_, index) => `a long unit test name that keeps the bundle growing past its limit, number ${index}`);
  write(join(repo, ".scratch/pr/a/unit.log"), names.map(name => `✖ ${name} (1ms)`).join("\n"), Date.now() - 2 * day);
  write(join(repo, ".scratch/pr/b/unit.log"), names.map(name => `✔ ${name} (1ms)`).join("\n"), Date.now() - day);
  const result = run(repo);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const { text } = bundleOf(result.stdout);
  assert.ok(Buffer.byteLength(text) < sweep.bundleLimit, `${Buffer.byteLength(text)} bytes`);
  assert.equal(sweep.bundleLimit, 40_000);
  assert.match(text, /^Trimmed to stay under 40000 bytes: Tests that failed then passed in kit pr runs \d+ lines\.$/m);
  assert.equal(section(text, "Tests that failed then passed in kit pr runs")[0], "- 2 kit pr runs read from 1 live worktree, 4000 tests flipped");
  assert.deepEqual(section(text, "src/main.ts"), ["- 2 lines (+2)"]);
  assert.match(text, /\n## Tech-debt issues untouched 30\+ days\n\n- none\n/);
});

test("the bundle shows the computer's Grok reviews this week and last, by project", (t) => {
  const { dir, repo } = repository(t);
  write(join(repo, "src/main.ts"), lines(2));
  commit(repo, Date.now() - day, "start");
  // Nothing counted yet: no ledger, no project list. The sweep reads its own clock, so the week is the one of an instant during the run.
  const before = Date.now(), empty = run(repo), after = Date.now();
  assert.equal(empty.status, 0, empty.stdout + empty.stderr);
  assert.match(empty.stdout, /^## Grok reviews this week \(\d+ bytes\)$/m);
  const emptyLines = section(bundleOf(empty.stdout).text, "Grok reviews this week");
  assert.ok([before, after].some(time => JSON.stringify(emptyLines) === JSON.stringify([`- 0 in ${isoWeek(new Date(time))}, whole computer`, "- kit-sweep: 0",
    `- last week, ${isoWeek(new Date(time - 7 * day))}: 0`])), emptyLines.join("\n"));
  // A fresh state home stays empty: the sweep changes nothing.
  assert.ok(!existsSync(join(dir, "state")), "no state folder or lock created");
  // From here the section runs in this process at a fixed instant, so no week turns over mid-test.
  const now = Date.parse("2026-10-28T12:00:00Z"), week = "2026-W44", last = "2026-W43";
  const grok = (env: NodeJS.ProcessEnv = {}) => sweep.grokSection({ HOME: dir, XDG_STATE_HOME: join(dir, "state"), ...env }, now, repo, "kit-sweep").lines;
  // Two projects' reviews in one machine ledger; a listed project with none shows 0.
  const state = join(dir, "state/agent-kit");
  write(join(state, "review-budget.json"), JSON.stringify({ [last]: { grok: { "native-site-editor": 6 } },
    [week]: { grok: { "native-site-editor": 2, "techies-playground": 1 }, gpt: { "native-site-editor": 4 } } }));
  write(join(state, "projects.json"), JSON.stringify({ "native-site-editor": { root: repo }, chat: { root: join(dir, "chat") } }));
  // This project's old ledger, not moved in yet by a counted review, still counts once (here a listed name shares its folder); so does a listed project's.
  write(join(repo, ".scratch/review-budget.json"), JSON.stringify({ [week]: { grok: 2, gpt: 3 } }));
  write(join(dir, "chat/.scratch/review-budget.json"), JSON.stringify({ [last]: { grok: 1 } }));
  assert.deepEqual(grok({ ASE_REVIEW_BUDGET_GROK: "10" }), [`- 5 in ${week}, whole computer`,
    "- chat: 0", "- kit-sweep: 2", "- native-site-editor: 2", "- techies-playground: 1", `- last week, ${last}: 7 (chat 1, native-site-editor 6)`]);
  assert.ok(existsSync(join(repo, ".scratch/review-budget.json")), "the sweep changes nothing");
  // A listed root that reaches this repository through a symlink is the same folder: its old file counts once.
  symlinkSync(repo, join(dir, "alias"));
  write(join(state, "projects.json"), JSON.stringify({ alias: { root: join(dir, "alias") } }));
  write(join(state, "review-budget.json"), "{}");
  assert.deepEqual(grok().slice(0, 3), [`- 2 in ${week}, whole computer`, "- alias: 0", "- kit-sweep: 2"]);
  // A broken old file is named on its own line; the ledger's counts and the other files still count.
  const chatOld = join(dir, "chat/.scratch/review-budget.json");
  write(join(state, "projects.json"), JSON.stringify({ chat: { root: join(dir, "chat") } }));
  write(join(state, "review-budget.json"), JSON.stringify({ [week]: { grok: { "techies-playground": 1 } } }));
  // So is one kit review would refuse for a count that is not a whole number, or a week that is not an object; none of its counts add.
  for (const text of ["{ broken", JSON.stringify({ [last]: { grok: 1 }, [week]: { grok: "3" } }), JSON.stringify({ [week]: { grok: -1 } }), JSON.stringify({ [week]: 4 })]) {
    write(chatOld, text);
    assert.deepEqual(grok(), [`- 3 in ${week}, whole computer`, "- chat: 0", "- kit-sweep: 2",
      "- techies-playground: 1", `- last week, ${last}: 0`, `- chat: old ledger unreadable (${chatOld})`], text);
  }
  assert.ok(!existsSync(join(state, "review-budget.json.lock")));
  // A broken project list is named.
  write(join(state, "projects.json"), "{ broken");
  assert.match(grok()[0], /^- unreadable: .*projects\.json is unreadable: /);
  write(join(state, "projects.json"), "{}");
  // A held ledger lock is named after ASE_REVIEW_BUDGET_LOCK_MS and left alone; the rest of the bundle still comes out.
  mkdirSync(join(state, "review-budget.json.lock"));
  const held = run(repo, [], repo, { ASE_REVIEW_BUDGET_LOCK_MS: "100" });
  assert.equal(held.status, 0, held.stdout + held.stderr);
  const heldText = bundleOf(held.stdout).text;
  assert.match(section(heldText, "Grok reviews this week")[0], /^- unreadable: review budget lock .* is held/);
  assert.deepEqual(section(heldText, "src/main.ts"), ["- 2 lines (+2)"]);
  assert.ok(existsSync(join(state, "review-budget.json.lock")));
  rmSync(join(state, "review-budget.json.lock"), { recursive: true });
  // A week in the old shape, or a count that is not a whole number, is named with the ledger's path, with or without an old file to add to it.
  const ledgerPath = join(state, "review-budget.json");
  for (const [shape, withOld, problem] of [[{ [week]: { grok: 4 } }, true, `${week} grok is not {`], [{ [week]: 4 }, true, `${week} is not {`],
    [{ [week]: { grok: { a: "3" } } }, true, `${week} grok a is not a count`], [{ [last]: { gpt: { a: -1 } } }, true, `${last} gpt a is not a count`],
    [{ [week]: { grok: 4 } }, false, `${week} grok is not {`]] as const) {
    if (!withOld) rmSync(join(repo, ".scratch/review-budget.json"), { force: true });
    const text = JSON.stringify(shape);
    write(ledgerPath, text);
    const odd = grok()[0];
    assert.ok(odd.startsWith(`- unreadable: review budget ledger ${ledgerPath} ${problem}`) && odd.endsWith("; fix or delete it"), odd);
    assert.equal(readFileSync(ledgerPath, "utf8"), text, "the sweep changes nothing");
  }
  // A broken ledger is named.
  write(ledgerPath, "{ broken");
  assert.match(grok()[0], /^- unreadable: review budget ledger .* is not valid JSON/);
});

test("a review that moves the old file in while the sweep reads it without a lock is counted once", (t) => {
  const { dir, repo } = repository(t);
  const now = Date.parse("2026-10-28T12:00:00Z"), week = "2026-W44", state = join(dir, "state/agent-kit");
  const old = join(repo, ".scratch/review-budget.json"), env = { HOME: dir, XDG_STATE_HOME: join(dir, "state") };
  write(old, JSON.stringify({ [week]: { grok: 2 } }));
  // No state folder yet, so the first read takes no lock. As it reads the old file, the computer's first counted review
  // makes the folder and moves the 2 in, plus its own 1; the sweep must read again under the lock and count 3.
  const read = fs.readFileSync;
  const fake: (...args: Parameters<typeof read>) => string | Buffer = (...args) => {
    const text = read(...args);
    if (args[0] === old && !existsSync(state)) {
      write(join(state, "review-budget.json"), JSON.stringify({ [week]: { grok: { "kit-sweep": 3 } } }));
      rmSync(old);
    }
    return text;
  };
  // eslint-disable-next-line no-restricted-syntax -- readFileSync is overloaded by encoding; a pass-through wrapper returns string | Buffer, which no single overload accepts
  fs.readFileSync = fake as unknown as typeof read;
  syncBuiltinESMExports();
  t.after(() => { fs.readFileSync = read; syncBuiltinESMExports(); });
  const lines = sweep.grokSection(env, now, repo, "kit-sweep").lines;
  fs.readFileSync = read;
  syncBuiltinESMExports();
  assert.ok(!existsSync(old), "the review moved the old file in during the first read");
  assert.deepEqual(lines, [`- 3 in ${week}, whole computer`, "- kit-sweep: 3", "- last week, 2026-W43: 0"]);
  assert.ok(!existsSync(join(state, "review-budget.json.lock")));
});

test("hand-typed values: raw px and timings as kit ux counts them, radii and shadows by declaration", () => {
  assert.deepEqual(sweep.handTyped(firstCss), { px: 2, radii: 1, shadows: 1, timings: 1 });
  assert.deepEqual(sweep.handTyped(secondCss), { px: 3, radii: 2, shadows: 1, timings: 1 });
  assert.deepEqual(sweep.handTyped(".b { border-radius: var(--radius, 4px); box-shadow: var(--a), var(--b); border-radius: 0; box-shadow: none; }"),
    { px: 0, radii: 0, shadows: 0, timings: 0 });
  assert.deepEqual(sweep.unitOutcomes("✔ a (1ms)\n  ✖ b\n✖ failing tests:\n✖ b\n"), [["unit › a", ["pass"]], ["unit › b", ["fail"]]]);
  assert.deepEqual(sweep.unitOutcomes("TAP version 13\n# Subtest: c\n    not ok 1 - c \\# 2\nok 2 - d # TODO later\nok 3 - e # 12ms\n1..3\n"),
    [["unit › c # 2", ["fail"]], ["unit › e", ["pass"]]]);
});

test("nested describe groups name a spec by file and group; a flaky test failed then passed", () => {
  const report = { suites: [{ title: "native-save/x.spec.ts", file: "native-save/x.spec.ts", suites: [{ title: "group",
    specs: [{ title: "t", tests: [{ status: "flaky" }] }, { title: "skipped", tests: [{ status: "skipped" }] }] }] }] };
  assert.deepEqual(sweep.specOutcomes(report), [["native-save/x.spec.ts › group > t", ["fail", "pass"]]]);
});

test("unit tests are matched by name: one name failing in one file and passing in another counts as one flip", () => {
  // The spec reporter prints no file per test, so two files' "parses" are one test to the sweep (the bundle says so).
  const runs = [{ worktree: "/w", path: "/w/.scratch/pr/1", time: 1, outcomes: sweep.unitOutcomes("✖ parses (1ms)\n") },
    { worktree: "/w", path: "/w/.scratch/pr/2", time: 2, outcomes: sweep.unitOutcomes("✔ parses (1ms)\n") }];
  assert.deepEqual(sweep.flippedTests(runs).map(item => [item.name, item.times, [...item.worktrees]]), [["unit › parses", 1, ["w"]]]);
});

test("--since takes days or a date; anything else is a usage error", (t) => {
  assert.deepEqual(sweep.parseArgs([]), { since: "7d" });
  assert.deepEqual(sweep.parseArgs(["--since", "14d"]), { since: "14d" });
  assert.deepEqual(sweep.parseArgs(["--since", "2026-10-01"]), { since: "2026-10-01" });
  for (const args of [["--since", "0d"], ["--since", "2026-13-01"], ["--since", "2026-02-31"], ["--since"], ["--since", "7d", "--since", "8d"], ["extra"]])
    assert.throws(() => sweep.parseArgs(args), /invalid/, args.join(" "));
  const { repo } = repository(t);
  const result = run(repo, ["--since", "week"]);
  assert.equal(result.status, 2);
  assert.match(result.stdout, /^RESULT: fail sweep invalid --since: week/m);
});

test("a missing sharedFile, maps or techDebt setting drops its section or says so", t => {
  const { repo } = repository(t);
  const files = new Map([["src/main.ts", "a\nb\n"], ["src/other.ts", "c\n"]]);
  const titles = (sections: Section[]) => sections.map(section => section.title);
  assert.ok(titles(sweep.codeSections(files, new Map(), "src/main.ts")).includes("src/main.ts"));
  assert.deepEqual(titles(sweep.codeSections(files, new Map(), null)), ["Biggest source files", "Biggest growth", "Hand-typed values in CSS files and HTML <style> blocks"]);
  assert.deepEqual(sweep.correctionsSection(repo, "", "HEAD", null).lines, ["- no maps folder in scripts/agents/kit.json"]);
  assert.deepEqual(sweep.staleDebtSection(repo, Date.now(), null).lines, ["- no techDebt folder in scripts/agents/kit.json"]);
});

test("sweepPaths in kit.json names the folders the sweep reads: .py, .rs and public/ files and CSS inside HTML count", t => {
  const { repo } = repository(t);
  write(join(repo, "scripts/agents/kit.json"), JSON.stringify({ project: "kit-sweep", branches: { land: "dev" },
    sweepPaths: ["public", "rust", "app.py", "automations/"] }));
  write(join(repo, "public/ink.mjs"), lines(8));
  write(join(repo, "public/site.css"), firstCss);
  write(join(repo, "public/draw.html"), "<html><style>\n.a { padding: 4px 8px; border-radius: 6px; }\n</style><body></body></html>\n");
  // A script without an extension counts by its #! line; minified, vendored and plain extensionless files do not.
  write(join(repo, "public/run"), "#!/bin/sh\necho\n");
  write(join(repo, "public/CNAME"), "example.test\n");
  write(join(repo, "public/lib.min.js"), "x\n".repeat(50));
  write(join(repo, "automations/vendor/big.js"), lines(30));
  write(join(repo, "automations/job.py"), lines(4));
  write(join(repo, "rust/src/main.rs"), lines(6));
  write(join(repo, "app.py"), lines(3));
  // Outside the named folders: not read.
  write(join(repo, "src/main.ts"), lines(20));
  commit(repo, Date.now() - day, "code");
  const result = run(repo);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.doesNotMatch(result.stdout, /^warning:/m);
  const { text } = bundleOf(result.stdout);
  assert.match(text, /^Code folders read \(from sweepPaths\): public, rust, app\.py, automations$/m);
  assert.deepEqual(section(text, "Biggest source files"), ["- public/ink.mjs: 8 lines (+8)", "- public/site.css: 6 lines (+6)",
    "- rust/src/main.rs: 6 lines (+6)", "- automations/job.py: 4 lines (+4)", "- app.py: 3 lines (+3)", "- public/draw.html: 3 lines (+3)", "- public/run: 2 lines (+2)"]);
  assert.deepEqual(section(text, "Hand-typed values in CSS files and HTML <style> blocks"), ["- raw px spacing: 4 (+4)", "- raw radii: 2 (+2)",
    "- bespoke shadows: 1 (+1)", "- hand-timed transitions: 1 (+1)", "", "Files with the most (px, radii, shadows, timings; change):",
    "- public/site.css: 2, 1, 1, 1; +5", "- public/draw.html: 2, 1, 0, 0; +3"]);
  assert.ok(!text.includes("## Sweep warnings"), text);
});

test("the sweep warns when it finds no code outside scripts/agents, or when sweepPaths is not a list of folders", t => {
  const { repo } = repository(t);
  write(join(repo, "scripts/agents/kit.d/foo"), "#!/usr/bin/env node\n".repeat(7));
  write(join(repo, "public/app.js"), lines(5));
  commit(repo, Date.now() - day, "code");
  const empty = "no code files outside scripts/agents/ in src, worker, shared, scripts; set \"sweepPaths\" in scripts/agents/kit.json to the folders that hold this project's code, like [\"src\", \"public\"]";
  const result = run(repo);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, new RegExp(`^warning: ${empty.replace(/[[\]().]/g, "\\$&")}$`, "m"));
  assert.deepEqual(section(bundleOf(result.stdout).text, "Sweep warnings"), [`- ${empty}`]);
  assert.match(bundleOf(result.stdout).text, /^Code folders read \(default\): src, worker, shared, scripts$/m);

  const bad = "\"sweepPaths\" in scripts/agents/kit.json must be a list of folders inside the project, like [\"src\", \"public\"]; the sweep read the default folders";
  write(join(repo, "scripts/agents/kit.json"), JSON.stringify({ project: "kit-sweep", branches: { land: "dev" }, sweepPaths: "public" }));
  const badRun = bundleOf(run(repo).stdout).text;
  assert.deepEqual(section(badRun, "Sweep warnings"), [`- ${bad}`, `- ${empty}`]);
  assert.match(badRun, /^Code folders read \(default\): src, worker, shared, scripts$/m);
  // Pathspec magic that git ls-tree refuses falls back to the default instead of failing the sweep.
  write(join(repo, "scripts/agents/kit.json"), JSON.stringify({ project: "kit-sweep", branches: { land: "dev" }, sweepPaths: [":!dist"] }));
  const magic = run(repo);
  assert.equal(magic.status, 0, magic.stdout + magic.stderr);
  assert.deepEqual(section(bundleOf(magic.stdout).text, "Sweep warnings"), [`- ${bad}`, `- ${empty}`]);

  assert.deepEqual(sweep.sweepPaths(undefined), { paths: ["src", "worker", "shared", "scripts"], problem: null });
  assert.deepEqual(sweep.sweepPaths(["public/", ".", "./", "public"]), { paths: ["public", "."], problem: null });
  for (const value of ["public", [], ["/etc"], ["../other"], ["a/../../b"], [3], [""], [":!dist"], [":(glob)src/**"], [" src"], ["src/*.ts"]])
    assert.deepEqual(sweep.sweepPaths(value), { paths: ["src", "worker", "shared", "scripts"], problem: bad }, JSON.stringify(value));
});

test("sweepPaths reads the code from before the window too, and \".\" reads the whole project without node_modules or dist", t => {
  const { repo } = repository(t);
  write(join(repo, "scripts/agents/kit.json"), JSON.stringify({ project: "kit-sweep", branches: { land: "dev" }, sweepPaths: ["public"] }));
  write(join(repo, "public/ink.mjs"), lines(5));
  commit(repo, Date.now() - 10 * day, "old");
  write(join(repo, "public/ink.mjs"), lines(9));
  commit(repo, Date.now() - day, "grow");
  const grown = bundleOf(run(repo).stdout).text;
  assert.deepEqual(section(grown, "Biggest growth"), ["- public/ink.mjs: +4 to 9 lines"]);

  write(join(repo, "scripts/agents/kit.json"), JSON.stringify({ project: "kit-sweep", branches: { land: "dev" }, sweepPaths: ["."] }));
  write(join(repo, "kit.mjs"), lines(3));
  write(join(repo, "dist/out.js"), lines(40));
  write(join(repo, "node_modules/x/index.js"), lines(40));
  commit(repo, Date.now() - day, "whole");
  const whole = run(repo);
  assert.equal(whole.status, 0, whole.stdout + whole.stderr);
  assert.deepEqual(section(bundleOf(whole.stdout).text, "Biggest source files"), ["- public/ink.mjs: 9 lines (+4)", "- kit.mjs: 3 lines (+3)"]);
});

test("CSS inside HTML: every <style> block counts, a page without one adds nothing, a custom element is not a style block", () => {
  assert.equal(sweep.cssText("a.html", "<p>no styles</p>"), null);
  assert.equal(sweep.cssText("a.html", "<style>.a{}</style><p></p><STYLE media=\"print\">.b{}</STYLE>"), ".a{}\n.b{}");
  assert.equal(sweep.cssText("a.html", "<style-guide>.a{}</style>"), null);
  assert.equal(sweep.cssText("a.css", ".a{}"), ".a{}");
  assert.equal(sweep.cssText("a.js", "<style>.a{}</style>"), null);
});

test("corrections name their map under a maps folder other than docs/wayfinder", t => {
  const { repo } = repository(t);
  write(join(repo, "README.md"), "base\n");
  commit(repo, Date.now() - 2 * day, "base");
  const then = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  write(join(repo, "notes/maps/alpha/build/feedback.md"), "# Feedback: alpha\n\n## Feedback\n\n- 2026-10-26 · fault · Lost a page · after release: no · fix: open\n");
  commit(repo, Date.now() - day, "feedback");
  const head = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const section = sweep.correctionsSection(repo, then, head, "notes/maps");
  assert.deepEqual(section.lines, ["- 1 corrections committed in the window; by kind: fault 1",
    "- 2026-10-26 · fault · Lost a page · alpha · after release: no · fix: open"]);
});

// A project whose scripts/agents/kit answers doctor --quiet with the given shell lines.
function fakeKit(root: string, body: string) {
  const path = join(root, "scripts/agents/kit");
  write(path, `#!/usr/bin/env bash\n[[ "$*" == "doctor --quiet" ]] || exit 9\n${body}\n`);
  fs.chmodSync(path, 0o755);
  return root;
}

test("the sweep lists a registered project whose kit doctor fails, and stays quiet otherwise", t => {
  const { dir, repo } = repository(t);
  write(join(repo, "README.md"), "base\n");
  commit(repo, Date.now() - day, "base");
  // Each project's doctor runs in its own folder with none of this command's kit settings.
  const good = fakeKit(join(dir, "good"), `[[ -z \${KIT_ROOT:-} && -z \${KIT_MAIN_ROOT:-} && -z \${KIT_DOCTOR_SKIP:-} && $PWD == "${join(dir, "good")}" ]] || { echo "RESULT: fail doctor 1 failed: env"; exit 1; }
echo "RESULT: ok doctor 11/11 checks passed"`);
  // A main folder on a branch from before the kit fails settings, place and base: that is the folder, not the kit.
  const elsewhere = fakeKit(join(dir, "elsewhere"), `printf '✗ settings: no scripts/agents/kit.json; add one; fix: add it\\n✗ place: main or dev worktree (x); fix: y\\n✗ base: stale; fix: z\\nRESULT: fail doctor 3 failed: settings,place,base\\n'; exit 1`);
  const broken = fakeKit(join(dir, "broken"), `printf '✗ hooks live: hooks cannot reach a kit; fix: run kit update\\nRESULT: fail doctor 2 failed: place,hooks live\\n'; exit 1`);
  const register = (projects: Record<string, string>) =>
    write(join(dir, "state/agent-kit/projects.json"), JSON.stringify(Object.fromEntries(Object.entries(projects).map(([name, root]) => [name, { root }]))));
  register({ good, elsewhere });
  // A KIT_DOCTOR_SKIP of this sweep never reaches a project's doctor.
  const quiet = bundleOf(run(repo, [], repo, { KIT_DOCTOR_SKIP: "hooks" }).stdout).text;
  assert.ok(!quiet.includes("## Kit problems"), quiet);
  register({ good, elsewhere, broken });
  const listed = run(repo);
  assert.deepEqual(section(bundleOf(listed.stdout).text, "Kit problems"), ["- broken: kit doctor failed: hooks live"]);
  assert.match(listed.stdout, /^## Kit problems \(\d+ bytes\)$/m);
});

test("a kit problem is a failed kit check, a stale kit copy, a doctor without a result or a project without a kit", t => {
  const dir = mkdtempSync(join(tmpdir(), "kit-sweep-problems-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ok = "RESULT: ok doctor 11/11 checks passed\n";
  assert.equal(sweep.doctorProblem({ status: 0, output: ok }), "");
  assert.equal(sweep.doctorProblem({ status: 0, output: "RESULT: ok doctor 11/11 checks passed; warning: kit not updated for 3 days\n" }), "kit not updated for 3 days");
  assert.equal(sweep.doctorProblem({ status: 1, output: "✗ kit: commit abc1234 (machine copy, updated 3 days ago); project def5678; kit not updated for 3 days; fix: run scripts/agents/kit update\n" +
    "RESULT: fail doctor 2 failed: base,settings\n" }), "kit doctor failed: settings; kit not updated for 3 days");
  assert.equal(sweep.doctorProblem({ status: 1, output: "✗ place: x; fix: y\nRESULT: fail doctor 1 failed: place\n" }), "");
  assert.equal(sweep.doctorProblem({ status: 127, output: "" }), "kit doctor gave no result (exit 127)");
  // A main folder on a branch from before the kit: its folder fails, its kit does not.
  const oldBranch = "✗ settings: no scripts/agents/kit.json; add one with \"project\" and \"branches\": { \"land\": \"<branch>\" }; fix: add scripts/agents/kit.json\n" +
    "✗ place: main or dev worktree (x); fix: y\n✗ base: stale; fix: z\n✗ hook config: missing .claude/settings.json; fix: restore\n" +
    "✗ commands: project folder not checked (scripts/agents/kit.json missing), 20 shared; fix: run kit doctor after fixing scripts/agents/kit.json\n" +
    "✗ node_modules: missing, dangling or non-symlink node_modules; fix: ln -s\n✗ conflicts: a.ts:3; fix: resolve the conflict markers\n" +
    "RESULT: fail doctor 7 failed: settings,place,base,hook config,commands,node_modules,conflicts\n";
  assert.equal(sweep.doctorProblem({ status: 1, output: oldBranch }), "");
  // A broken settings file or a clashing command is the project's kit set-up, so it stays.
  assert.equal(sweep.doctorProblem({ status: 1, output: "✗ settings: scripts/agents/kit.json is unreadable: bad JSON; fix: edit it\n" +
    "✗ commands: score hides the shared score; fix: rename it\nRESULT: fail doctor 3 failed: settings,place,commands\n" }), "kit doctor failed: settings, commands");
  assert.equal(sweep.doctorProblem({ status: null, output: "", error: "timed out" }), "kit doctor timed out");

  write(join(dir, "state/agent-kit/projects.json"), JSON.stringify({ here: { root: join(dir, "old-main") }, bare: { root: join(dir, "bare") }, rootless: {} }));
  mkdirSync(join(dir, "bare"));
  const seen: string[] = [];
  const section = sweep.kitProblemsSection({ XDG_STATE_HOME: join(dir, "state") }, { project: "here", root: join(dir, "checkout") }, root => {
    seen.push(root);
    return { status: 0, output: ok };
  });
  // The sweep's own project is checked in its checkout, so a main folder on an old branch without the kit is no problem.
  assert.deepEqual(seen, []);
  assert.deepEqual(section?.lines, [`- bare: no kit at ${join(dir, "bare/scripts/agents/kit")}`, `- here: no kit at ${join(dir, "checkout/scripts/agents/kit")}`,
    '- rootless: no "root" in projects.json']);
  fakeKit(join(dir, "checkout"), "true");
  fakeKit(join(dir, "bare"), "true");
  assert.equal(sweep.kitProblemsSection({ XDG_STATE_HOME: join(dir, "state") }, { project: "here", root: join(dir, "checkout") }, root => {
    seen.push(root);
    return { status: 0, output: ok };
  })?.lines.length, 1);
  assert.deepEqual(seen, [join(dir, "bare"), join(dir, "checkout")]);
  assert.equal(sweep.kitProblemsSection({ XDG_STATE_HOME: join(dir, "none") }, null), null);
});

test("a project's doctor runs under a hard time limit that ends its children too", t => {
  const dir = mkdtempSync(join(tmpdir(), "kit-sweep-timeout-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // The child holds stdout open: only a process-group kill lets the call return.
  const root = fakeKit(join(dir, "slow"), "sleep 30 &\nwait");
  const started = Date.now();
  const run = sweep.runDoctor(root, process.env, 0.5);
  assert.ok(Date.now() - started < 3000, `took ${Date.now() - started} ms`);
  assert.equal(sweep.doctorProblem(run), "kit doctor timed out");
});

test("the sweep leaves a registered project's origin ref where it was", t => {
  const { dir, repo } = repository(t);
  write(join(repo, "README.md"), "base\n");
  commit(repo, Date.now() - day, "base");
  const project = join(dir, "project"), origin = join(dir, "origin.git");
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, "-c", "user.name=a", "-c", "user.email=a@example.test", ...args], { encoding: "utf8" }).trim();
  execFileSync("git", ["init", "-q", "--bare", origin]);
  execFileSync("git", ["init", "-q", "-b", "dev", project]);
  write(join(project, "a.txt"), "one\n");
  git(project, "add", "-A"); git(project, "commit", "-q", "-m", "one");
  git(project, "remote", "add", "origin", origin); git(project, "push", "-q", "origin", "dev");
  // origin is one commit ahead of what this project last fetched.
  const other = join(dir, "other");
  execFileSync("git", ["clone", "-q", "-b", "dev", origin, other]);
  write(join(other, "b.txt"), "two\n");
  git(other, "add", "-A"); git(other, "commit", "-q", "-m", "two"); git(other, "push", "-q", "origin", "dev");
  // The fake doctor fetches its land branch as kit doctor does, then passes.
  fakeKit(project, "timeout 20 git fetch -q origin dev 2>/dev/null; echo \"RESULT: ok doctor 11/11 checks passed\"");
  write(join(dir, "state/agent-kit/projects.json"), JSON.stringify({ project: { root: project } }));
  const before = git(project, "rev-parse", "refs/remotes/origin/dev");
  assert.notEqual(before, git(origin, "rev-parse", "dev"));
  bundleOf(run(repo).stdout);
  assert.equal(git(project, "rev-parse", "refs/remotes/origin/dev"), before);
});

test("the sweep lists spec files kit pr forgave as flaky 3 or more times in 7 days (kit status did until TOOLS-235)", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "kit-sweep-flaky-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { HOME: dir, XDG_STATE_HOME: join(dir, "state") };
  const now = Date.parse("2026-11-14T12:00:00Z");
  // No log on this machine: no section.
  assert.equal(sweep.flakySection(env, now, "editor"), null);
  mkdirSync(join(dir, "state/agent-kit"), { recursive: true });
  const line = (file: string, project: string, daysAgo: number) => JSON.stringify({ time: new Date(now - daysAgo * day).toISOString(), project, file });
  writeFileSync(join(dir, "state/agent-kit/flaky.jsonl"), [
    line("tests/a.spec.ts", "editor", 1), line("tests/a.spec.ts", "editor", 2), line("tests/a.spec.ts", "editor", 3),
    line("tests/b.spec.ts", "editor", 1), line("tests/b.spec.ts", "editor", 2),
    line("tests/c.spec.ts", "other", 1), line("tests/c.spec.ts", "other", 1), line("tests/c.spec.ts", "other", 1),
    line("tests/d.spec.ts", "editor", 9), line("tests/d.spec.ts", "editor", 9), line("tests/d.spec.ts", "editor", 9), "torn",
  ].join("\n"));
  assert.deepEqual(sweep.flakySection(env, now, "editor"), { title: "Spec files flaky under load", priority: 6,
    lines: ["- tests/a.spec.ts: 3 times in 7 days (give it a fix ticket)"] });
  assert.equal(sweep.flakySection(env, now, "quiet"), null);
});

test("weekly reviews recognise cards on legacy records and keep ambiguous names untracked", t => {
  const { repo } = repository(t), old = join(repo, ".scratch/scoreboard/_untracked");
  for (const name of ["chore%2Fsweep-paths-tools-646", "TOOLS-650", "build%2Fown-12", "tools-4-vid-5", "other"])
    write(join(old, name + ".json"), JSON.stringify({ reviews: [{ dir: "20261224T110155Z", counts: { kind: { gap: 1 } } }] }));
  const lines = sweep.reviewSection(repo, new Date("2026-12-21"), { own: "OWN" }).lines.join("\n");
  assert.match(lines, /5 reviews of 5 pieces/);
  for (const name of ["TOOLS-646/chore%2Fsweep-paths-tools-646", "TOOLS-650/TOOLS-650", "OWN-12/build%2Fown-12",
    "_untracked/tools-4-vid-5", "_untracked/other"]) assert.ok(lines.includes("- " + name + ":"), lines);
  assert.equal(fs.readdirSync(old).length, 5);
});
