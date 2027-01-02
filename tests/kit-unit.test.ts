import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { kitEnv } from "./support/kit-env.ts";
import { gitCommonDir } from "../git-safety.mjs";
// @ts-expect-error The kit's helpers are plain JavaScript without declarations.
import { bwrapWorks, checkLock, outerLock, resetBwrapProbe } from "../key-guard.mjs";

const kit = resolve("kit");
function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "kit-unit-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = { ...kitEnv(), KIT_ROOT: root, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  delete env.NODE_TEST_CONTEXT;
  const put = (file: string, text: string) => {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  };
  const git = (...args: string[]) => {
    const output = spawnSync("git", args, { cwd: root, env, encoding: "utf8" });
    assert.equal(output.status, 0, output.stderr);
    return output.stdout.trim();
  };
  const body = `import test from "node:test";
import { appendFileSync, mkdirSync } from "node:fs";
test("selected test runs", () => { mkdirSync(".scratch", { recursive: true }); appendFileSync(".scratch/executed", "ran\\n"); });\n`;
  put("package.json", '{"type":"module"}');
  put(".gitignore", ".scratch/\nnode_modules/\n");
  put("src/leaf.ts", "export const value = 1;\n");
  put("src/middle.ts", 'export { value } from "./leaf.js";\n');
  put("tests/support/bridge.ts", 'import "../../src/middle.js";\n');
  put("scripts/helper.mjs", "export const helper = 1;\n");
  put("tests/hops.test.ts", 'import "./support/bridge.js";\n' + body);
  put("tests/helper.test.ts", 'import "../scripts/helper.mjs";\n' + body);
  put("tests/direct.test.ts", body);
  put("scripts/agents/kit.json", JSON.stringify({ project: "kit-unit", branches: { land: "dev" },
    unit: { run: "./node_modules/.bin/tsx --test --test-reporter=spec", files: "tests/*.test.ts" } }));
  symlinkSync(resolve("node_modules"), join(root, "node_modules"), "dir");
  // --affected reads the project's own import scan: here a small one over src/, tests/ and scripts/.
  put("scripts/agents/specs-affected.mjs", `export const graphFile = /^(src|tests|scripts)\\//;
export function importsOf(text) {
  return [...text.matchAll(/\\b(?:import|export)\\s+(?:[^;"'\`]*?\\s+from\\s*)?["']([^"']+)["']/g)].map(match => match[1]);
}
`);
  git("init", "--quiet", "--initial-branch=feature");
  git("config", "user.name", "Kit unit test");
  git("config", "user.email", "kit-unit@example.test");
  git("add", "."); git("commit", "--quiet", "-m", "base");
  const base = git("rev-parse", "HEAD");
  git("update-ref", "refs/remotes/origin/dev", base);
  const runWith = (extra: NodeJS.ProcessEnv, ...args: string[]) =>
    spawnSync(kit, ["unit", ...args], { cwd: root, env: { ...env, ...extra }, encoding: "utf8", timeout: 60_000 });
  const run = (...args: string[]) => runWith({}, ...args);
  const executed = () => existsSync(join(root, ".scratch/executed")) ? readFileSync(join(root, ".scratch/executed"), "utf8").trim().split("\n").length : 0;
  return { root, put, git, run, runWith, executed, body, base };
}
type Output = ReturnType<ReturnType<typeof fixture>["run"]>;
function result(output: Output, status: number, pattern: RegExp) {
  assert.equal(output.error, undefined);
  assert.equal(output.status, status, output.stderr + output.stdout);
  const lines = output.stdout.trimEnd().split("\n");
  assert.equal(lines.filter(line => line.startsWith("RESULT:")).length, 1, output.stdout);
  assert.match(lines.at(-1)!, pattern);
}

