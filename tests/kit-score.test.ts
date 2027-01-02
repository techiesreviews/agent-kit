import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import test, { type TestContext } from "node:test";
import { cardNamed, costTotal, kitScore, orbitBoards, runCost, saveOrbitBoards, scoreMap, scoreReview } from "../kit-lib.mjs";
import { allProjectsPage, ladder, scorePage } from "../score-page.mjs";
import { kitEnv } from "./support/kit-env.ts";

const kit = resolve("kit");
type Counts = Record<string, number>;
interface Cost { usd: number | null; tokens: number | null; partial?: true }
// Builder and review runs are summed apart.
interface PieceCost { build: Cost | null; review: Cost | null }
interface Review { dir: string; model: string | null; effort: string | null; counts: { kind: Counts; severity: Counts } | null; declined: unknown[] }
interface Landed { pr?: number; sha?: string; at?: string; tier?: string; ci?: string; waived?: string | null; queued?: boolean }
// A scoreboard record as the kit writes it; ScorePiece is how --json and --snapshot show one.
export interface ScoreRecord {
  ticket: string | null; title: string | null; kind: string | null;
  builder: { model: string; effort: string; previousModels: string[]; built?: string | null } | null;
  phases: { name: string; start: string; end: string; exit: number }[];
  rounds: number; reviews: Review[]; cost: PieceCost | null; costs: Record<string, Cost & { role: "build" | "review" }>; landed: Landed | null;
}
type ScorePiece = Omit<ScoreRecord, "costs"> & { piece: string; minutes: number | null; findings: Counts };
// What kit score hands the page builder: a piece with its builder label.
type PagePiece = ScorePiece & { who: string };
type PageData = Omit<ScoreData, "totals" | "pieces"> & { pieces: PagePiece[] };
// A finished build as the ladder reads it.
type Build = { map: string; entries: { kind: string; afterRelease: "yes" | "no" }[]; unreadable?: boolean };
interface Total { pieces: number; minutes: number; rounds: number; findings: Counts; cost: PieceCost }
interface ScoreData { map: string; pieces: ScorePiece[]; totals: { builders: Record<string, Total>; kinds: Record<string, Total> }; feedback: string | null }
const claudeResult = JSON.stringify({ type: "result", result: "Done.", total_cost_usd: 0.57,
  usage: { input_tokens: 14, output_tokens: 5786, cache_creation_input_tokens: 50640, cache_read_input_tokens: 245282 },
  modelUsage: { "claude-opus-5-5": { inputTokens: 14, outputTokens: 5786, cacheReadInputTokens: 245282, cacheCreationInputTokens: 50640, costUSD: 0.5697 },
    "claude-haiku-5-5": { inputTokens: 2341, outputTokens: 16, costUSD: 0.0003 } } });

// A test repository whose git commands start no background cleanup. After a commit, or a push into it, git starts
// `git maintenance run --auto --detach`, which goes on after the command returns: it creates and removes
// objects/maintenance.lock and may pack objects, so a test listing or comparing the folder could see a file vanish under
// it (agent-kit PR #102's CI). gc.auto covers a git that runs `gc --auto` instead; receive.autoGc covers a push.
function testRepo(repo: string, ...init: string[]) {
  const git = (...args: string[]) => {
    const result = spawnSync("git", args, { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  };
  git("init", "-q", ...init, repo);
  for (const [key, value] of [["maintenance.auto", "false"], ["gc.auto", "0"], ["receive.autoGc", "false"]]) git("-C", repo, "config", key, value);
}

test("test repositories start no background git cleanup after a commit or a push", t => {
  const dir = mkdtempSync(join(tmpdir(), "kit-score-repo-"));
  // The plain repository's cleanup may still be writing in it: retries outlast it.
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10 }));
  // A commit and a push into a bare origin, traced: GIT_TRACE logs every git command they start, the origin's
  // receive-pack and anything it starts included. An empty home and no system settings, so this machine's own settings
  // (a maintenance.auto or an init.templateDir) cannot hide one.
  const home = join(dir, "home");
  mkdirSync(home);
  const quiet = { ...kitEnv(), HOME: home, XDG_CONFIG_HOME: join(home, ".config"), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const traced = (name: string, init: (repo: string, origin: string) => void) => {
    const repo = join(dir, name), origin = join(dir, `${name}.git`), trace = join(dir, `${name}.trace`);
    init(repo, origin);
    const env = { ...quiet, GIT_TRACE: trace };
    const git = (...args: string[]) => {
      const result = spawnSync("git", ["-C", repo, "-c", "user.name=a", "-c", "user.email=a@example.test", ...args], { encoding: "utf8", env });
      assert.equal(result.status, 0, result.stderr);
    };
    writeFileSync(join(repo, "file.txt"), "base\n");
    git("add", "-A"); git("commit", "-q", "-m", "base"); git("remote", "add", "origin", origin); git("push", "-q", "origin", "dev");
    const started = readFileSync(trace, "utf8");
    assert.match(started, /receive-pack/);
    return started;
  };
  // A plain repository starts it, so the trace would show it; a test repository does not. Git 2.28 (no git
  // maintenance yet) starts `gc --auto` instead, which gc.auto=0 makes a no-op, so the test repository is checked for
  // `maintenance run` only.
  const plain = traced("plain", (repo, origin) => {
    for (const args of [["init", "-q", "-b", "dev", repo], ["init", "-q", "--bare", origin]]) assert.equal(spawnSync("git", args, { env: quiet }).status, 0);
  });
  assert.match(plain, /maintenance run|gc --auto/);
  assert.doesNotMatch(traced("quiet", (repo, origin) => { testRepo(repo, "-b", "dev"); testRepo(origin, "--bare"); }), /maintenance run/);
});

function settings(root: string) {
  mkdirSync(join(root, "scripts/agents"), { recursive: true });
  writeFileSync(join(root, "scripts/agents/kit.json"), JSON.stringify({ project: "kit-score", branches: { land: "dev" }, maps: "docs/wayfinder" }));
}

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "kit-score-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "work"), main = join(dir, "main");
  mkdirSync(join(root, "docs/wayfinder/demo/build/tickets"), { recursive: true }); mkdirSync(main);
  settings(root);
  const records = join(main, ".scratch/scoreboard/demo");
  mkdirSync(records, { recursive: true });
  const review = (name: string, kind: Counts): Review => ({ dir: join(main, ".scratch/reviews/demo-01", name), model: "claude-opus-5-5", effort: "medium",
    counts: { kind: { fault: 0, ticket: 0, race: 0, style: 0, unsorted: 0, gap: 0, ...kind }, severity: { P0: 0, P1: 0, P2: 0, P3: 0, none: 0, gap: 0 } }, declined: [] });
  writeFileSync(join(records, "01-first.json"), JSON.stringify({
    ticket: "docs/wayfinder/demo/build/tickets/01-first.md", title: "First piece", kind: "task (AFK) M",
    builder: { model: "claude-opus-5-5", effort: "high", previousModels: [] },
    phases: [{ name: "build", start: "2026-10-25T10:00:00.000Z", end: "2026-10-25T10:30:00.000Z", exit: 0 },
      { name: "review", start: "2026-10-25T10:30:00.000Z", end: "2026-10-25T10:42:00.000Z", exit: 0 }],
    rounds: 2, reviews: [review("a", { fault: 1, gap: 1 }), review("b", { ticket: 2 })],
    cost: { build: { usd: 1.5, tokens: 300000, partial: true }, review: { usd: 0.5, tokens: 100000 } },
    costs: { [join(main, "x")]: { role: "build", usd: 1.5, tokens: 300000 } },
    landed: { pr: 101, sha: "a".repeat(40), at: "2026-10-25T11:00:00.000Z", tier: "full", ci: "pass", waived: null },
  } satisfies ScoreRecord));
  writeFileSync(join(records, "02-second.json"), JSON.stringify({
    ticket: "docs/wayfinder/demo/build/tickets/02-second.md", title: "Second piece", kind: "task (AFK) S",
    builder: { model: "gpt-6-luna", effort: "high", previousModels: ["gpt-6.1-sol"], built: "gpt-6.1-sol" },
    phases: [{ name: "build", start: "2026-10-25T12:00:00.000Z", end: "2026-10-25T12:20:00.000Z", exit: 0 }],
    rounds: 0, reviews: [review("c", {})], cost: { build: { usd: null, tokens: 80000 }, review: { usd: 0.57, tokens: 300000 } }, costs: {}, landed: { pr: 102, tier: "full" },
  } satisfies ScoreRecord));
  const env = { ...kitEnv(), KIT_ROOT: root, KIT_MAIN_ROOT: main, ASE_SKIP_DOCTOR: "1" };
  const run = (...args: string[]) => {
    const result = spawnSync("bash", [kit, "score", ...args], { cwd: root, env, encoding: "utf8", timeout: 10_000 });
    const lines = result.stdout.trimEnd().split("\n");
    assert.equal(lines.filter(line => line.startsWith("RESULT:")).length, 1, result.stdout + result.stderr);
    assert.match(lines.at(-1)!, /^RESULT: /);
    return result;
  };
  return { dir, root, main, records, run };
}

