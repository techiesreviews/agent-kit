import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createHash } from "node:crypto";
import test, { type TestContext } from "node:test";
import { kitEnv } from "./support/kit-env.ts";
import { kitMessagesToLexRule } from "../kit-lib.mjs";

// kit rulebook (kitchen-everywhere 20): the shared rulebook with the kit, then the project's extras.
const kit = resolve("kit");
const shared = "docs/kitchen.md";
const template = "docs/kitchen-extras-template.md";
const read = (path: string) => readFileSync(resolve(path), "utf8");

function rulebook(t: TestContext, settings: Record<string, unknown> | string | null, files: Record<string, string> = {}, ...args: string[]) {
  return rulebookWith(t, {}, settings, files, ...args);
}

function rulebookWith(t: TestContext, extra: NodeJS.ProcessEnv, settings: Record<string, unknown> | string | null, files: Record<string, string> = {}, ...args: string[]) {
  const root = mkdtempSync(join(tmpdir(), "kit-rulebook-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const json = typeof settings === "string" ? settings : JSON.stringify(settings);
  for (const [path, content] of Object.entries({ ...(settings ? { "scripts/agents/kit.json": json } : {}), ...files })) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  const env: NodeJS.ProcessEnv = { ...kitEnv(), KIT_ROOT: root };
  return { root, ...spawnSync(kit, ["rulebook", ...args], { cwd: root, env: { ...env, ...extra }, encoding: "utf8", timeout: 30_000 }) };
}

const project = { project: "p", branches: { land: "main" } };

test("an extras path may be absolute; without rulebookExtras only the shared part prints, saying so", t => {
  const own = rulebook(t, { ...project, rulebookExtras: "notes/extras.md" }, { "notes/extras.md": "# Own extras\n" });
  assert.equal(own.status, 0, own.stderr);
  assert.ok(own.stdout.endsWith(`\n# Own extras\nRESULT: ok rulebook shared and notes/extras.md\n`), own.stdout);
  assert.ok(own.stdout.startsWith(read(shared)));
  const absolute = join(own.root, "notes/extras.md");
  const elsewhere = rulebook(t, { ...project, rulebookExtras: absolute });
  assert.equal(elsewhere.status, 0, elsewhere.stdout);
  assert.ok(elsewhere.stdout.endsWith(`\n# Own extras\nRESULT: ok rulebook shared and ${absolute}\n`), elsewhere.stdout);
  // An empty rulebookExtras reads as unset, as it does for kit next.
  for (const settings of [project, { ...project, rulebookExtras: "" }]) {
    const none = rulebook(t, settings);
    assert.equal(none.status, 0, none.stderr);
    assert.equal(none.stdout, `${read(shared)}\nNo project extras: add "rulebookExtras" to scripts/agents/kit.json.\nRESULT: ok rulebook shared only\n`);
  }
});

test("files without a final newline still leave the RESULT line on its own line", t => {
  const own = rulebook(t, { ...project, rulebookExtras: "x.md" }, { "x.md": "# X" });
  assert.equal(own.status, 0, own.stderr);
  assert.equal(own.stdout, `${read(shared)}\n# X\nRESULT: ok rulebook shared and x.md\n`);
  const home = mkdtempSync(join(tmpdir(), "kit-rulebook-home-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  for (const name of ["kit.d", "kit-lib.sh", "kit-lib.mjs"]) symlinkSync(resolve(name), join(home, name));
  mkdirSync(join(home, "docs"));
  writeFileSync(join(home, "docs/kitchen.md"), "# Shared");
  const bare = rulebookWith(t, { KIT_HOME: home }, project);
  assert.equal(bare.status, 0, bare.stderr);
  assert.equal(bare.stdout, `# Shared\n\nNo project extras: add "rulebookExtras" to scripts/agents/kit.json.\nRESULT: ok rulebook shared only\n`);
});

test("a named extras file that is missing, or a folder, fails after the shared part", t => {
  for (const [path, files] of [["docs/gone.md", {}], ["docs", { "docs/x.md": "x\n" }]] as const) {
    const result = rulebook(t, { ...project, rulebookExtras: path }, files);
    assert.equal(result.status, 1, result.stdout);
    assert.ok(result.stdout.startsWith(read(shared)));
    assert.ok(result.stdout.endsWith(`RESULT: fail rulebook extras ${path} cannot be read\n`), result.stdout);
  }
});

test("a kit with no shared rulebook fails before printing anything", t => {
  const home = mkdtempSync(join(tmpdir(), "kit-rulebook-home-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  for (const name of ["kit.d", "kit-lib.sh", "kit-lib.mjs"]) symlinkSync(resolve(name), join(home, name));
  const result = rulebookWith(t, { KIT_HOME: home }, project);
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stdout, `RESULT: fail rulebook no shared rulebook at ${home}/docs/kitchen.md\n`);
});

test("settings it cannot read, broken or without jq, fail after the shared part instead of reading as no extras", t => {
  const broken = rulebook(t, "{ broken");
  assert.equal(broken.status, 1, broken.stderr);
  assert.ok(broken.stdout.startsWith(read(shared)));
  assert.match(broken.stdout, /\nRESULT: fail rulebook cannot read scripts\/agents\/kit\.json: jq: .+\n$/);
  // A PATH holding every command but jq.
  const bin = mkdtempSync(join(tmpdir(), "kit-rulebook-bin-"));
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  for (const folder of (process.env.PATH ?? "").split(":").filter(Boolean)) {
    let names: string[];
    try { names = readdirSync(folder); } catch { continue; }
    for (const name of names) {
      if (name === "jq") continue;
      // A dangling link in two PATH folders (some CI images have them) is already there the second time.
      try { symlinkSync(join(folder, name), join(bin, name)); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    }
  }
  const noJq = rulebookWith(t, { PATH: bin }, { ...project, rulebookExtras: "x.md" }, { "x.md": "# X\n" });
  assert.equal(noJq.status, 1, noJq.stderr);
  assert.equal(noJq.stdout, `${read(shared)}RESULT: fail rulebook cannot read scripts/agents/kit.json without jq; install jq\n`);
});

test("kit rulebook takes no arguments and answers --help", t => {
  const extra = rulebook(t, project, {}, "more");
  assert.equal(extra.status, 2);
  assert.equal(extra.stderr, "Usage: kit rulebook\n");
  assert.equal(extra.stdout, "RESULT: fail rulebook unknown argument more\n");
  const help = rulebook(t, project, {}, "--help");
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /^Usage: kit rulebook\n.*rulebookExtras/s);
});

/** GitHub's heading anchors: punctuation dropped, spaces to dashes, a repeat numbered. */
function anchors(markdown: string): string[] {
  // Heading anchors, plus explicit `<a id="…">` ones the rulebook keeps for renamed headings (AGENTS.md);
  // code fences only show markup, so no heading or anchor inside one counts, nor an anchor in a code span.
  const text = markdown.replace(/^(```|~~~)[^\n]*\n[\s\S]*?^\1[^\n]*$/gm, "");
  const seen = new Map<string, number>();
  return [...text.split("\n").filter(line => /^#+ /.test(line)).map(line => {
    const base = line.replace(/^#+ /, "").toLowerCase().replace(/[^\w\- ]/g, "").replace(/ /g, "-");
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    return count ? `${base}-${count}` : base;
  }), ...[...text.replace(/(`+)[^`\n][\s\S]*?\1/g, "").matchAll(/<a (?:id|name)="([^"]+)"/g)].map(match => match[1])];
}

test("a renamed heading's old anchor counts only as a real <a id>, not one shown in code", () => {
  const link = "See [the old name](#old-name).\n";
  assert.ok(anchors(`## New name\n<a id="old-name"></a>\n\n${link}`).includes("old-name"));
  assert.deepEqual(anchors("## The `kit pr` step\n"), ["the-kit-pr-step"]);
  assert.ok(!anchors(`## New name\n\n${link}`).includes("old-name"));
  assert.ok(!anchors(`## New name\nKeep it as \`<a id="old-name"></a>\` beside it.\n\n${link}`).includes("old-name"));
  assert.ok(!anchors(`## New name\n\n\`\`\`html\n<a id="old-name"></a>\n## Old name\n\`\`\`\n\n${link}`).includes("old-name"));
});

test("every relative link and anchor in the rulebook and its extras template resolves inside the kit", () => {
  for (const path of [shared, template]) {
    for (const [, target] of read(path).matchAll(/\]\(([^)\s]+)\)/g)) {
      if (/^https?:/.test(target)) continue;
      const [file, anchor] = target.split("#");
      const full = file ? resolve(dirname(path), file) : resolve(path);
      assert.ok(existsSync(full), `${path}: missing ${target}`);
      if (anchor) assert.ok(anchors(readFileSync(full, "utf8")).includes(anchor), `${path}: no heading for ${target}`);
    }
  }
});

test("kit rulebook prints the house rules from the 2026-10-30 retros under House rules", t => {
  const run = rulebook(t, project);
  assert.equal(run.status, 0, run.stderr);
  const house = run.stdout.split("\n## House rules\n")[1]?.split("\n## ")[0] ?? "";
  for (const rule of ["Plain English", "Private repos land directly on main", "Kit changes are cards on the Orbit board", "A build's tests stay in the project", "Always-loaded files stay short"])
    assert.ok(house.includes(`- **${rule}`), `House rules lack "${rule}"`);
  // Where kit cards go (Lex, 2026-12-04: the Orbit board, no longer the kitchen-everywhere board).
  for (const words of ["card on the Orbit board", "retires the 2026-10-30 rule"])
    assert.ok(house.replace(/\n\s+/g, " ").includes(words), `the board rule lacks ${words}`);
  assert.ok(!house.includes("kitchen-everywhere/build"), "House rules still send kit changes to the kitchen-everywhere board");
});

test("kit rulebook: builds run as T3 helper threads, LexTop work goes through T3's environment link, and reviews run at high", t => {
  const run = rulebook(t, project);
  assert.equal(run.status, 0, run.stderr);
  const house = (run.stdout.split("\n## House rules\n")[1]?.split("\n## ")[0] ?? "").replace(/\n\s+/g, " ");
  const rule = house.split("- **Builds run as T3 helper threads**")[1]?.split("\n- **")[0] ?? "";
  assert.ok(rule, "House rules lack \"Builds run as T3 helper threads\"");
  for (const words of ["`delegate_task`", "`isolation: \"worktree\"`", "LexTop", "environment link", "`target.environmentId`", "Codex alone", "LexTop alone"])
    assert.ok(rule.includes(words), `the T3 rule lacks ${words}`);
  // Main reviews run Opus at high effort (Lex, 2026-11-13).
  assert.match(run.stdout, /^\| Review, every change \| `claude-opus-5-5`, high \|/m);
});

test("the shared rulebook names no editor-only fact and links only inside the kit", () => {
  const text = read(shared);
  for (const fact of ["src/main.ts", "npm run", "kit preview", "kit shots", "kit specs", "kit size", "features.md", "deploy:techies",
    "NATIVE-PROJECT", "native-site-editor", "iPhone", "`dev`", "dev worktree", "origin/dev", "software-factory", "its contact sheet"])
    assert.ok(!text.includes(fact), `the shared rulebook names ${fact}; move it to the extras`);
  for (const [, target] of text.matchAll(/\]\(([^)\s#]+)[^)]*\)/g)) {
    if (/^https?:/.test(target)) continue;
    assert.ok(resolve(dirname(shared), target).startsWith(`${resolve(".")}/`), `${target} leaves the kit`);
  }
  // kit brief reads these two rows; their first backticked word is the model.
  assert.match(text, /^\| Builder, every build \| `claude-[^`]+`/m);
  assert.match(text, /^\| Review, every change \| `claude-[^`]+`/m);
});

test("kit rulebook prints the Messages to Lex rule, the one source briefs and kit init copy", t => {
  const run = rulebook(t, project);
  assert.equal(run.status, 0, run.stderr);
  const rule = run.stdout.split("\n## Messages to Lex\n")[1]?.split("\n## ")[0] ?? "";
  for (const words of ["Start with the question, or what he must do", "recommendation", "Short, plain, full sentences", "Number the choices", "He asks if he wants more context", "SHAs"])
    assert.ok(rule.includes(words), `the Messages to Lex rule lacks "${words}"`);
  assert.match(rule, /<!-- messages-to-lex:start v\d+ -->\n[\s\S]+\n<!-- messages-to-lex:end -->/);
  // The House rules list points to it.
  assert.match(run.stdout.split("\n## House rules\n")[1]?.split("\n## ")[0] ?? "", /\*\*Messages to Lex\*\*[\s\S]*\(#messages-to-lex\)/);
});

test("this repo's AGENTS.md carries the rulebook's current Messages to Lex rule, at its version", () => {
  const { version, rule } = kitMessagesToLexRule(resolve("."));
  assert.ok(read("AGENTS.md").includes(`<!-- messages-to-lex:start v${version} -->\n${rule}\n<!-- messages-to-lex:end -->`), "AGENTS.md: copy the rule and its version from docs/kitchen.md");
});

test("the Messages to Lex rule's text changes only with a new version (projects update their copy by version)", () => {
  // Changing the text? Raise the version in docs/kitchen.md and AGENTS.md, then add the new version and hash here.
  const hashes: Record<number, string> = { 1: "0756a810b421006273dd9f346a878c9bce51f03330ca3fc8865bf555124d4590",
    2: "740a1faacc70c98ab7181b57571f9807d3358a938739ceb2d9a3dc5859a22d6d" };
  const { version, rule } = kitMessagesToLexRule(resolve("."));
  assert.equal(createHash("sha256").update(rule).digest("hex"), hashes[version], `the rule's text changed but version v${version} did not`);
});

test("the Messages to Lex rule wins over the whole rulebook, names the status-note exception, and step 6 points to it", () => {
  const text = read(shared).replace(/\n\s+/g, " ");
  for (const words of ["wins over every other line of this rulebook for what a message to him holds and how it reads",
    "The two-line status notes (the after-merge note, the Board drive's check-in) keep their two-line shape (done, then running/next); when the lead passes them on, anything he must answer or do goes first",
    "a two-line plain note to Lex (see [Messages to Lex](#messages-to-lex))"])
    assert.ok(text.includes(words), `the rulebook lacks: ${words}`);
});

test("the rulebook lets a direct project go live mid-week without \"ship it\", and says what the lead tells Lex about his two sites", () => {
  const text = read(shared).replace(/\n\s+/g, " ");
  for (const words of ["goes live mid-week, as soon as the gates `kit pr` applies to that change pass, without Lex's \"ship it\"", "techies-reviews and lexvd-site, the lead tells Lex in plain words right after each change goes live",
    "`kit rollback <first commit> [<last commit>]`", "cuts a branch at origin/main, runs `git revert --no-edit <first>^..<last>` there and lands it with `kit pr`", "the project's `checks` are the gate", "A direct project (`branches.direct`) is the exception: the release does not wait for his go", "a direct project's own site excepted", "(a direct project has no release to wait for)", "through the same gates as any `kit pr`", "belongs in its `checks` (which `kit pr` runs for code-size changes; docs and CSS changes run lighter steps, so a check that must guard those needs a CI workflow on pull requests); otherwise the lead runs it right after the merge, rolls the change back if it fails", "The exception is a direct project (`branches.direct`): it has no release step and needs no \"ship it\"",
    "a direct project goes live on its own merge", "not in a direct project, whose landing branch is live"])
    assert.ok(text.includes(words), `the rulebook lacks: ${words}`);
});

test("the release step's direct-project line says which steps a docs-only or CSS change skips, as step 6 does", () => {
  const text = read(shared).replace(/\n\s+/g, " ");
  const station = text.slice(text.indexOf("### 7. His go"), text.indexOf("**Release check:**"));
  assert.ok(station.includes("its merge into main is the release as soon as the project's `checks` pass for a code-size change (docs and CSS changes run lighter steps) and the review passes"), station);
  assert.ok(!station.includes("as soon as checks and review pass"), "step 7 still says only 'checks and review pass'");
});

test("the documented rollback works on commits landed by rebase: it puts main back to its earlier tree", () => {
  const dir = mkdtempSync(join(tmpdir(), "kit-rollback-"));
  try {
    const git = (...args: string[]) => {
      const run = spawnSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" });
      assert.equal(run.status, 0, run.stderr);
      return run.stdout.trim();
    };
    git("init", "-q", "-b", "main");
    writeFileSync(join(dir, "a.txt"), "one\n"); git("add", "."); git("commit", "-qm", "start");
    // A two-commit branch lands on main by rebase (gh pr merge --rebase): new commits, no merge commit.
    git("checkout", "-qb", "work");
    writeFileSync(join(dir, "a.txt"), "two\n"); git("commit", "-qam", "one change");
    writeFileSync(join(dir, "b.txt"), "new\n"); git("add", "."); git("commit", "-qm", "another");
    // Main moved on meanwhile, so the rebase really rewrites the commits.
    git("checkout", "-q", "main"); writeFileSync(join(dir, "c.txt"), "later\n"); git("add", "."); git("commit", "-qm", "main moved");
    const earlier = git("rev-parse", "HEAD^{tree}");
    git("rebase", "main", "work"); git("checkout", "-q", "main"); git("merge", "-q", "--ff-only", "work");
    const landed = git("rev-list", "--reverse", "main", "^" + git("rev-parse", "main~2")).split("\n");
    assert.equal(landed.length, 2);
    git("revert", "--no-edit", `${landed[0]}^..${landed[1]}`);
    assert.equal(git("rev-parse", "HEAD^{tree}"), earlier);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the rulebook holds the Review loop rule once, versioned, with its rules and a House rules pointer", t => {
  const run = rulebook(t, project);
  assert.equal(run.status, 0, run.stderr);
  const rule = run.stdout.split("\n## Review loop\n")[1]?.split("\n## ")[0] ?? "";
  assert.match(rule, /<!-- review-loop:start v\d+ -->\n[\s\S]+\n<!-- review-loop:end -->/);
  for (const words of ["Resources, not counts: reviews have no fixed round, project or weekly count ceiling", "Stop early: a round that returns only nits",
    "Round 1 reviews everything", "marks every old id", "One reviewer at a time", "starts no subagents", "GPT through Codex first", "Claude Opus, or Claude Sonnet when Opus built the change", "GPT may review since 2026-11-09", "kit review --second gpt", "never a silent swap",
    "downgrades the rare-path ones", "The ledger (id, severity, outcome)", "never guessed", "disputed after two replies", "a busy or stalled loop is never approval",
    "Reviewed with review-loop: N rounds with <model>. Verdict: approved"])
    assert.ok(rule.replace(/\n\s*/g, " ").includes(words), `the Review loop rule lacks "${words}"`);
  // GPT may review since 2026-11-09 (Lex): the old ban is gone from the whole rulebook.
  assert.doesNotMatch(run.stdout, /never (?:an )?OpenAI|no OpenAI reviews/);
  assert.doesNotMatch(rule, /3 fix rounds|once per PR|Budget: 3/);
  assert.match(run.stdout.split("\n## House rules\n")[1]?.split("\n## ")[0] ?? "", /\*\*Review loop\*\*[\s\S]*\(#review-loop\)/);
  assert.equal((run.stdout.match(/## Review loop\n/g) ?? []).length, 1);
});

test("the Review loop rule promises only what happens: an incomplete review is rejected, rerun by hand; its known limits are listed", t => {
  const run = rulebook(t, project);
  const text = run.stdout.replace(/\n\s*/g, " ");
  assert.ok(text.includes("rejected as incomplete (`kit review` exits 1 and nothing reuses it): run `kit review` again"));
  assert.ok(!/is run again|and is run again/.test(text.split("## Review loop")[1]?.split("## Who cooks")[0] ?? ""), "no promise that the kit runs it again");
  assert.ok(text.includes("Known limits of the review loop today (waived follow-ups)"));
  assert.ok(text.includes('"disputed after two replies" is not detected'));
});

// Trim release 2 (TOOLS-235, Lex 2026-11-14): the twelve stations folded into the road's steps. Other projects link into
// this file by heading and their gates check those links against the kit (AGENTS.md), so every anchor the rulebook had
// before the trim still resolves.
const anchorsBeforeTrim = ["the-kitchen", "the-road-six-steps-and-the-grill", "house-rules", "messages-to-lex", "review-loop",
  "who-cooks-pins-from-2026-10-22", "stations", "1-idea", "2-map-and-questions", "3-mock-up-before-any-visible-build", "4-tickets",
  "5-hand-out", "6-build", "7-checks", "8-review", "9-land", "10-after-a-merge-note-scoreboard", "11-lexs-end-check", "12-release",
  "skills-map", "weekly-routines", "tuesday-review", "what-waits-for-lex", "small-chores-on-free-models", "ux-confidence-ladder"];

test("the shorter rulebook keeps every heading anchor other projects link to, and names the road's seven steps in detail", () => {
  const text = read(shared), found = anchors(text);
  for (const anchor of anchorsBeforeTrim) assert.ok(found.includes(anchor), `the rulebook lost #${anchor}`);
  const steps = [...text.matchAll(/^### (\d+)\. (.+)$/gm)].map(([, number, name]) => `${number}. ${name}`);
  assert.deepEqual(steps, ["1. Card", "2. Grill", "3. Prototype", "4. Build and prove", "5. Land", "6. Lex tries it", "7. His go"]);
  // Before the trim: 550 lines, 7786 words. The road, its steps and pointers to the README and --help keep it about a third shorter.
  const lines = text.split("\n").length, words = text.split(/\s+/).filter(Boolean).length;
  assert.ok(lines < 430 && words < 5600, `the rulebook has ${lines} lines and ${words} words; the trim keeps it under 430 and 5600`);
});

test("the rulebook sends no one to the cut factory: kit slice, fix, next and heartbeat appear only where it says they were cut", () => {
  const lines = read(shared).split("\n").filter(line => /kit (slice|fix|next|heartbeat)\b|kit next --start/.test(line));
  assert.deepEqual(lines.filter(line => !/was cut on 2026-11-15/.test(line)), []);
  assert.equal(lines.length, 1, lines.join("\n"));
});

test("a project's extras row with the old builder name still sets the builder pin", t => {
  const root = mkdtempSync(join(tmpdir(), "kit-rulebook-pins-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "extras.md"), "| Builder, every slice | `claude-sonnet-5-5`, high | old row name |\n");
  const pins = (extras?: string) => spawnSync(process.execPath, ["--input-type=module", "-e",
    `import { kitRulebookPins } from ${JSON.stringify(resolve("kit-lib.mjs"))}; console.log(JSON.stringify(kitRulebookPins(${JSON.stringify(root)}, ${JSON.stringify(extras ? { rulebookExtras: extras } : {})})));`],
  { env: kitEnv(), encoding: "utf8" });
  const shared = pins();
  assert.equal(shared.status, 0, shared.stderr);
  assert.deepEqual(JSON.parse(shared.stdout), { builder: "claude-opus-5-5", reviewer: "claude-opus-5-5" });
  const old = pins("extras.md");
  assert.equal(old.status, 0, old.stderr);
  assert.deepEqual(JSON.parse(old.stdout), { builder: "claude-sonnet-5-5", reviewer: "claude-opus-5-5" });
});

test("the rulebook's never-push rule names the one exception, a notes list (TOOLS-578)", () => {
  const never = read(shared).split("\n").findIndex(line => line.startsWith("- **Never:** a raw `git push` to the release branch"));
  assert.ok(never >= 0, "docs/kitchen.md: the never-push rule");
  const rule = read(shared).split("\n").slice(never, never + 5).join(" ");
  assert.match(rule, /directPush\.paths/, "docs/kitchen.md: the never-push rule names the notes list");
  assert.match(read(template), /directPush/, "the extras template names the notes list");
});