test("affected unit selection includes changed, staged and untracked tests; list runs nothing", t => {
  const f = fixture(t);
  f.put("tests/direct.test.ts", f.body + "// changed\n");
  f.git("add", "tests/direct.test.ts");
  f.put("tests/new.test.ts", f.body);
  const output = f.run("--affected", "--list");
  result(output, 0, /ok unit 2 selected \(list only\)/);
  assert.match(output.stdout, /tests\/direct.test.ts — changed/);
  assert.match(output.stdout, /tests\/new.test.ts — changed/);
  assert.doesNotMatch(output.stdout, /hops.test.ts|helper.test.ts/);
  assert.equal(f.executed(), 0);
  result(f.run("--affected"), 0, /ok unit 2\/2 \(2 files\) log /);
  assert.equal(f.executed(), 2);
});

test("affected unit selection follows three import hops and prints the path", t => {
  const f = fixture(t);
  f.put("src/leaf.ts", "export const value = 2;\n");
  const output = f.run("--affected");
  result(output, 0, /ok unit 1\/1 \(1 files\) log /);
  assert.match(output.stdout, /tests\/hops.test.ts — via tests\/support\/bridge.ts \(via src\/middle.ts \(imports src\/leaf.ts\)\)/);
  assert.equal(f.executed(), 1);
});

test("affected unit selection reaches scripts helpers and their direct import reason", t => {
  const f = fixture(t);
  f.put("scripts/helper.mjs", "export const helper = 2;\n");
  const output = f.run("--affected");
  result(output, 0, /ok unit 1\/1 \(1 files\) log /);
  assert.match(output.stdout, /tests\/helper.test.ts — imports scripts\/helper.mjs/);
});

test("docs-only diffs run nothing; base chooses the merge-base plus local changes", t => {
  const f = fixture(t);
  f.put("docs/note.md", "only docs\n");
  result(f.run("--affected"), 0, /ok unit none affected/);
  assert.equal(f.executed(), 0);
  f.put("src/leaf.ts", "export const value = 2;\n");
  f.git("add", "."); f.git("commit", "--quiet", "-m", "leaf");
  const head = f.git("rev-parse", "HEAD");
  f.git("update-ref", "refs/remotes/origin/dev", head);
  result(f.run("--affected"), 0, /none affected/);
  const output = f.run("--affected", "--base", f.base, "--list");
  result(output, 0, /1 selected/);
  assert.match(output.stdout, /hops.test.ts/);
  f.put("scripts/helper.mjs", "export const helper = 3;\n");
  result(f.run("--affected", "--base", f.base), 0, /ok unit 2\/2 \(2 files\) log /);
});

test("removed modules still select surviving importers; deleted tests are not run", t => {
  const f = fixture(t);
  rmSync(join(f.root, "src/leaf.ts"));
  rmSync(join(f.root, "tests/direct.test.ts"));
  const output = f.run("--affected", "--list");
  result(output, 0, /1 selected/);
  assert.match(output.stdout, /hops.test.ts/);
  assert.doesNotMatch(output.stdout, /direct.test.ts/);
});

test("explicit files and default full suite execute through unit.sh; failure status follows tests", t => {
  const f = fixture(t);
  result(f.run("tests/direct.test.ts"), 0, /ok unit 1\/1 \(1 files\) log /);
  result(f.run(), 0, /ok unit 3\/3 \(3 files\) log /);
  assert.equal(f.executed(), 4);
  f.put("tests/direct.test.ts", 'import test from "node:test"; test("fails", () => { throw new Error("deliberate failure"); });\n');
  const output = f.run("--affected");
  result(output, 1, /fail unit 0\/1 \(1 files\) log /);
  assert.match(output.stdout, /deliberate failure/);
});