// The merged data the page reads: the same object for --json <map> and --snapshot.
const expected = (() => {
  const review = (name: string, kind: Counts): Review => ({ dir: `.scratch/reviews/demo-01/${name}`, model: "claude-opus-5-5", effort: "medium",
    counts: { kind: { fault: 0, ticket: 0, race: 0, style: 0, unsorted: 0, gap: 0, ...kind }, severity: { P0: 0, P1: 0, P2: 0, P3: 0, none: 0, gap: 0 } }, declined: [] });
  return {
    map: "demo",
    pieces: [
      { piece: "01-first", ticket: "docs/wayfinder/demo/build/tickets/01-first.md", title: "First piece", kind: "task (AFK) M",
        builder: { model: "claude-opus-5-5", effort: "high", previousModels: [] },
        phases: [{ name: "build", start: "2026-10-25T10:00:00.000Z", end: "2026-10-25T10:30:00.000Z", exit: 0 },
          { name: "review", start: "2026-10-25T10:30:00.000Z", end: "2026-10-25T10:42:00.000Z", exit: 0 }],
        rounds: 2, reviews: [review("a", { fault: 1, gap: 1 }), review("b", { ticket: 2 })], cost: { build: { usd: 1.5, tokens: 300000, partial: true }, review: { usd: 0.5, tokens: 100000 } },
        landed: { pr: 101, sha: "a".repeat(40), at: "2026-10-25T11:00:00.000Z", tier: "full", ci: "pass", waived: null },
        minutes: 42, findings: { fault: 1, gap: 1, ticket: 2 } },
      { piece: "02-second", ticket: "docs/wayfinder/demo/build/tickets/02-second.md", title: "Second piece", kind: "task (AFK) S",
        builder: { model: "gpt-6-luna", effort: "high", previousModels: ["gpt-6.1-sol"], built: "gpt-6.1-sol" },
        phases: [{ name: "build", start: "2026-10-25T12:00:00.000Z", end: "2026-10-25T12:20:00.000Z", exit: 0 }],
        rounds: 0, reviews: [review("c", {})], cost: { build: { usd: null, tokens: 80000 }, review: { usd: 0.57, tokens: 300000 } }, landed: { pr: 102, tier: "full" },
        minutes: 20, findings: {} },
    ],
    totals: {
      builders: {
        "claude-opus-5-5": { pieces: 1, minutes: 42, rounds: 2, findings: { fault: 1, gap: 1, ticket: 2 }, cost: { build: { usd: 1.5, tokens: 300000, partial: true }, review: { usd: 0.5, tokens: 100000 } } },
        "gpt-6.1-sol": { pieces: 1, minutes: 20, rounds: 0, findings: {}, cost: { build: { usd: null, tokens: 80000 }, review: { usd: 0.57, tokens: 300000 } } },
      },
      kinds: {
        "task (AFK) M": { pieces: 1, minutes: 42, rounds: 2, findings: { fault: 1, gap: 1, ticket: 2 }, cost: { build: { usd: 1.5, tokens: 300000, partial: true }, review: { usd: 0.5, tokens: 100000 } } },
        "task (AFK) S": { pieces: 1, minutes: 20, rounds: 0, findings: {}, cost: { build: { usd: null, tokens: 80000 }, review: { usd: 0.57, tokens: 300000 } } },
      },
    },
    feedback: null,
  } satisfies ScoreData;
})();

test("kit score prints one row per piece and totals per builder and kind", t => {
  const f = fixture(t), result = f.run("demo");
  assert.equal(result.status, 0, result.stderr);
  const lines = result.stdout.split("\n");
  assert.equal(lines[0], "score: demo (2 pieces)");
  assert.match(lines[1], /^piece\s+builder\s+min\s+rounds\s+findings\s+build cost\s+review cost\s+PR$/);
  // Dollars and tokens side by side; ">=" marks dollars that leave out tokens-only runs.
  assert.match(lines[2], /^01-first\s+claude-opus-5-5\s+42\s+2\s+fault 1, gap 1, ticket 2\s+>=\$1\.50 300\.0k tok\s+\$0\.50 100\.0k tok\s+#101$/);
  // A tokens-only builder reviewed by priced Claude: the review's dollars never read as the builder's.
  // The totals credit the model that built the piece; the row also names the later fix builder.
  assert.match(lines[3], /^02-second\s+gpt-6\.1-sol -> gpt-6-luna\s+20\s+0\s+none\s+80\.0k tok\s+\$0\.57 300\.0k tok\s+#102 open$/);
  assert.equal(lines[4], "totals by builder:");
  assert.match(lines[5], /^ {2}claude-opus-5-5\s+1 pieces\s+42 min\s+2 rounds\s+fault 1, gap 1, ticket 2\s+build >=\$1\.50 300\.0k tok\s+review \$0\.50 100\.0k tok$/);
  assert.match(lines[6], /^ {2}gpt-6\.1-sol\s+1 pieces\s+20 min\s+0 rounds\s+none\s+build 80\.0k tok\s+review \$0\.57 300\.0k tok$/);
  assert.equal(lines[7], "totals by kind:");
  assert.match(lines[8], /^ {2}task \(AFK\) M\s+1 pieces/);
  assert.match(result.stdout, /RESULT: ok score demo 2 pieces\n$/);
  // With no map, every map with records.
  const all = f.run();
  assert.equal(all.status, 0); assert.match(all.stdout, /^score: demo \(2 pieces\)/); assert.match(all.stdout, /RESULT: ok score 1 maps 2 pieces\n$/);
});

test("kit score --json and --snapshot write the merged data, including the feedback log when present", t => {
  const f = fixture(t), json = f.run("demo", "--json");
  assert.equal(json.status, 0, json.stderr);
  assert.deepEqual(JSON.parse(json.stdout.slice(0, json.stdout.lastIndexOf("RESULT:"))), expected);
  const snapshot = f.run("demo", "--snapshot"), path = join(f.root, "docs/wayfinder/demo/build/scoreboard.json");
  assert.equal(snapshot.status, 0, snapshot.stderr);
  assert.match(snapshot.stdout, /^snapshot: docs\/wayfinder\/demo\/build\/scoreboard\.json$/m);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), expected);
  assert.deepEqual(readdirSync(join(f.root, "docs/wayfinder/demo/build")).sort(), ["scoreboard.json", "tickets"]);
  writeFileSync(join(f.root, "docs/wayfinder/demo/build/feedback.md"), "- 2026-10-25 Lex: too many words\n");
  assert.equal(f.run("demo", "--snapshot").status, 0);
  assert.equal(JSON.parse(readFileSync(path, "utf8")).feedback, "- 2026-10-25 Lex: too many words\n");
  // With both flags stdout is the data alone; the snapshot line goes to stderr.
  const both = f.run("demo", "--json", "--snapshot");
  assert.equal(both.status, 0, both.stderr);
  assert.ok(both.stdout.startsWith("{"), both.stdout.slice(0, 40));
  assert.deepEqual(JSON.parse(both.stdout.slice(0, both.stdout.lastIndexOf("RESULT:"))).map, "demo");
  assert.match(both.stderr, /^snapshot: docs\/wayfinder\/demo\/build\/scoreboard\.json$/m);
  const all = f.run("--json");
  assert.deepEqual(JSON.parse(all.stdout.slice(0, all.stdout.lastIndexOf("RESULT:"))).maps.map((map: { map: string }) => map.map), ["demo"]);
});

