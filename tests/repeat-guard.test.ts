import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { checkBranch, findRepeats, repeatChecks } from "../repeat-guard.mjs";
import { kitEnv } from "./support/kit-env.ts";

const guard = resolve("repeat-guard.mjs");
const line = (path: string, text: string, number = 1) => ({ path, line: number, text });
const ids = (lines: { path: string, line: number, text: string }[]) => findRepeats(lines).map(found => found.check);

test("the guard names three checks, each with the rule a review cited and the fix", () => {
  assert.deepEqual(repeatChecks.map(check => check.id), ["fixed-wait", "silent-catch", "focus-outline"]);
  for (const check of repeatChecks) {
    assert.ok(check.rule.length > 10, check.id);
    assert.ok(check.fix.length > 10, check.id);
  }
});

test("a fixed wait in a script is found, unless the line says why", () => {
  assert.deepEqual(ids([line("tests/specs/editor.spec.ts", "  await page.waitForTimeout(500);")]), ["fixed-wait"]);
  assert.deepEqual(ids([line("e2e/a.mjs", "await page.waitForTimeout( 2000 )")]), ["fixed-wait"]);
  assert.deepEqual(ids([line("tests/specs/editor.spec.ts", "  await page.waitForTimeout(500); // the fade has no event to wait on")]), []);
  assert.deepEqual(ids([line("tests/specs/editor.spec.ts", "  await expect(page.getByRole('dialog')).toBeVisible();")]), []);
  // Prose and other files are not code.
  assert.deepEqual(ids([line("docs/notes.md", "never call waitForTimeout(500) in a spec")]), []);
});

test("a catch that throws the error away is found, unless the line says why", () => {
  for (const text of ["save().catch(() => {});", "save().catch(() => undefined);", "save().catch(() => null)", "save().catch(_ => {})",
    "save().catch((error) => { })", "try { a(); } catch {}", "try { a(); } catch (error) {}", "} catch { }"])
    assert.deepEqual(ids([line("src/app.ts", text)]), ["silent-catch"], text);
  for (const text of ["save().catch(() => {}); // a closed tab has nothing left to save", "} catch { /* the file went away: no change */ }",
    "save().catch(error => report(error));", "} catch (error) {", "save().catch(() => undefined) /* the lock is gone already */"])
    assert.deepEqual(ids([line("src/app.ts", text)]), [], text);
  // A link in a string is no comment.
  assert.deepEqual(ids([line("src/app.ts", "fetch('https://example.com').catch(() => {});")]), ["silent-catch"]);
});

test("a removed focus outline is found in styles and markup, unless a focus ring replaces it or the line says why", () => {
  for (const [path, text] of [["src/app.css", "button { outline: none; }"], ["src/app.scss", "  outline:0;"], ["src/App.tsx", "style={{ outline: 'none' }}"],
    ["src/App.vue", '<button class="focus:outline-none">'], ["index.html", "<style>a{outline: none}</style>"]])
    assert.deepEqual(ids([line(path, text)]), ["focus-outline"], text);
  for (const [path, text] of [["src/app.css", "button:focus:not(:focus-visible) { outline: none; }"],
    ["src/app.css", "button { outline: none; } /* the ring is a box-shadow on :focus-visible below */"],
    ["src/App.tsx", 'className="focus:outline-none focus-visible:ring-2"'], ["src/app.css", "outline: 2px solid var(--focus);"],
    ["src/app.css", "outline-offset: 0;"], ["src/app.ts", "const outline = 0;"], ["src/app.css", "outline: 0.15rem solid var(--focus);"]])
    assert.deepEqual(ids([line(path, text)]), [], text);
});

test("each finding names the file, the line, the check and the fix", () => {
  const [found] = findRepeats([line("src/app.ts", "save().catch(() => {});", 12)]);
  assert.equal(found.path, "src/app.ts");
  assert.equal(found.line, 12);
  assert.equal(found.check, "silent-catch");
  assert.match(found.problem, /^src\/app\.ts:12: silent-catch: /);
});

function repo(t: TestContext, files: Record<string, string>) {
  const directory = mkdtempSync(join(tmpdir(), "kit-repeat-guard-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const env = { ...kitEnv(), GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
  const git = (...args: string[]) => {
    const ran = spawnSync("git", args, { cwd: directory, env, encoding: "utf8" });
    assert.equal(ran.status, 0, ran.stderr);
  };
  git("init", "-q", "-b", "main");
  writeFileSync(join(directory, "old.ts"), "old().catch(() => {});\n");
  git("add", "-A");
  git("commit", "-qm", "base");
  git("switch", "-qc", "feature");
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(directory, path)), { recursive: true });
    writeFileSync(join(directory, path), text);
  }
  git("add", "-A");
  git("commit", "-qm", "change", "--allow-empty");
  return { directory, env, run: (...args: string[]) => spawnSync("node", [guard, ...args], { cwd: directory, env, encoding: "utf8" }) };
}

test("run on a branch, it reads only the lines the branch adds and passes a clean change", t => {
  const r = repo(t, { "src/app.ts": "export const app = 1;\n" });
  const ran = r.run("--base", "main");
  assert.equal(ran.status, 0, ran.stdout + ran.stderr);
  assert.match(ran.stdout, /^repeat-guard: 3 checks on 1 added line$/m);
  assert.match(ran.stdout, /RESULT: ok repeat-guard\n$/);
});