test("unit help, listing and invalid options use the kit front door", t => {
  const f = fixture(t);
  const listing = spawnSync(kit, [], { env: kitEnv(), encoding: "utf8" });
  assert.match(listing.stdout, /unit\s+run focused unit tests/);
  const help = f.run("--help");
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /Usage: kit unit/);
  assert.doesNotMatch(help.stdout, /RESULT:/);
  for (const args of [["--wat"], ["--base"], ["--base", "HEAD"], ["--affected", "tests/direct.test.ts"], ["--affected", "--affected"], ["--list", "--list"], ["missing.test.ts"]]) {
    result(f.run(...args), 2, /fail unit /);
  }
  // A folder is no test file: the same usage error, before unit.sh starts.
  const folder = f.run("tests");
  result(folder, 2, /^RESULT: fail unit not a test file: tests$/);
  assert.match(folder.stderr, /^problem: not a test file: tests$/m);
  assert.match(folder.stderr, /Usage: kit unit/);
  assert.doesNotMatch(folder.stderr, /Usage: unit\.sh/);
  // A base git cannot find is a mistyped argument, like a missing named file: usage status, and the problem line names it.
  const base = f.run("--affected", "--base", "missing");
  result(base, 2, /^RESULT: fail unit base not found: missing$/);
  assert.match(base.stderr, /^problem: base not found: missing$/m);
  assert.match(base.stderr, /Usage: kit unit/);
  // A ref git finds that is not a commit is no base either.
  result(f.run("--affected", "--base", "HEAD^{tree}"), 2, /^RESULT: fail unit base not found: HEAD\^\{tree\}$/);
  // A real commit still passes the check.
  result(f.run("--affected", "--base", f.base, "--list"), 0, /^RESULT: ok unit /);
  assert.equal(f.executed(), 0);
});

test("a --base check git fails for another reason than a missing ref is a repo problem, without usage", t => {
  const f = fixture(t);
  rmSync(join(f.root, ".git"), { recursive: true, force: true });
  // The ceiling keeps git from finding a repository around the temporary folder.
  const output = f.runWith({ GIT_CEILING_DIRECTORIES: dirname(f.root) }, "--affected", "--base", "HEAD");
  result(output, 1, /^RESULT: fail unit git rev-parse failed: fatal: not a git repository/);
  assert.match(output.stderr, /^problem: git rev-parse failed: fatal: not a git repository[^\n]*$/m);
  assert.equal(output.stderr.split("\n").filter(line => line.startsWith("problem: ")).length, 1, output.stderr);
  // git's complaint stays on the one problem line rather than following a "Command failed" line.
  assert.doesNotMatch(output.stderr, /Command failed/);
  assert.doesNotMatch(output.stderr, /Usage:/);
  assert.equal(f.executed(), 0);
});

test("without the project's import scan --affected follows plain imports itself; no unit.files is said plainly", t => {
  const f = fixture(t);
  rmSync(join(f.root, "scripts/agents/specs-affected.mjs"));
  f.put("src/leaf.ts", "export const value = 2;\n");
  const output = f.run("--affected", "--list");
  result(output, 0, /ok unit 1 selected \(list only\)/);
  assert.match(output.stdout, /tests\/hops.test.ts — via tests\/support\/bridge.ts \(via src\/middle.ts \(imports src\/leaf.ts\)\)/);
  f.put("scripts/agents/kit.json", JSON.stringify({ project: "kit-unit", branches: { land: "dev" }, unit: { run: "node --test" } }));
  for (const args of [["--affected"], []]) {
    const output = f.run(...args);
    result(output, 1, /^RESULT: fail unit kit unit needs unit\.files in scripts\/agents\/kit\.json$/);
    assert.doesNotMatch(output.stderr, /Usage:/);
  }
  const env = { ...kitEnv(), KIT_ROOT: f.root };
  delete env.NODE_TEST_CONTEXT;
  const bare = spawnSync("bash", [resolve("unit.sh")], { cwd: f.root, env, encoding: "utf8", timeout: 60_000 });
  assert.equal(bare.status, 1, bare.stdout + bare.stderr);
  assert.equal(bare.stderr, "unit.sh: kit unit needs unit.files in scripts/agents/kit.json\n");
  // No unit.run: a settings problem too, so status 1, for named files as for none.
  f.put("scripts/agents/kit.json", JSON.stringify({ project: "kit-unit", branches: { land: "dev" }, unit: { files: "tests/*.test.ts" } }));
  for (const args of [["tests/direct.test.ts"], []]) {
    const output = spawnSync("bash", [resolve("unit.sh"), ...args], { cwd: f.root, env, encoding: "utf8", timeout: 60_000 });
    assert.equal(output.status, 1, output.stdout + output.stderr);
    assert.equal(output.stderr, "unit.sh needs unit.run in scripts/agents/kit.json\n");
  }
  // kit unit ends on that problem too, for named files as for none.
  for (const args of [["tests/direct.test.ts"], []]) {
    const output = f.run(...args);
    result(output, 1, /^RESULT: fail unit unit\.sh needs unit\.run in scripts\/agents\/kit\.json$/);
    assert.match(output.stderr, /^problem: unit\.sh needs unit\.run in scripts\/agents\/kit\.json$/m);
    assert.doesNotMatch(output.stderr, /Usage:/);
  }
  assert.equal(f.executed(), 0);
});