test("kit score refuses bad options and a snapshot without a map or build folder; skips unreadable records", t => {
  const f = fixture(t);
  for (const args of [["--snapshot"], ["--bogus"], ["demo", "other"], ["../demo"]]) assert.equal(f.run(...args).status, 2, args.join(" "));
  const empty = f.run("other");
  assert.equal(empty.status, 0, empty.stdout + empty.stderr);
  assert.equal(empty.stdout, "score: other (0 pieces)\nRESULT: ok score other 0 pieces\n");
  const missing = f.run("other", "--snapshot");
  assert.equal(missing.status, 1); assert.match(missing.stdout, /RESULT: fail score no build folder for map other/);
  writeFileSync(join(f.records, "03-broken.json"), "{");
  const result = f.run("demo");
  assert.equal(result.status, 0); assert.match(result.stderr, /^problem: scoreboard .+03-broken\.json unreadable/m);
  assert.match(result.stdout, /^score: demo \(2 pieces\)/);
  rmSync(join(f.main, ".scratch/scoreboard"), { recursive: true });
  assert.match(f.run().stdout, /^score: no records\nRESULT: ok score 0 maps 0 pieces\n$/);
});

test("runCost reads Claude JSON cost and tokens, Codex token lines, and leaves a missing cost null", () => {
  assert.deepEqual(runCost(`model: claude-opus-5-5\n${claudeResult}\n`), { usd: 0.57, tokens: 14 + 5786 + 245282 + 50640 + 2341 + 16 });
  assert.deepEqual(runCost(`${claudeResult}\n--- resume ---\n${claudeResult}\n`), { usd: 1.14, tokens: 2 * (14 + 5786 + 245282 + 50640 + 2341 + 16) });
  assert.deepEqual(runCost(JSON.stringify({ type: "result", usage: { input_tokens: 10, output_tokens: 5 } })), { usd: null, tokens: 15 });
  assert.deepEqual(runCost("codex\ntokens used\n79,862\n"), { usd: null, tokens: 79862 });
  assert.deepEqual(runCost(JSON.stringify({ text: "review", modelUsage: { "grok-4.7": { inputTokens: 100, outputTokens: 20 } } })), { usd: null, tokens: 120 });
  assert.equal(runCost("plain output\n{not json\n"), null);
  assert.equal(runCost(JSON.stringify({ type: "result", result: "no cost fields" })), null);
});

test("costTotal sums priced and tokens-only runs, marking dollars that leave runs out", () => {
  assert.equal(costTotal([]), null); assert.equal(costTotal([null]), null);
  assert.deepEqual(costTotal([{ usd: 1, tokens: 10 }, { usd: 0.5, tokens: 5 }]), { usd: 1.5, tokens: 15 });
  assert.deepEqual(costTotal([{ usd: 1, tokens: 10 }, { usd: null, tokens: 5 }]), { usd: 1, tokens: 15, partial: true });
  assert.deepEqual(costTotal([{ usd: null, tokens: 5 }, { usd: null, tokens: 7 }]), { usd: null, tokens: 12 });
  assert.deepEqual(costTotal([{ usd: 1, tokens: 10, partial: true }, null]), { usd: 1, tokens: 10, partial: true });
});

test("kitScore writes one record per ticket atomically with title, kind and size; untracked runs use the branch", t => {
  const f = fixture(t), previous = { root: process.env.KIT_ROOT, main: process.env.KIT_MAIN_ROOT };
  process.env.KIT_MAIN_ROOT = f.main;
  t.after(() => {
    for (const [key, value] of [["KIT_ROOT", previous.root], ["KIT_MAIN_ROOT", previous.main]] as const)
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
  });
  const ticket = "docs/wayfinder/demo/build/tickets/03-third.md";
  writeFileSync(join(f.root, ticket), "---\ntitle: \"Third piece\"\ntype: task (AFK)\nstatus: open\n---\n\n## Files\n");
  writeFileSync(join(f.root, "docs/wayfinder/demo/build/README.md"),
    "| Slice | Size | Builder |\n| --- | --- | --- |\n| [02 Other](tickets/02-other.md) | S | opencode |\n| [03 Third](tickets/03-third.md) | M–L | claude |\n\n" +
    "| Slice | Builder | Size |\n| --- | --- | --- |\n| [04 Later](tickets/04-later.md) | claude | L |\n| [05 Last](tickets/05-last.md) | sol | XL |\n");
  const evidence = join(f.main, ".scratch/reviews/demo-01/20261025T100000Z");
  mkdirSync(evidence, { recursive: true });
  writeFileSync(join(evidence, "result.md"), "REVIEW_STATUS: complete\nDefects:\nSpec:\n- a.ts:1 P1 fault: wrong\nStandards: none\nValidation gaps: Add a test.\nOptional nits: none\n");
  writeFileSync(join(evidence, "run.log"), `${claudeResult}\n`);
  kitScore({ ticket, root: f.root }, record => { scoreReview(record, evidence); record.rounds = 1; });
  const record: ScoreRecord = JSON.parse(readFileSync(join(f.records, "03-third.json"), "utf8"));
  assert.equal(record.ticket, ticket); assert.equal(record.title, "Third piece"); assert.equal(record.kind, "task (AFK) M–L");
  // A later row of a second table reads Size from that table's own header.
  const last = "docs/wayfinder/demo/build/tickets/05-last.md";
  writeFileSync(join(f.root, last), "---\ntitle: Last\ntype: task\n---\n");
  kitScore({ ticket: last, root: f.root }, () => {});
  assert.equal(JSON.parse(readFileSync(join(f.records, "05-last.json"), "utf8")).kind, "task XL");
  assert.equal(record.rounds, 1); assert.equal(record.reviews.length, 1);
  assert.deepEqual(record.reviews[0].counts.kind, { fault: 1, ticket: 0, race: 0, style: 0, unsorted: 0, gap: 1 });
  assert.deepEqual(record.cost, { build: null, review: { usd: 0.57, tokens: 14 + 5786 + 245282 + 50640 + 2341 + 16 } });
  // A second write of the same review replaces its entry and cost; nothing is counted twice.
  kitScore({ ticket, root: f.root }, current => scoreReview(current, evidence));
  const again = JSON.parse(readFileSync(join(f.records, "03-third.json"), "utf8"));
  assert.equal(again.reviews.length, 1); assert.equal(again.cost.review.usd, 0.57);
  assert.deepEqual(readdirSync(f.records).filter(name => name.includes(".tmp")), []);
  kitScore({ branch: "build/x-01", root: f.root }, current => { current.rounds = 3; });
  assert.equal(JSON.parse(readFileSync(join(f.main, ".scratch/scoreboard/_untracked/build%2Fx-01.json"), "utf8")).rounds, 3);
  assert.equal(scoreMap("docs/work/04-other.md"), "_untracked");
  assert.equal(existsSync(join(f.main, ".scratch/scoreboard/_untracked")), true);
});

test("cardNamed reads the one card a text names, and nothing that only looks like one", () => {
  for (const [text, key] of [["release/tools-580-labels-panels", "TOOLS-580"], ["build/VID-7", "VID-7"], ["File it (TOOLS-646), then TOOLS-646 again", "TOOLS-646"], ["t3/lookup_idea-44", "IDEA-44"],
    ["build/x-01", ""], ["release/vr-2026-11-26", ""], ["release/kit-2026-12-24", ""], ["mytools-12", ""], ["tools-12b", ""], ["tools-0", ""], ["TOOLS-1 and IDEA-2", ""], ["", ""], [undefined, ""]] as const)
    assert.equal(cardNamed(text), key, String(text));
});

test("cardNamed also reads the project's own board, and no other", () => {
  assert.equal(cardNamed("build/kit-12-names", { own: "KIT" }), "KIT-12");
  assert.equal(cardNamed("build/kit-12-names"), "");
  assert.equal(cardNamed("KIT-12 after TOOLS-3", { own: "KIT" }), "");
  assert.equal(cardNamed("release/kit-2026-12-24", { own: "KIT" }), "", "a date is no card");
  assert.equal(cardNamed("release/kit-20261224", { own: "KIT" }), "");
});

test("cardNamed reads a card of every Orbit board in capitals, and never an ordinary word with a number", () => {
  const boards = { own: "EDITOR", keys: ["TOOLS", "AKIT", "CHAT", "STUDIO", "EDITOR"] };
  for (const [text, key] of [["Move the button (AKIT-122)", "AKIT-122"], ["fix/CHAT-2", "CHAT-2"], ["build/gm-lead-editor-100", "EDITOR-100"], ["fix/tools-7", "TOOLS-7"],
    ["fix/chat-2", ""], ["release/studio-3-panels", ""], ["NEW-4", ""], ["AKIT-1 and CHAT-2", ""], ["chat-2 for AKIT-1", "AKIT-1"]] as const)
    assert.equal(cardNamed(text, boards), key, text);
});