test("run on a branch, it fails on each repeat finding with its line and fix, and ends with one RESULT line", t => {
  const r = repo(t, { "src/app.ts": "export const a = 1;\nsave().catch(() => {});\n", "src/app.css": "a { outline: none; }\n" });
  const ran = r.run("--base", "main");
  assert.equal(ran.status, 1, ran.stdout + ran.stderr);
  assert.match(ran.stderr, /problem: src\/app\.ts:2: silent-catch: .+/);
  assert.match(ran.stderr, /problem: src\/app\.css:1: focus-outline: .+/);
  assert.doesNotMatch(ran.stderr, /old\.ts/);
  assert.match(ran.stdout, /RESULT: fail repeat-guard 2 repeat findings; fix each, say on its line why it stays, or list built or outside code in repeatGuard\.skip\n$/);
});

test("a file named in repeatGuard.skip, such as the guard's own test with made-up findings, is left out", t => {
  const r = repo(t, { "tests/guard.test.ts": "save().catch(() => {});\n", "src/app.ts": "save().catch(() => {});\n",
    "scripts/agents/kit.json": JSON.stringify({ repeatGuard: { skip: ["tests/guard.test.ts"] } }) });
  const ran = r.run("--base", "main");
  assert.equal(ran.status, 1, ran.stdout + ran.stderr);
  assert.match(ran.stderr, /problem: src\/app\.ts:1: silent-catch/);
  assert.doesNotMatch(ran.stderr, /guard\.test\.ts/);
  assert.match(ran.stdout, /^repeat-guard: left out \(repeatGuard\.skip\): tests\/guard\.test\.ts$/m);
});

test("a repeatGuard.skip that is not a list of repo paths fails with a plain line", t => {
  const r = repo(t, { "scripts/agents/kit.json": JSON.stringify({ repeatGuard: { skip: "tests" } }) });
  const ran = r.run("--base", "main");
  assert.equal(ran.status, 1, ran.stdout + ran.stderr);
  assert.match(ran.stderr, /problem: scripts\/agents\/kit\.json: repeatGuard\.skip must be a list of repo paths/);
});

test("a file whose name has a space or a non-English letter is read too", t => {
  const r = repo(t, { "src/my file.ts": "save().catch(() => {});\n", "src/café.ts": "save().catch(() => {});\n" });
  const ran = r.run("--base", "main");
  assert.equal(ran.status, 1, ran.stdout + ran.stderr);
  assert.match(ran.stderr, /problem: src\/my file\.ts:1: silent-catch/);
  assert.match(ran.stderr, /problem: src\/café\.ts:1: silent-catch/);
});

test("a Node script with no extension (a kit command) is read; a shell script with none is not", t => {
  const r = repo(t, { "bin/tool": "#!/usr/bin/env node\nsave().catch(() => {});\n", "bin/run": "#!/usr/bin/env bash\nsave().catch(() => {});\n" });
  const ran = r.run("--base", "main");
  assert.equal(ran.status, 1, ran.stdout + ran.stderr);
  assert.match(ran.stderr, /problem: bin\/tool:2: silent-catch/);
  assert.doesNotMatch(ran.stderr, /bin\/run/);
});

test("past 50 findings it shows 50 and counts the rest", t => {
  const bad = Array.from({ length: 60 }, () => "save().catch(() => {});").join("\n");
  const r = repo(t, { "src/app.ts": `${bad}\n` });
  const checked = checkBranch({ root: r.directory, base: "main", env: r.env });
  assert.equal(checked.count, 60);
  assert.equal(checked.problems.length, 51);
  assert.equal(checked.problems.at(-1), "10 more");
});

test("a folder in repeatGuard.skip leaves out the files under it; a path outside the repo is refused", t => {
  const r = repo(t, { "tests/fixtures/a.ts": "save().catch(() => {});\n",
    "scripts/agents/kit.json": JSON.stringify({ repeatGuard: { skip: ["tests/fixtures/"] } }) });
  const ran = r.run("--base", "main");
  assert.equal(ran.status, 0, ran.stdout + ran.stderr);
  assert.match(ran.stdout, /^repeat-guard: left out \(repeatGuard\.skip\): tests\/fixtures\/a\.ts$/m);
  for (const bad of ["../x", "/abs"]) {
    const refused = repo(t, { "scripts/agents/kit.json": JSON.stringify({ repeatGuard: { skip: [bad] } }) }).run("--base", "main");
    assert.equal(refused.status, 1, bad);
    assert.match(refused.stderr, /problem: scripts\/agents\/kit\.json: repeatGuard\.skip must be a list of repo paths/, bad);
  }
});

test("a settings file that does not parse is a settings problem, not an empty skip list", t => {
  const r = repo(t, { "scripts/agents/kit.json": "{ not json" });
  const ran = r.run("--base", "main");
  assert.equal(ran.status, 1, ran.stdout + ran.stderr);
  assert.match(ran.stderr, /problem: scripts\/agents\/kit\.json does not parse/);
  assert.match(ran.stdout, /RESULT: fail repeat-guard settings\n$/);
});

test("a base that does not exist fails with a plain line", t => {
  const ran = repo(t, {}).run("--base", "origin/nope");
  assert.equal(ran.status, 2, ran.stdout + ran.stderr);
  assert.match(ran.stdout, /RESULT: fail repeat-guard\n$/);
});

test("--help prints the usage and ends with a RESULT line", t => {
  const ran = repo(t, {}).run("--help");
  assert.equal(ran.status, 0);
  assert.match(ran.stdout, /Usage: repeat-guard\.mjs --base REF\nRESULT: ok repeat-guard help\n$/);
});

test("without --base it says how to run it", t => {
  const r = repo(t, {});
  const ran = r.run();
  assert.equal(ran.status, 2);
  assert.match(ran.stderr, /Usage: repeat-guard\.mjs --base REF/);
  assert.match(ran.stdout, /RESULT: fail repeat-guard usage\n$/);
});