test("a land branch missing from origin fails --affected on one problem line naming git's complaint", t => {
  const f = fixture(t);
  f.git("update-ref", "-d", "refs/remotes/origin/dev");
  const output = f.run("--affected");
  result(output, 1, /^RESULT: fail unit git merge-base failed: fatal: \S/);
  assert.equal(output.stderr.split("\n").filter(line => line.startsWith("problem: ")).length, 1, output.stderr);
  assert.doesNotMatch(output.stderr, /Usage:|Command failed/);
  assert.equal(f.executed(), 0);
});

test("a bad ASE_UNIT_TIMEOUT_MS is a failure naming the variable, without either usage text", t => {
  const f = fixture(t);
  const output = f.runWith({ ASE_UNIT_TIMEOUT_MS: "abc" }, "tests/direct.test.ts");
  result(output, 1, /^RESULT: fail unit ASE_UNIT_TIMEOUT_MS must be a positive integer \(ms\)$/);
  assert.match(output.stderr, /^problem: ASE_UNIT_TIMEOUT_MS must be a positive integer \(ms\)$/m);
  assert.doesNotMatch(output.stderr, /Usage: kit unit/);
  assert.equal(f.executed(), 0);
});

test("a bad ASE_UNIT_CONCURRENCY is a failure naming the variable, without either usage text", t => {
  const f = fixture(t);
  const output = f.runWith({ ASE_UNIT_CONCURRENCY: "abc" }, "tests/direct.test.ts");
  result(output, 1, /^RESULT: fail unit ASE_UNIT_CONCURRENCY must be a positive integer$/);
  assert.match(output.stderr, /^problem: ASE_UNIT_CONCURRENCY must be a positive integer$/m);
  assert.doesNotMatch(output.stderr, /Usage: kit unit/);
  assert.equal(f.executed(), 0);
});

test("unit.sh stopping with no log and nothing on stderr keeps the plain no-log-path result", t => {
  const f = fixture(t);
  // A runner that kills unit.sh outright: no log line and no message.
  f.put("runner.sh", "kill -9 $PPID\n");
  f.put("scripts/agents/kit.json", JSON.stringify({ project: "kit-unit", branches: { land: "dev" }, unit: { run: "bash runner.sh", files: "tests/*.test.ts" } }));
  const output = f.run("tests/direct.test.ts");
  // A unit.sh killed by a signal kit unit does not name exits as a terminated one, 143.
  result(output, 143, /^RESULT: fail unit unit\.sh returned no log path$/);
  assert.match(output.stderr, /^problem: unit\.sh returned no log path$/m);
  assert.equal(f.executed(), 0);
});

test("a unit.files pattern matching nothing and a broken import scan fail without usage", t => {
  const f = fixture(t);
  const env = { ...kitEnv(), KIT_ROOT: f.root };
  delete env.NODE_TEST_CONTEXT;
  f.put("scripts/agents/kit.json", JSON.stringify({ project: "kit-unit", branches: { land: "dev" }, unit: { run: "node --test", files: "nomatch/*.test.ts" } }));
  const none = spawnSync("bash", [resolve("unit.sh")], { cwd: f.root, env, encoding: "utf8", timeout: 60_000 });
  assert.equal(none.status, 1, none.stdout + none.stderr);
  assert.equal(none.stderr, "unit.sh: no files match unit.files in scripts/agents/kit.json\n");
  // The project's own scan is the repo's code, not an argument: a syntax error in it is a failure.
  // The fixture's scan is a link to this repo's own; remove it so the broken copy is not written through the link.
  rmSync(join(f.root, "scripts/agents/specs-affected.mjs"));
  f.put("scripts/agents/specs-affected.mjs", "export const graphFile = ;\n");
  const scan = f.run("--affected", "--list");
  result(scan, 1, /^RESULT: fail unit /);
  assert.match(scan.stderr, /^problem: /m);
  assert.doesNotMatch(scan.stderr, /Usage:/);
  assert.equal(f.executed(), 0);
});