test("a project's board is the one in its settings, else the Orbit board with its folder's name", t => {
  const f = fixture(t), state = mkdtempSync(join(tmpdir(), "kit-boards-"));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const env = { XDG_STATE_HOME: state };
  assert.deepEqual(orbitBoards(f.root, f.main, env), { own: undefined, keys: [] }, "no saved list yet");
  saveOrbitBoards([{ key: "FRAME", name: basename(f.main).toUpperCase(), id: "1" }, { key: "CHAT", name: "chat" }], env);
  assert.deepEqual(orbitBoards(f.root, f.main, env), { own: "FRAME", keys: ["FRAME", "CHAT"] });
  writeFileSync(join(state, "agent-kit/orbit-boards.json"), "broken");
  assert.deepEqual(orbitBoards(f.root, f.main, env), { own: undefined, keys: [] }, "a broken list never stops a command");
});

test("a writer that waited while the record moved to its card goes on with that record", async t => {
  const f = fixture(t), board = join(f.main, ".scratch/scoreboard"), old = join(board, "_untracked/fix%2Fnames.json"), moved = join(board, "TOOLS-7/fix%2Fnames.json");
  mkdirSync(join(board, "_untracked"), { recursive: true }); mkdirSync(join(board, "TOOLS-7"));
  writeFileSync(old, JSON.stringify({ rounds: 1 }));
  mkdirSync(`${old}.lock`); writeFileSync(join(`${old}.lock`, "owner"), `${process.pid} ${Date.now()}\n`);
  const child = spawn(process.execPath, ["--input-type=module", "-e", `const { kitScore } = await import(${JSON.stringify(pathToFileURL(resolve("kit-lib.mjs")).href)});
process.stdout.write("ready"); kitScore({ branch: "fix/names", root: ${JSON.stringify(f.root)} }, record => { record.rounds += 1; });`],
    { env: { ...kitEnv(), KIT_MAIN_ROOT: f.main }, stdio: ["ignore", "pipe", "inherit"] });
  await once(child.stdout, "data");
  await new Promise(done => setTimeout(done, 300));
  renameSync(old, moved); rmSync(`${old}.lock`, { recursive: true });
  assert.equal((await once(child, "exit"))[0], 0);
  assert.equal(JSON.parse(readFileSync(moved, "utf8")).rounds, 2);
  assert.equal(existsSync(old), false);
});

test("pieces without a name of their own never pile up on one card", t => {
  const f = fixture(t), previous = process.env.KIT_MAIN_ROOT, board = join(f.main, ".scratch/scoreboard");
  process.env.KIT_MAIN_ROOT = f.main;
  t.after(() => { if (previous === undefined) delete process.env.KIT_MAIN_ROOT; else process.env.KIT_MAIN_ROOT = previous; });
  const add = (record: ScoreRecord) => { record.rounds += 1; };
  kitScore({ branch: "unknown", root: f.root }, add);
  kitScore({ branch: "unknown", about: ["TOOLS-5"], root: f.root }, add);
  kitScore({ branch: "unknown", root: f.root }, add);
  assert.equal(JSON.parse(readFileSync(join(board, "_untracked/unknown.json"), "utf8")).rounds, 2);
  assert.equal(JSON.parse(readFileSync(join(board, "TOOLS-5/unknown.json"), "utf8")).rounds, 1);
});

test("a piece in no map is filed under the card its branch or PR names, and its earlier record moves with it", t => {
  const f = fixture(t), previous = process.env.KIT_MAIN_ROOT, board = join(f.main, ".scratch/scoreboard");
  process.env.KIT_MAIN_ROOT = f.main;
  t.after(() => { if (previous === undefined) delete process.env.KIT_MAIN_ROOT; else process.env.KIT_MAIN_ROOT = previous; });
  const rounds = (path: string) => JSON.parse(readFileSync(join(board, path), "utf8")).rounds;
  const add = (record: ScoreRecord) => { record.rounds += 1; };
  // The branch names it, and wins from the PR text.
  kitScore({ branch: "fix/tools-646-names", about: ["IDEA-3"], root: f.root }, add);
  assert.equal(rounds("TOOLS-646/fix%2Ftools-646-names.json"), 1);
  // First unknown, then the PR's title names the card: one record goes on, in the card's folder.
  kitScore({ branch: "fix/names", root: f.root }, add);
  assert.equal(rounds("_untracked/fix%2Fnames.json"), 1);
  kitScore({ branch: "fix/names", about: ["File reviews", "- First\n- Second (IDEA-9)"], root: f.root }, add);
  assert.equal(rounds("IDEA-9/fix%2Fnames.json"), 2);
  assert.equal(existsSync(join(board, "_untracked/fix%2Fnames.json")), false);
  // A later writer without the PR text (kit ux) finds the same record.
  kitScore({ branch: "fix/names", root: f.root }, add);
  assert.equal(rounds("IDEA-9/fix%2Fnames.json"), 3);
  // A text that names two cards names none.
  kitScore({ branch: "fix/both", about: ["TOOLS-1 and TOOLS-2"], root: f.root }, add);
  assert.equal(rounds("_untracked/fix%2Fboth.json"), 1);
  // PR text can place today's brief, but cannot identify another branch's brief by filename.
  const brief = { ticket: "brief.md", root: f.root };
  writeFileSync(join(f.root, brief.ticket), "A generic brief\n");
  kitScore({ ...brief, branch: "fix/other" }, add);
  const report = f.run("_untracked", "--json");
  assert.equal(report.status, 0, report.stderr);
  assert.match(report.stdout, /"piece": "brief"/);
  assert.doesNotMatch(report.stdout, /untrackedBranch|fix\/other/);
  kitScore({ ...brief, branch: "fix/current", about: ["TOOLS-700"] }, add);
  assert.equal(rounds("TOOLS-700/brief.json"), 1);
  assert.equal(rounds("_untracked/brief.json"), 1);
  kitScore({ ...brief, branch: "fix/different", card: "TOOLS-702" }, add);
  assert.equal(rounds("TOOLS-702/brief.json"), 1);
  assert.equal(rounds("_untracked/brief.json"), 1);
  mkdirSync(join(f.root, "other"));
  writeFileSync(join(f.root, "other/brief.md"), "Another brief\n");
  kitScore({ ...brief, ticket: "other/brief.md", branch: "fix/other", card: "TOOLS-705" }, add);
  assert.equal(rounds("TOOLS-705/brief.json"), 1);
  assert.equal(rounds("_untracked/brief.json"), 1);
  kitScore({ ...brief, branch: "fix/other", card: "TOOLS-701" }, add);
  assert.equal(rounds("TOOLS-701/brief.json"), 2);
  assert.equal(existsSync(join(board, "_untracked/brief.json")), false);
  // Neither a mixed record nor one from before the branch was saved has a clear owner.
  kitScore({ ...brief, branch: "fix/a" }, add);
  kitScore({ ...brief, branch: "fix/b" }, add);
  kitScore({ ...brief, branch: "fix/b", card: "TOOLS-703" }, add);
  assert.equal(rounds("TOOLS-703/brief.json"), 1);
  assert.equal(rounds("_untracked/brief.json"), 2);
  writeFileSync(join(board, "_untracked/brief.json"), JSON.stringify({ ticket: brief.ticket, rounds: 4 }));
  kitScore({ ...brief, branch: "fix/a" }, add);
  kitScore({ ...brief, branch: "fix/a", card: "TOOLS-704" }, add);
  assert.equal(rounds("TOOLS-704/brief.json"), 1);
  assert.equal(rounds("_untracked/brief.json"), 5);
});

test("scoreReview reads a notes-only result.md without findings.json as zero counts, not unreadable", t => {
  const f = fixture(t);
  const evidence = join(f.dir, "review");
  mkdirSync(evidence, { recursive: true });
  writeFileSync(join(evidence, "result.md"), "REVIEW_STATUS: complete\nDefects:\nStandards:\nNo section of CODING_STANDARDS.md applies to this change.\nValidation gaps: none.\nOptional nits: none.\n");
  const record: Pick<ScoreRecord, "reviews" | "costs"> = { reviews: [], costs: {} };
  scoreReview(record, evidence);
  assert.equal(record.reviews.length, 1);
  assert.equal("unreadable" in record.reviews[0], false);
  assert.deepEqual(record.reviews[0].counts, {
    kind: { fault: 0, ticket: 0, race: 0, style: 0, unsorted: 0, gap: 0 },
    severity: { P0: 0, P1: 0, P2: 0, P3: 0, none: 0, gap: 0 },
  });
});