test("--affected falls back to the plain import scan for each part a project's specs-affected.mjs does not export", t => {
  // techies-prompter's specs-affected.mjs serves kit specs only (suite map, no graphFile or importsOf); kit unit crashed on it.
  const f = fixture(t);
  rmSync(join(f.root, "scripts/agents/specs-affected.mjs"));
  f.put("scripts/agents/specs-affected.mjs", "export const REACHES = {};\nexport const suitesFor = () => [];\n");
  f.put("src/leaf.ts", "export const value = 2;\n");
  const listed = f.run("--affected", "--list");
  result(listed, 0, /^RESULT: ok unit 1 selected \(list only\)$/);
  assert.match(listed.stdout, /^tests\/hops\.test\.ts — via tests\/support\/bridge\.ts/m);
  // A project scan that exports only importsOf keeps it and takes the default graph for the rest.
  rmSync(join(f.root, "scripts/agents/specs-affected.mjs"));
  f.put("scripts/agents/specs-affected.mjs", "export const importsOf = () => [];\n");
  const own = f.run("--affected", "--list");
  result(own, 0, /^RESULT: ok unit none affected$/);
  // A part that is there but of the wrong kind is the project's mistake: named, not guessed around.
  rmSync(join(f.root, "scripts/agents/specs-affected.mjs"));
  f.put("scripts/agents/specs-affected.mjs", "export const graphFile = \"src/\";\n");
  const wrong = f.run("--affected", "--list");
  result(wrong, 1, /^RESULT: fail unit scripts\/agents\/specs-affected\.mjs: graphFile must be a regular expression$/);
  rmSync(join(f.root, "scripts/agents/specs-affected.mjs"));
  f.put("scripts/agents/specs-affected.mjs", "export const importsOf = 1;\n");
  const notFunction = f.run("--affected", "--list");
  result(notFunction, 1, /^RESULT: fail unit scripts\/agents\/specs-affected\.mjs: importsOf must be a function$/);
});

test("unit.sh with no files runs only the tests its unit.files pattern matches", t => {
  const f = fixture(t);
  f.put("scripts/agents/kit.json", JSON.stringify({ project: "kit-unit", branches: { land: "dev" },
    unit: { run: "./node_modules/.bin/tsx --test --test-reporter=spec", files: "tests/d*.test.ts" } }));
  f.put("tests/direct.test.ts", f.body.replace("selected test runs", "direct test runs"));
  const env = { ...kitEnv(), KIT_ROOT: f.root };
  delete env.NODE_TEST_CONTEXT;
  const output = spawnSync("bash", [resolve("unit.sh")], { cwd: f.root, env, encoding: "utf8", timeout: 60_000 });
  assert.equal(output.status, 0, output.stdout + output.stderr);
  assert.match(output.stdout, /^pass 1, fail 0$/m);
  assert.equal(f.executed(), 1);
  // The one test that ran is tests/direct.test.ts's, the only file the pattern matches.
  const log = /^log: (.+)$/m.exec(output.stdout)![1];
  assert.match(readFileSync(join(f.root, log), "utf8"), /direct test runs/);
});

test("unit.sh with no files run from its own folder lists and sums the same suite as the absolute-path run", t => {
  const f = fixture(t);
  const agents = join(f.root, "scripts/agents");
  // The fixture's own copy of unit.sh and what it calls, so ./unit.sh resolves beside the fixture's kit.json.
  // The list follows the local imports of kit-lib.mjs and kit.d/unit; a new one there belongs here too.
  for (const file of ["unit.sh", "kit-lib.sh", "kit-lib.mjs", "atomic-write.mjs", "review-findings.mjs", "unit-summary.mjs", "kit.d"]) {
    cpSync(resolve(file), join(agents, file), { recursive: true });
  }
  for (const file of ["tests/hops.test.ts", "tests/helper.test.ts", "tests/direct.test.ts"]) f.put(file, f.body.replace("selected test runs", `${file} runs`));
  // No KIT_ROOT or KIT_LIB from the caller's kit: the copy finds its project from git's top folder.
  const env = { ...kitEnv(), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  for (const name of ["NODE_TEST_CONTEXT", "KIT_ROOT", "KIT_LIB"]) delete env[name];
  const suite = (command: string, args: string[], cwd: string) => {
    const output = spawnSync(command, args, { cwd, env, encoding: "utf8", timeout: 60_000 });
    assert.equal(output.status, 0, `${command} ${args.join(" ")}: ${output.stderr}${output.stdout}`);
    // The full suite runs from the project's top folder, so the log path is relative to it.
    const log = /^log: (.+)$/m.exec(output.stdout)![1];
    const ran = [...readFileSync(join(f.root, log), "utf8").matchAll(/(tests\/\w+\.test\.ts) runs/g)].map(match => match[1]);
    return { files: [...new Set(ran)].sort(), summary: output.stdout.replace(/^log: .+\n/m, "") };
  };
  const absolute = suite("bash", [join(agents, "unit.sh")], f.root);
  assert.deepEqual(absolute.files, ["tests/direct.test.ts", "tests/helper.test.ts", "tests/hops.test.ts"]);
  assert.match(absolute.summary, /^pass 3, fail 0$/m);
  assert.deepEqual(suite("./unit.sh", [], agents), absolute);
  assert.deepEqual(suite("bash", ["unit.sh"], agents), absolute);
  assert.deepEqual(suite("bash", ["../scripts/agents/unit.sh"], join(f.root, "tests")), absolute);
  // A relative path not starting with . under an exported CDPATH.
  env.CDPATH = f.root;
  assert.deepEqual(suite("bash", ["scripts/agents/unit.sh"], f.root), absolute);
  assert.equal(f.executed(), 15);
});

// techies-playground (research 04): lands on main, node --test, unit tests in several places and no import scan of its own.
test("unit.files patterns pick src/**/*.test.js for --affected and every pattern for the full suite under node --test", t => {
  const f = fixture(t);
  rmSync(join(f.root, "scripts/agents/specs-affected.mjs"));
  for (const file of ["tests/hops.test.ts", "tests/helper.test.ts", "tests/direct.test.ts"]) rmSync(join(f.root, file));
  const body = f.body.replace("selected test runs", "js test runs");
  f.put("scripts/agents/kit.json", JSON.stringify({ project: "techies-playground", branches: { land: "main", release: "main", ci: "main" },
    checks: { test: "npm test" }, unit: { run: "node --test", files: ["src/**/*.test.js", "scripts/*.test.mjs", "test/"] } }));
  f.put("src/blocks/math.js", "export const add = (a, b) => a + b;\n");
  f.put("src/blocks/math.test.js", 'import "./math.js";\n' + body);
  f.put("src/top.test.js", body);
  f.put("scripts/build.test.mjs", body);
  f.put("scripts/deep/skip.test.mjs", body);
  f.put("test/helpers/setup.js", body);
  // A folder pattern takes only the JavaScript node --test runs there, not a TypeScript helper beside it.
  f.put("test/helpers/setup.ts", "export const setup = 1;\n");
  f.put("test/notes.md", "not a test\n");
  f.git("add", "."); f.git("commit", "--quiet", "-m", "playground");
  f.git("update-ref", "refs/remotes/origin/main", f.git("rev-parse", "HEAD"));
  f.put("src/blocks/math.js", "export const add = (a, b) => b + a;\n");
  const output = f.run("--affected");
  result(output, 0, /ok unit 1\/1 \(1 files\) log /);
  assert.match(output.stdout, /^src\/blocks\/math.test.js — imports src\/blocks\/math.js$/m);
  assert.equal(f.executed(), 1);
  const all = f.run("--list");
  result(all, 0, /ok unit 4 selected \(list only\)/);
  assert.deepEqual(all.stdout.split("\n").filter(line => line.endsWith(" — all")),
    ["scripts/build.test.mjs — all", "src/blocks/math.test.js — all", "src/top.test.js — all", "test/helpers/setup.js — all"]);
  // unit.sh alone expands the same patterns.
  const env = { ...kitEnv(), KIT_ROOT: f.root };
  delete env.NODE_TEST_CONTEXT;
  const suite = spawnSync("bash", [resolve("unit.sh")], { cwd: f.root, env, encoding: "utf8", timeout: 60_000 });
  assert.equal(suite.status, 0, suite.stderr + suite.stdout);
  assert.match(suite.stdout, /pass 4, fail 0/);
  // Ignored build output matching a pattern is left out by both: unit.sh runs what kit unit lists.
  f.put(".gitignore", ".scratch/\nnode_modules/\nsrc/dist/\n");
  f.put("src/dist/x.test.js", 'import test from "node:test"; test("ignored output", () => { throw new Error("ran an ignored file"); });\n');
  result(f.run("--list"), 0, /ok unit 4 selected \(list only\)/);
  const again = spawnSync("bash", [resolve("unit.sh")], { cwd: f.root, env, encoding: "utf8", timeout: 60_000 });
  assert.equal(again.status, 0, again.stderr + again.stdout);
  assert.match(again.stdout, /pass 4, fail 0/);
});

test("tsx-backed unit.sh tests pass under kit-tests-clean's nested TMPDIR inside kit pr's key lock", t => {
  if (outerLock()) { t.skip("already inside kit pr's key lock"); return; }
  const root = resolve("."), common = gitCommonDir(root) ?? undefined;
  const cleanSource = readFileSync(resolve("tests/kit-tests-clean.test.ts"), "utf8");
  const cleanPrefix = /const temporary = mkdtempSync\(join\(tmpdir\(\), "([^"]+)"\)\);/.exec(cleanSource)?.[1];
  assert.ok(cleanPrefix, "expected kit-tests-clean temporary prefix");
  const env: NodeJS.ProcessEnv = { ...kitEnv(), TMPDIR: "/tmp", TMP: "/tmp", TEMP: "/tmp" };
  delete env.NODE_TEST_CONTEXT;
  delete env.KIT_OUTER_LOCK;
  resetBwrapProbe();
  t.after(resetBwrapProbe);
  if (bwrapWorks(env, [root, ...(common ? [common] : [])]) !== null) { t.skip("bubblewrap cannot run here"); return; }
  const lock = checkLock({ worktree: root, common, env });
  try {
    // Reproduce the exact nesting of `npm run test:kit-clean` inside `kit pr`:
    // checkLock TMPDIR -> outer kit-env.ts -> kit-tests-clean temporary -> child kit-env.ts -> tsx IPC socket.
    const driver = `
      import { spawnSync } from "node:child_process";
      import { mkdtempSync, rmSync } from "node:fs";
      import { tmpdir } from "node:os";
      import { join, resolve } from "node:path";
      import { kitEnv } from "./tests/support/kit-env.ts";
      const temporary = mkdtempSync(join(tmpdir(), ${JSON.stringify(cleanPrefix)}));
      try {
        const childEnv = { ...kitEnv(), TMPDIR: temporary, TMP: temporary, TEMP: temporary, KIT_TEST_KEEP_TMPDIR: "1", TSX_DISABLE_CACHE: "1", NODE_DISABLE_COMPILE_CACHE: "1" };
        delete childEnv.NODE_TEST_CONTEXT;
        const r = spawnSync(process.execPath, [
          "--import", "tsx", "--test", "--test-reporter=tap",
          "--test-name-pattern=^unit\\\\.sh with no files run from its own folder",
          resolve("tests/kit-unit.test.ts"),
        ], { cwd: resolve("."), env: childEnv, encoding: "utf8", timeout: 60_000 });
        process.stdout.write(r.stdout);
        process.stderr.write(r.stderr);
        process.exitCode = r.status ?? 1;
      } finally {
        rmSync(temporary, { recursive: true, force: true });
      }
    `;
    const [cmd, args] = lock.wrap(process.execPath, ["--import", "tsx", "--input-type=module", "-e", driver]);
    const run = spawnSync(cmd, args, { cwd: root, env: { ...env, ...lock.env }, encoding: "utf8", timeout: 90_000 });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.match(run.stdout, /^# pass 1$/m, run.stdout);
    assert.match(run.stdout, /^# fail 0$/m, run.stdout);
  } finally {
    lock.close?.();
  }
});

test("unit takes the browser lock for a Chrome test but leaves ordinary tests free", t => {
  const f = fixture(t);
  const probe = `import test from "node:test";
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
const folder = process.env.XDG_STATE_HOME + "/agent-kit";
mkdirSync(folder, { recursive: true });
function check(want) { assert.equal(spawnSync("flock", ["-n", folder + "/browser-run.lock", "true"]).status, want); }
`;
  const launch = "launch" + "Chrome";
  f.put("tests/chrome.test.ts", probe + `function ${launch}() { check(1); } test("browser", () => ${launch}());`);
  f.put("tests/simple.test.ts", probe + 'test("plain", () => check(0));');
  for (const file of ["simple", "chrome"]) result(f.runWith({ NODE_OPTIONS: "" }, `tests/${file}.test.ts`), 0, /RESULT: ok unit 1\/1/);
});

for (const signal of ["SIGKILL", "SIGTERM"] as const)
test(`queued unit tests keep the folder after ${signal} to their command and stop with the job`, { skip: process.platform !== "linux" }, async t => {
  const f = fixture(t);
  // @ts-expect-error The process helper has no TypeScript declarations.
  const { kitJobProcess } = await import("../kit-lib.mjs");
  const { queueHost } = await import("./support/queue-host.ts");
  const { setTimeout: delay } = await import("node:timers/promises");
  const env = { ...kitEnv(), KIT_ROOT: f.root, XDG_STATE_HOME: f.root, NODE_OPTIONS: queueHost(f.root), KIT_GO_WAIT_MS: "100" };
  const run = (...args: string[]) => spawnSync(kit, args, { cwd: f.root, env, encoding: "utf8", timeout: 10000 });
  f.put("agent-kit/queue.enabled", "");
  f.put("scripts/agents/kit.json", JSON.stringify({ project: "kit-unit", branches: { land: "dev" },
    unit: { run: "bash runner.sh", files: "tests/*.test.ts" } }));
  f.put("runner.sh", `trap "" TERM
echo $$ > runner
for i in {1..150}; do test -e finish && break; sleep .1; done`);
  async function until(check: () => boolean) {
    for (let i = 0; i < 250; i++) {
      if (check()) return;
      await delay(20);
    }
    assert.fail("unit job did not reach the expected state");
  }
  try {
    assert.equal(run("go", "first", "--", kit, "unit", "tests/direct.test.ts").status, 75);
    await until(() => existsSync(join(f.root, "runner")));
    const runner = Number(readFileSync(join(f.root, "runner"), "utf8"));
    const [job] = JSON.parse(readFileSync(join(f.root, "agent-kit/queue.json"), "utf8")).jobs;
    const unit = job.children[0].worker.pid;
    assert.ok(Number.isSafeInteger(unit) && unit > 1);
    process.kill(unit, signal);
    await until(() => !kitJobProcess(unit));
    run("go", "other", "--", "touch", "ran");
    const log = () => readFileSync(join(f.root, ".scratch/kit-jobs/other/log"), "utf8");
    await until(() => log().includes("waiting") || existsSync(join(f.root, "ran")));
    assert.match(log(), /using this folder/);
    assert.ok(kitJobProcess(runner), "the surviving test still holds the folder");
    const stop = run("bg", "--stop", "first");
    assert.equal(stop.status, 0, stop.stdout + stop.stderr);
    await until(() => !kitJobProcess(runner));
    await until(() => existsSync(join(f.root, "ran")));
  } finally { f.put("finish", ""); run("bg", "--stop", "first"); run("bg", "--stop", "other"); }
});