test("a scoreboard write failure prints one problem line and never throws", t => {
  const f = fixture(t), previous = process.env.KIT_MAIN_ROOT;
  process.env.KIT_MAIN_ROOT = join(f.dir, "blocked");
  t.after(() => { if (previous === undefined) delete process.env.KIT_MAIN_ROOT; else process.env.KIT_MAIN_ROOT = previous; });
  writeFileSync(join(f.dir, "blocked"), "a file where the main root should be");
  const errors: string[] = [], original = console.error;
  console.error = (...args: unknown[]) => { errors.push(args.join(" ")); };
  try {
    assert.doesNotThrow(() => kitScore({ branch: "build/x-01", root: f.root }, record => { record.rounds = 1; }));
    assert.doesNotThrow(() => kitScore({ branch: "build/x-01", root: f.root }, () => { throw new Error("second"); }));
  } finally { console.error = original; }
  assert.equal(errors.length, 1); assert.match(errors[0], /^problem: scoreboard /);
});

test("a writer leaves a lock it no longer owns in place", t => {
  const f = fixture(t), saved = process.env.KIT_MAIN_ROOT;
  process.env.KIT_MAIN_ROOT = f.main;
  t.after(() => { if (saved === undefined) delete process.env.KIT_MAIN_ROOT; else process.env.KIT_MAIN_ROOT = saved; });
  const lock = join(f.main, ".scratch/scoreboard/_untracked/build%2Fx-02.json.lock"), other = `${process.pid + 1} ${Date.now()}\n`;
  // While this writer works, another command has taken the lock over: its lock must survive this writer's release.
  kitScore({ branch: "build/x-02", root: f.root }, record => {
    record.rounds = 1;
    rmSync(lock, { recursive: true }); mkdirSync(lock); writeFileSync(join(lock, "owner"), other);
  });
  assert.equal(readFileSync(join(lock, "owner"), "utf8"), other);
});

test("parallel writers to one record lose no update; a lock held past the wait is one problem line", async t => {
  const f = fixture(t), library = pathToFileURL(resolve("kit-lib.mjs")).href;
  const writer = (name: string, wait = "5000", umask = "") => new Promise<{ status: number | null; stderr: string }>((accept, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e",
      `${umask ? `process.umask(${umask});` : ""}const { kitScore } = await import(${JSON.stringify(library)});
kitScore({ branch: "build/x-01", root: ${JSON.stringify(f.root)} }, record => { record.phases.push({ name: ${JSON.stringify(name)}, start: "", end: "", exit: 0 }); });`],
    { env: { ...kitEnv(), KIT_MAIN_ROOT: f.main, ASE_SCORE_LOCK_MS: wait }, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
    child.once("error", reject); child.once("close", status => accept({ status, stderr }));
  });
  const results = await Promise.all(Array.from({ length: 8 }, (_, index) => writer(`writer-${index}`)));
  for (const result of results) assert.equal(result.stderr, "");
  const path = join(f.main, ".scratch/scoreboard/_untracked/build%2Fx-01.json");
  const names = (): string[] => JSON.parse(readFileSync(path, "utf8")).phases.map((phase: { name: string }) => phase.name).sort();
  assert.deepEqual(names(), Array.from({ length: 8 }, (_, index) => `writer-${index}`).sort());
  // A lock left by a dead command is taken over; so is one with no owner after ten waits.
  const dead = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" }).stdout;
  mkdirSync(`${path}.lock`); writeFileSync(`${path}.lock/owner`, `${dead} ${Date.now()}\n`);
  const abandoned = await writer("after-dead", "100");
  assert.equal(abandoned.stderr, ""); assert.ok(names().includes("after-dead"));
  assert.equal(existsSync(`${path}.lock`), false);
  mkdirSync(`${path}.lock`); utimesSync(`${path}.lock`, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
  const old = await writer("after-old", "100");
  assert.equal(old.stderr, ""); assert.ok(names().includes("after-old"));
  // A live owner's fresh lock is held: one problem line, nothing written.
  mkdirSync(`${path}.lock`); writeFileSync(`${path}.lock/owner`, `${process.pid} ${Date.now()}\n`);
  const held = await writer("late", "100");
  assert.equal(held.status, 0); assert.match(held.stderr, /^problem: scoreboard lock .+ is held/);
  assert.equal(names().includes("late"), false);
  // So is an old one: a live owner's lock is never taken over, however long it has been held.
  utimesSync(`${path}.lock`, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
  const waited = await writer("late-old", "100");
  assert.match(waited.stderr, /^problem: scoreboard lock .+ is held/);
  assert.equal(names().includes("late-old"), false);
  assert.match(readFileSync(`${path}.lock/owner`, "utf8"), new RegExp(`^${process.pid} `));
  rmSync(`${path}.lock`, { recursive: true });
  // An owner file that cannot be written (a read-only lock folder) leaves no lock behind.
  if (process.getuid?.() !== 0) {
    const unwritable = await writer("unwritable", "100", "0o222");
    assert.match(unwritable.stderr, /^problem: scoreboard /); assert.equal(existsSync(`${path}.lock`), false);
    const started = Date.now(), next = await writer("after-unwritable", "5000");
    assert.equal(next.stderr, ""); assert.ok(names().includes("after-unwritable"));
    assert.ok(Date.now() - started < 4_000, "the next write does not wait for the lock");
  }
});


test("real kit review records its review: evidence folder, model, counts and the review's Claude cost", t => {
  const f = fixture(t), bin = join(f.dir, "bin");
  mkdirSync(bin);
  const report = "REVIEW_STATUS: complete\nDefects:\nSpec:\n- file.txt:1 P2 fault: wrong\nStandards: none\nValidation gaps: Add a test.\nOptional nits: none\n";
  // A fake claude CLI: one JSON result naming the requested model, with a reported cost.
  writeFileSync(join(bin, "claude"), `#!/usr/bin/env node
const args = process.argv.slice(2), model = args[args.indexOf("--model") + 1];
require("node:fs").readFileSync(0, "utf8");
console.log(JSON.stringify({ type: "result", subtype: "success", result: ${JSON.stringify(report)}, session_id: "s-1", total_cost_usd: 0.42,
  usage: { input_tokens: 10, output_tokens: 5 }, modelUsage: { [model]: { inputTokens: 10, outputTokens: 5 } } }));
`, { mode: 0o755 });
  const git = (...args: string[]) => {
    const result = spawnSync("git", ["-C", f.root, ...args], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  };
  const ticket = "docs/wayfinder/demo/build/tickets/01-x.md";
  testRepo(f.root, "-b", "build/x-01"); git("config", "user.name", "Test"); git("config", "user.email", "test@example.com");
  writeFileSync(join(f.root, "file.txt"), "base\n"); git("add", "-A"); git("commit", "-m", "base");
  writeFileSync(join(f.root, ticket), "---\ntitle: X\ntype: task\n---\n\n## Files\n- `file.txt`\n\n## Done when\n- Works.\n");
  writeFileSync(join(f.root, "file.txt"), "changed\n"); git("add", "-A"); git("commit", "-m", "change");
  const result = spawnSync(process.execPath, [resolve("tests/support/review-test-cli.mjs"), "--commit", "HEAD", "--ticket", ticket], {
    cwd: f.root, encoding: "utf8", timeout: 20_000,
    env: { ...kitEnv(), PATH: `${bin}:${process.env.PATH}`, KIT_ROOT: f.root, KIT_MAIN_ROOT: f.main, ASE_OWNER: "demo-01",
      ASE_REVIEW_MODEL: "claude-opus-5-5", ASE_AGENT_CLI: "", ASE_AGENT_TIMEOUT: "10s" },
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const evidence = / evidence (.+)$/m.exec(result.stdout)?.[1];
  assert.ok(evidence, result.stdout);
  const findings = JSON.parse(readFileSync(join(evidence, "findings.json"), "utf8"));
  const record: ScoreRecord = JSON.parse(readFileSync(join(f.records, "01-x.json"), "utf8"));
  assert.equal(record.reviews.length, 1);
  assert.equal(record.reviews[0].dir, evidence);
  assert.equal(record.reviews[0].model, findings.model);
  assert.deepEqual(record.reviews[0].counts, findings.counts);
  assert.equal(record.reviews[0].counts?.kind.fault, 1);
  assert.deepEqual(record.cost, { build: null, review: { usd: 0.42, tokens: 15 } });
});

// The fixture build: six records, eleven build tickets and a map ticket, a feedback log with five corrections and
// one line of an unknown kind, and five finished builds whose time order (bravo, charlie, delta, alpha, echo) is not
// their names' order; echo's log has lost its heading.
function pageFixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "kit-score-page-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "work"), main = join(dir, "main"), source = resolve("tests/fixtures/scoreboard");
  cpSync(join(source, "wayfinder"), join(root, "docs/wayfinder"), { recursive: true });
  cpSync(join(source, "records"), join(main, ".scratch/scoreboard/demo"), { recursive: true });
  settings(root);
  const run = (...args: string[]) => spawnSync("bash", [kit, "score", ...args], { cwd: root, encoding: "utf8", timeout: 10_000,
    env: { ...kitEnv(), KIT_ROOT: root, KIT_MAIN_ROOT: main, ASE_SKIP_DOCTOR: "1" } });
  return { dir, root, main, run };
}

const sections = (html: string) => [...html.matchAll(/<section aria-labelledby="[^"]+"><h2 id="[^"]+">([^<]+)<\/h2><p class="caption">([^<]*)<\/p>/g)]
  .map(match => ({ title: match[1], caption: match[2] }));

test("kit score --html writes one self-contained page from the records, tickets and feedback logs", t => {
  const f = pageFixture(t), result = f.run("demo", "--html"), path = join(f.main, ".scratch/scoreboard/demo/page.html");
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(result.stdout, `page: ${path}\nRESULT: ok score demo 6 pieces\n`);
  const html = readFileSync(path, "utf8");
  // Every section in order, each with a one-sentence caption.
  assert.deepEqual(sections(html).map(item => item.title), ["Where the build is", "What reviews caught", "What Lex had to correct", "Ladder", "Builders"]);
  for (const { title, caption } of sections(html)) assert.match(caption, /^[A-Z0-9].{20,}\.$/, title);
  // Self-contained: no external URLs, nothing loaded or linked.
  assert.doesNotMatch(html, /https?:|\/\/[\w.-]+\.|\b(src|href)=|@import|url\(/i);
  assert.match(html, /<style>/); assert.match(html, /prefers-color-scheme: dark/); assert.match(html, /<svg /);
  // Plain words: no severity codes.
  assert.doesNotMatch(html, /\bP[0-3]\b/);
  // Feedback text and ticket titles are escaped.
  assert.match(html, /&#60;b&#62;x&#60;\/b&#62; &#38; &#34;y&#34;.*Fix: ticket 08, A &#60;i&#62;b&#60;\/i&#62; \(open\)/);
  assert.doesNotMatch(html, /<\/?[bi]>/);
  // Where: merged 01 and 02, closed 05 (a queued merge with no SHA) and closed 07 are done; 03 runs; 04 waits on Lex;
  // 12 needs info, so it waits on Lex too; 06 and 08 have not started; the map-level ticket 09 is not a piece, nor are
  // the dropped (wontfix) 10, which has a record, and 11, which has none.
  // The dropped record (an hour of building and a fault) is left out of every section and the header.
  const tiles = Object.fromEntries([...html.matchAll(/data-state="(\w+)"(?: data-some)?><span class="value">(\d+)/g)].map(match => [match[1], Number(match[2])]));
  assert.deepEqual(tiles, { done: 4, running: 1, lex: 2, waiting: 2 });
  assert.doesNotMatch(html, /Dropped after a slice/);
  assert.match(html, /<p>5 pieces recorded · made /);
  assert.equal(sections(html)[0].caption, "4 of 9 pieces done, 2 waiting on Lex; the longest, Trim the toolbar, took 55 minutes, most of it building.");
  // Reviews: 1 + 2 + 4 found in three pieces (gaps are not problems), the declined style finding lighter; a tie names both
  // kinds. 02's declined finding has no kind and no unsorted finding to sit in, so neither the bars nor the totals count it.
  assert.equal(sections(html)[1].caption, "Over every review round, reviews caught 9 problems across 3 pieces, 2 of them serious; " +
    "real faults and mismatches with the ticket were the most common, and the builder declined 1 with a reason (lighter).");
  assert.match(html, /data-key="style" data-light style="flex-grow:100" title="Style: 1 declined"/);
  assert.equal([...html.matchAll(/data-light style=/g)].length, 1);
  assert.match(html, /<th scope="rowgroup" colspan="6">Settings panel spacing<\/th><\/tr><tr><td>1<\/td><td>0<\/td><td>0<\/td><td>0<\/td><td>0<\/td><td>0<\/td>/);
  assert.match(html, /1 serious · 2 minor · 1 style · 1 fix round/);
  // Corrections: each with its fix as text (a PR link would be an external URL, and a ticket link would not resolve
  // from .scratch), naming the fix ticket's title and state, whether a build ticket or a map ticket (../tickets/).
  // The line of an unknown kind is left out of the count and the bars, and the caption says so.
  assert.equal(sections(html)[2].caption, "Lex corrected 5 things in this build; 1 still has no fix (lines of the log that could not be read are left out).");
  assert.doesNotMatch(html, /a mistyped kind/);
  assert.match(html, /hover jumps on the tiles.*Fix: ticket 06, Calmer hover on tiles \(open\)/);
  assert.match(html, /labels wrap in the panel.*Fix: ticket 09, Shorter panel labels \(open\)/);
  // Each kind's bar is its share of all corrections: one of five.
  assert.equal([...html.matchAll(/inline-size:20%"><span data-key="single"/g)].length, 5);
  assert.match(html, /No fix yet/); assert.match(html, /Fixed in PR #12/);
  // Ladder: in time order bravo had a UX correction, then charlie (workflow), delta and alpha (fault) count: 3 of 5.
  // Echo's unreadable log is left out rather than counted as clean, and the caption says so.
  assert.match(html, /Builds in a row without a UX correction: <strong>3 of 5<\/strong>/);
  assert.match(sections(html)[3].caption, /^3 of 5 builds in a row without a UX correction; this build has 3 UX corrections so far; 1 finished build with a feedback log that could not be read is not counted\.$/);
  assert.match(html, /<li aria-current="step"><span class="rung">Rung 1<\/span>/);
  // Builders: per kind and builder; under ten pieces of a kind, no advice.
  assert.match(html, /<h3>task \(AFK\) M <span>3 pieces<\/span><\/h3>/);
  assert.match(html, /<h3>task \(AFK\) S <span>2 pieces<\/span><\/h3>/);
  assert.match(html, /<dt>gpt-6.1-sol<\/dt><dd><span>1<\/span> piece<\/dd><dd><span>39<\/span> min \(median\)<\/dd><dd><span>0<\/span> fix rounds a piece<\/dd><dd><span>1<\/span> findings a piece<\/dd><dd><span>120k tokens<\/span> a piece/);
  assert.doesNotMatch(html, /To bring to Lex/);
  // --out writes elsewhere; --json keeps stdout to the data and prints the page line on stderr.
  const out = join(f.dir, "elsewhere/page.html"), both = f.run("demo", "--html", "--out", out, "--json");
  assert.equal(both.status, 0, both.stderr);
  assert.ok(both.stdout.startsWith("{")); assert.equal(both.stderr, `page: ${out}\n`);
  assert.equal(sections(readFileSync(out, "utf8")).length, 5);
  for (const args of [["--html"], ["demo", "--out", out], ["demo", "--html", "--out"]]) assert.equal(f.run(...args).status, 2, args.join(" "));
  // A current log that lost its heading: nothing counted, and the caption says lines were left out.
  writeFileSync(join(f.root, "docs/wayfinder/demo/build/feedback.md"), "# Feedback: demo\n\n- 2026-10-25 · fault · \"x\" · after release: no · fix: open\n");
  assert.equal(f.run("demo", "--html").status, 0);
  assert.equal(sections(readFileSync(path, "utf8"))[2].caption, "Lex has not corrected anything in this build yet (lines of the log that could not be read are left out).");
  // A mistyped map fails like --snapshot and writes no page.
  const typo = f.run("demp", "--html");
  assert.equal(typo.status, 1); assert.match(typo.stdout, /^RESULT: fail score no map demp \(docs\/wayfinder\/demp\)$/m);
  assert.equal(existsSync(join(f.main, ".scratch/scoreboard/demp")), false);
});

test("kit score --html --snapshot writes both files, and the page counts the snapshot as a finished build", t => {
  const f = pageFixture(t), result = f.run("demo", "--html", "--snapshot");
  const snapshot = join(f.root, "docs/wayfinder/demo/build/scoreboard.json"), path = join(f.main, ".scratch/scoreboard/demo/page.html");
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(result.stdout, `snapshot: docs/wayfinder/demo/build/scoreboard.json\npage: ${path}\nRESULT: ok score demo 6 pieces\n`);
  const data = JSON.parse(readFileSync(snapshot, "utf8")), html = readFileSync(path, "utf8");
  assert.equal(data.map, "demo"); assert.equal(data.pieces.length, 6);
  assert.ok(html.startsWith("<!doctype html>")); assert.doesNotMatch(html, /"pieces":/);
  // Demo's own log has a line of an unknown kind, so as a finished build it is left out like echo.
  assert.match(sections(html)[3].caption, /^3 of 5 builds .+; 2 finished builds with a feedback log that could not be read are not counted\.$/);
});

test("the builder advice appears only once a kind has ten pieces, and the ladder moves by its rules", () => {
  const piece = (index: number, who: string, findings: Counts, usd: number | null, partial = false) => ({ piece: `${index}-p`, ticket: null, title: `Piece ${index}`,
    kind: "task S", who, builder: null, phases: [], rounds: 0, reviews: [], cost: { build: { usd, tokens: 1000, ...partial ? { partial: true as const } : {} }, review: null },
    landed: null, minutes: 10, findings }) satisfies PagePiece;
  const pieces = (count: number) => Array.from({ length: count }, (_, index) =>
    index % 2 ? piece(index, "cheap-model", { fault: 2 }, 0.1) : piece(index, "careful-model", {}, 1));
  const html = (count: number) => scorePage({ data: { map: "demo", pieces: pieces(count), feedback: null } satisfies PageData });
  assert.doesNotMatch(html(9), /To bring to Lex/);
  assert.match(html(10), /<strong>To bring to Lex:<\/strong> careful-model builds task S best \(0 findings a piece\); cheap-model builds it cheapest \(\$0\.10 a piece\)\./);
  assert.match(scorePage({ data: { map: "demo", pieces: pieces(10).map(item => ({ ...item, who: "careful-model" })), feedback: null } satisfies PageData }),
    /careful-model builds task S best and cheapest \(1 finding, \$0\.55 a piece\)\./);
  // Dollars that leave out runs show as a floor, and a floor is never the cheapest.
  const floors = pieces(10).map((item, index) => index % 2 ? piece(index, "floor-model", { fault: 2 }, 0.5, true) : item);
  const floored = scorePage({ data: { map: "demo", pieces: floors, feedback: null } satisfies PageData });
  assert.match(floored, /<dt>floor-model<\/dt>.*?<dd><span>&#62;=\$0\.50<\/span> a piece<\/dd>/);
  assert.match(floored, /careful-model builds task S best and cheapest \(0 findings, \$1\.00 a piece\)\./);
  const build = (...kinds: [string, "yes" | "no"][]) => ({ map: "m", entries: kinds.map(([kind, afterRelease]) => ({ kind, afterRelease })) }) satisfies Build;
  const clean = Array.from({ length: 5 }, () => build());
  assert.deepEqual(ladder([]), { rung: 1, streak: 0, builds: 0, unreadable: 0 });
  assert.deepEqual(ladder(clean), { rung: 2, streak: 0, builds: 5, unreadable: 0 });
  assert.deepEqual(ladder([...clean, build(["fault", "no"], ["workflow", "no"])]), { rung: 2, streak: 1, builds: 6, unreadable: 0 });
  assert.deepEqual(ladder([...clean, build(["felt-wrong", "yes"])]), { rung: 1, streak: 0, builds: 6, unreadable: 0 });
  assert.deepEqual(ladder([build(["too-much", "yes"]), build()]), { rung: 1, streak: 1, builds: 2, unreadable: 0 });
  // An unreadable log neither counts as clean nor breaks the streak.
  const broken = { map: "m", entries: [], unreadable: true } satisfies Build;
  assert.deepEqual(ladder([build(), broken, build()]), { rung: 1, streak: 2, builds: 2, unreadable: 1 });
});

// One project in kit score --all's data: its numbers, or why it could not be read.
interface ProjectGroup { pieces: number; rounds: number; findings: Counts; landed: number }
type ProjectScore = { project: string; root: string | null; problem: string }
  | { project: string; root: string; builders: Record<string, ProjectGroup>; total: ProjectGroup & { corrections: number | null }; correctionsProblem?: string };

// Every file under a folder with its bytes and modified time, to prove a run left them as they were.
function snapshot(dir: string): Map<string, string> {
  const files = new Map<string, string>();
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    files.set(path, `${statSync(path).mtimeMs} ${readFileSync(path, "base64")}`);
  }
  return files;
}

test("kit score --all prints one table across the projects in projects.json, reads records in place and names an unreadable project", t => {
  const dir = mkdtempSync(join(tmpdir(), "kit-score-all-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const alpha = join(dir, "alpha"), beta = join(dir, "beta"), here = join(dir, "here"), out = join(dir, "out/all.html");
  const record = (builder: string, rounds: number, kind: Counts, sha?: string) => JSON.stringify({ ticket: null, title: null, kind: "task", builder: { model: builder, effort: "high", previousModels: [] },
    phases: [], rounds, reviews: [{ dir: "x", model: null, effort: null, counts: { kind, severity: {} }, declined: [] }], cost: null, costs: {}, landed: sha ? { pr: 1, sha } : null } satisfies ScoreRecord);
  const feedback = (count: number) => `# Feedback\n\n## Feedback\n\n${"- 2026-10-26 · fault · Lost a page · after release: no · fix: open\n".repeat(count)}`;
  // alpha: a git project whose feedback logs are read from its land branch, not the folder's uncommitted lines.
  mkdirSync(join(alpha, "scripts/agents"), { recursive: true });
  writeFileSync(join(alpha, "scripts/agents/kit.json"), JSON.stringify({ project: "alpha", branches: { land: "dev" }, maps: "maps" }));
  mkdirSync(join(alpha, "maps/one/build"), { recursive: true });
  writeFileSync(join(alpha, "maps/one/build/feedback.md"), feedback(2));
  const git = (repo: string, ...args: string[]) => {
    const result = spawnSync("git", ["-C", repo, "-c", "user.name=a", "-c", "user.email=a@example.test", ...args], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  };
  testRepo(alpha, "-b", "dev"); git(alpha, "add", "-A"); git(alpha, "commit", "-q", "-m", "base");
  // origin/dev wins over the local dev: origin has 3 lines, the local branch 2.
  testRepo(join(dir, "origin.git"), "--bare"); git(alpha, "remote", "add", "origin", join(dir, "origin.git"));
  writeFileSync(join(alpha, "maps/one/build/feedback.md"), feedback(3));
  git(alpha, "commit", "-q", "-am", "third"); git(alpha, "push", "-q", "origin", "dev"); git(alpha, "reset", "-q", "--hard", "HEAD~1");
  git(alpha, "checkout", "-q", "-b", "old");
  writeFileSync(join(alpha, "maps/one/build/feedback.md"), feedback(5));
  mkdirSync(join(alpha, ".scratch/scoreboard/one"), { recursive: true });
  writeFileSync(join(alpha, ".scratch/scoreboard/one/01-a.json"), record("claude-opus-5-5", 2, { fault: 1 }, "a".repeat(40)));
  writeFileSync(join(alpha, ".scratch/scoreboard/one/02-b.json"), record("gpt-6.1-sol", 1, { style: 2 }));
  // beta: a main folder without the settings file; the project this command runs in names its maps folder.
  mkdirSync(join(beta, "docs/wayfinder/two/build"), { recursive: true });
  writeFileSync(join(beta, "docs/wayfinder/two/build/feedback.md"), feedback(1));
  mkdirSync(join(beta, ".scratch/scoreboard/two"), { recursive: true });
  writeFileSync(join(beta, ".scratch/scoreboard/two/01-c.json"), record("claude-opus-5-5", 0, { ticket: 1 }, "b".repeat(40)));
  // gamma: a root inside a bigger repository reads its logs from the repository's top.
  const gamma = join(dir, "mono/site");
  mkdirSync(join(gamma, "scripts/agents"), { recursive: true });
  writeFileSync(join(gamma, "scripts/agents/kit.json"), JSON.stringify({ project: "gamma", branches: { land: "dev" }, maps: "maps" }));
  mkdirSync(join(gamma, "maps/three/build"), { recursive: true });
  writeFileSync(join(gamma, "maps/three/build/feedback.md"), feedback(4));
  testRepo(join(dir, "mono"), "-b", "dev"); git(join(dir, "mono"), "add", "-A"); git(join(dir, "mono"), "commit", "-q", "-m", "base");
  mkdirSync(join(gamma, ".scratch/scoreboard/three"), { recursive: true });
  writeFileSync(join(gamma, ".scratch/scoreboard/three/01-d.json"), record("claude-opus-5-5", 1, {}));
  settings(here);
  writeFileSync(join(here, "scripts/agents/kit.json"), JSON.stringify({ project: "beta", branches: { land: "dev" }, maps: "docs/wayfinder" }));
  mkdirSync(join(dir, "state/agent-kit"), { recursive: true });
  writeFileSync(join(dir, "state/agent-kit/projects.json"), JSON.stringify({ beta: { root: beta }, alpha: { root: alpha }, gone: { root: join(dir, "gone") }, gamma: { root: gamma } }));
  const before = snapshot(dir);
  const env = { ...kitEnv(), KIT_ROOT: here, KIT_MAIN_ROOT: here, ASE_SKIP_DOCTOR: "1", XDG_STATE_HOME: join(dir, "state") };
  const run = (...args: string[]) => spawnSync("bash", [kit, "score", "--all", ...args], { cwd: here, env, encoding: "utf8", timeout: 10_000 });

  const printed = run();
  assert.equal(printed.status, 0, printed.stdout + printed.stderr);
  assert.deepEqual(printed.stdout.trimEnd().split("\n").map(line => line.replace(/ +/g, " ")), [
    "score: all projects (4 projects, 4 pieces)",
    "project builder pieces rounds findings landed corrections",
    "alpha claude-opus-5-5 1 2 fault 1 1 -",
    "alpha gpt-6.1-sol 1 1 style 2 0 -",
    "alpha all builders 2 3 fault 1, style 2 1 3",
    "beta claude-opus-5-5 1 0 ticket 1 1 -",
    "beta all builders 1 0 ticket 1 1 1",
    "gamma claude-opus-5-5 1 1 none 0 -",
    "gamma all builders 1 1 none 0 4",
    `unreadable: gone (no folder ${join(dir, "gone")})`,
    "RESULT: ok score all 4 projects 4 pieces, 1 unreadable",
  ]);
  const data: { projects: ProjectScore[] } = JSON.parse(run("--json").stdout.split("\nRESULT:")[0]);
  assert.deepEqual(data.projects.map(item => item.project), ["alpha", "beta", "gamma", "gone"]);
  const [first, , , gone] = data.projects;
  assert.ok("total" in first && "problem" in gone);
  assert.deepEqual(first.total, { pieces: 2, rounds: 3, findings: { fault: 1, style: 2 }, landed: 1, corrections: 3 });
  assert.equal(gone.problem, `no folder ${join(dir, "gone")}`);
  const page = run("--html", "--out", out);
  assert.match(page.stdout, new RegExp(`^page: ${out}$`, "m"));
  const html = readFileSync(out, "utf8");
  for (const text of ["<h1>All projects</h1>", "alpha", "beta", "Projects that could not be read", `no folder ${join(dir, "gone")}`]) assert.ok(html.includes(text), text);
  assert.doesNotMatch(html, /https?:\/\//);
  // With --json the page line goes to stderr, so stdout is the data and the RESULT line.
  const both = run("--json", "--html", "--out", out);
  assert.equal(JSON.parse(both.stdout.split("\nRESULT:")[0]).projects.length, 4);
  assert.match(both.stderr, new RegExp(`^page: ${out}$`, "m"));
  assert.doesNotMatch(both.stdout, /^page:/m);
  rmSync(join(dir, "out"), { recursive: true });
  // Nothing in any project, the list or this checkout was copied, moved or changed.
  assert.deepEqual(snapshot(dir), before);

  // With no --out the page goes to the main root.
  assert.match(run("--html").stdout, new RegExp(`^page: ${join(here, ".scratch/scoreboard/all-projects.html")}$`, "m"));
  assert.ok(existsSync(join(here, ".scratch/scoreboard/all-projects.html")));

  // A feedback log that cannot be read leaves the project's numbers standing.
  if (process.getuid?.() !== 0) {
    chmodSync(join(beta, "docs/wayfinder"), 0o000);
    const blocked = run();
    chmodSync(join(beta, "docs/wayfinder"), 0o755);
    assert.match(blocked.stdout, /^beta +claude-opus-5-5 +1 +0 +ticket 1 +1 +-$/m);
    assert.match(blocked.stdout, /^beta +all builders +1 +0 +ticket 1 +1 +not read$/m);
    assert.match(blocked.stdout, /^corrections not read: beta \(.*EACCES/m);
  }

  // A project whose settings cannot be read keeps its numbers and says its corrections were not read.
  writeFileSync(join(here, "scripts/agents/kit.json"), JSON.stringify({ project: "here", branches: { land: "dev" } }));
  const unread = run();
  assert.match(unread.stdout, /^beta +all builders +1 +0 +ticket 1 +1 +not read$/m);
  assert.match(unread.stdout, /^corrections not read: beta \(no scripts\/agents\/kit\.json; /m);
  assert.match(run("--snapshot").stdout, /^RESULT: fail score --snapshot needs a map, not --all$/m);
  assert.match(run("demo").stdout, /^RESULT: fail score --all takes no map$/m);
  // No project list yet: nothing to read, and no failure.
  const none = spawnSync("bash", [kit, "score", "--all"], { cwd: here, env: { ...env, XDG_STATE_HOME: join(dir, "empty") }, encoding: "utf8", timeout: 10_000 });
  assert.deepEqual(none.stdout.trimEnd().split("\n"), [`score: no projects in ${join(dir, "empty/agent-kit/projects.json")}`, "RESULT: ok score all 0 projects 0 pieces"]);
  writeFileSync(join(dir, "state/agent-kit/projects.json"), "{");
  const broken = run();
  assert.equal(broken.status, 1);
  assert.match(broken.stdout, /^RESULT: fail score .*projects\.json is unreadable: /m);
});

test("the all-projects page lists an unreadable project apart and says when none could be read", () => {
  const html = allProjectsPage({ projects: [{ project: "gone", root: "/x", problem: "no folder /x" }] satisfies ProjectScore[], generated: new Date("2026-10-28T09:00:00Z") });
  assert.match(html, /No project could be read\./);
  assert.match(html, /<strong>gone<\/strong><span class="fix">no folder \/x<\/span>/);
  assert.doesNotMatch(html, /<table>/);
});

test("score reads old untracked branch records under the one card they name without rewriting them", t => {
  const f = fixture(t), old = join(f.main, ".scratch/scoreboard/_untracked");
  mkdirSync(old);
  const name = "chore%2Fsweep-paths-tools-646";
  for (const piece of [name, "fix%2Ftools-7-vid-8", "release%2F20261224"])
    writeFileSync(join(old, piece + ".json"), JSON.stringify({ rounds: 2 }));
  const card = f.run("TOOLS-646", "--json");
  assert.equal(card.status, 0, card.stderr);
  assert.match(card.stdout, /"piece": "chore%2Fsweep-paths-tools-646"/);
  const rest = f.run("_untracked", "--json");
  assert.doesNotMatch(rest.stdout, /sweep-paths/);
  assert.match(rest.stdout, /tools-7-vid-8/);
  assert.match(rest.stdout, /release%2F20261224/);
  assert.equal(readdirSync(old).length, 3);
});

test("score recognises the project's board even without a maps folder", t => {
  const f = fixture(t), old = join(f.main, ".scratch/scoreboard/_untracked");
  writeFileSync(join(f.root, "scripts/agents/kit.json"), JSON.stringify({
    project: "kit-score", branches: { land: "dev" }, orbit: { project: "DEMO" },
  }));
  mkdirSync(old);
  writeFileSync(join(old, "fix%2Fdemo-19.json"), JSON.stringify({ rounds: 2 }));
  const card = f.run("DEMO-19", "--json");
  assert.equal(card.status, 0, card.stderr);
  assert.match(card.stdout, /"piece": "fix%2Fdemo-19"/);
});
