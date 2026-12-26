import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
// @ts-expect-error The agent helpers are plain JavaScript without declarations.
import { kitDevRoot, kitMainRoot, kitMaps, kitSettings, kitSettingsFileProblems, kitSettingsProblems, scoreMap } from "../kit-lib.mjs";
// @ts-expect-error The agent helpers are plain JavaScript without declarations.
import { optionsFor } from "../deps-check.mjs";
// @ts-expect-error The agent helpers are plain JavaScript without declarations.
import { classify, featureListGuard } from "../pr-tier.mjs";
// The test environment (a temporary HOME, no lock settings from the shell): this file starts agent runs or kit doctor.
import "./support/kit-env.ts";

const kit = resolve("kit");
const doctor = resolve("kit.d/doctor");
const library = resolve("kit-lib.sh");
const sha = "abcdef0123456789abcdef0123456789abcdef01";
const noProject = 'add "project": "<name>" to scripts/agents/kit.json';
const noLand = 'add "branches": { "land": "<branch>" } to scripts/agents/kit.json';
const sameBranch = 'direct landing needs the same branch as "land" and "release" in scripts/agents/kit.json (for example both "main")';
const noFile = 'no scripts/agents/kit.json; add one with "project" and "branches": { "land": "<branch>" }';

// Kit runs export these into the test process; each test sets its own.
// An empty KIT_SKILL_DIRS: kit pr's skill guard never reads the real skill folders.
// KIT_SKILL_HOME: doctor's skills map note reads no real skill folder. XDG_STATE_HOME: a state folder of this
// file's own, so kit pr never waits on the machine's real browser-run lock (another agent's specs).
const state = mkdtempSync(join(tmpdir(), "kit-settings-state-"));
process.once("exit", () => rmSync(state, { recursive: true, force: true }));
const clean: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", KIT_SKILL_DIRS: "",
  KIT_SKILL_HOME: join(import.meta.dirname, "fixtures/no-skill-home"), XDG_STATE_HOME: state };
for (const key of ["KIT_ROOT", "KIT_MAIN_ROOT", "KIT_DEV_ROOT", "KIT_PREVIEW_URL", "KIT_PLAYWRIGHT_MODULE", "KIT_PLAYWRIGHT_MODULE_DEFAULT", "KIT_LIB", "KIT_LIB_MJS", "KIT_HOME", "KIT_HOME_DEFAULT", "KIT_COMMANDS_DIR", "NODE_TEST_CONTEXT"]) delete clean[key];

function temp(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "kit-settings-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function executable(file: string, body: string) {
  writeFileSync(file, body);
  chmodSync(file, 0o755);
}

function settingsFile(root: string, settings: object | string) {
  mkdirSync(join(root, "scripts/agents"), { recursive: true });
  writeFileSync(join(root, "scripts/agents/kit.json"), typeof settings === "string" ? settings : JSON.stringify(settings));
}

function bash(script: string, env: NodeJS.ProcessEnv) {
  return spawnSync("bash", ["-c", `source ${JSON.stringify(library)}; ${script}`], { env: { ...clean, ...env }, encoding: "utf8" });
}

// A repo whose origin has only the land branch `main`, a feature branch one commit ahead,
// and fakes for gh (CI and PR reads) and for the kit children of kit pr.
function repo(t: TestContext, settings?: object | string) {
  const dir = temp(t), origin = join(dir, "origin.git"), root = join(dir, "work"), main = join(dir, "main"), bin = join(dir, "bin");
  for (const path of [root, main, bin]) mkdirSync(path);
  mkdirSync(join(root, ".scratch"));
  const calls = join(root, ".scratch/calls");
  executable(join(bin, "gh"), `#!/bin/bash
printf 'gh %s\\n' "$*" >> ${JSON.stringify(calls)}
case "$1 $2" in
  'api repos/{owner}/{repo}/commits/'*) echo ${sha} ;;
  'pr view') echo '{"headRefName":"feature/x","headRefOid":"${sha}"}' ;;
  'workflow list') echo '[{"id":1,"name":"Checks","state":"active"}]' ;;
  'run list')
    if [[ $* == *--commit* ]]; then echo '[{"databaseId":10,"workflowName":"Checks","status":"completed","conclusion":"success","headSha":"${sha}","createdAt":"2026-10-27","url":"https://example.test/run/10"}]'
    else echo '[]'; fi ;;
  'pr list') echo '[]' ;;
  *) echo "unexpected gh: $*" >&2; exit 1 ;;
esac
`);
  executable(join(bin, "fake-kit"), `#!/bin/bash\nprintf 'kit %s\\n' "$*" >> ${JSON.stringify(calls)}\necho "RESULT: ok $1 done"\n`);
  // kit-lib's nodeEnv puts the Node directory first on PATH; a node link keeps the fake gh ahead of a real one beside it.
  symlinkSync(process.execPath, join(bin, "node"));
  const env: NodeJS.ProcessEnv = { ...clean, PATH: `${bin}:${process.env.PATH}`, KIT_ROOT: root, KIT_MAIN_ROOT: main, ASE_OWNER: "ke-test",
    KIT_PR_KIT: join(bin, "fake-kit"), KIT_STATUS_GH: join(bin, "gh"), KIT_GROK: join(dir, "no-grok"), CLAUDECODE: "" };
  const git = (...args: string[]) => {
    const result = spawnSync("git", args, { cwd: root, env, encoding: "utf8", timeout: 10_000 });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  spawnSync("git", ["init", "-q", "--bare", "-b", "main", origin], { env, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Kit settings"); git("config", "user.email", "kit-settings@example.test");
  git("remote", "add", "origin", origin);
  writeFileSync(join(root, ".gitignore"), ".scratch/\nnode_modules/\n");
  writeFileSync(join(root, "package.json"), '{"type":"module"}\n');
  if (settings !== undefined) settingsFile(root, settings);
  git("add", "-A"); git("commit", "-qm", "base");
  git("push", "-q", "-u", "origin", "main");
  git("switch", "-q", "-c", "feature/x");
  mkdirSync(join(root, "tests"));
  writeFileSync(join(root, "tests/a.test.ts"), "// a\n");
  git("add", "-A"); git("commit", "-qm", "Add a test");
  const run = (args: string[], extra: NodeJS.ProcessEnv = {}) =>
    spawnSync(kit, args, { cwd: root, env: { ...env, ...extra }, encoding: "utf8", timeout: 30_000 });
  const called = () => { try { return readFileSync(calls, "utf8"); } catch { return ""; } };
  return { dir, root, main, bin, env, git, run, called };
}

// A PATH with every command /usr/bin holds except jq, plus the Node running this test as node,
// so a Node installed in /usr/bin cannot bring jq back. It assumes a merged /usr (bash, git and coreutils in /usr/bin).
function withoutJq(t: TestContext) {
  const bin = join(temp(t), "bin");
  mkdirSync(bin);
  for (const name of readdirSync("/usr/bin")) if (!["jq", "node"].includes(name)) symlinkSync(join("/usr/bin", name), join(bin, name));
  symlinkSync(process.execPath, join(bin, "node"));
  assert.notEqual(spawnSync("/bin/bash", ["-c", "command -v jq"], { env: { PATH: bin } }).status, 0, "jq is still on the test PATH");
  return bin;
}

function lastLine(output: { stdout: string }) {
  return output.stdout.trimEnd().split("\n").at(-1);
}

test("only project and branches.land are required, and both readers say what to add", t => {
  assert.deepEqual(kitSettingsProblems({ project: "x", branches: { land: "main" } }), []);
  const cases: [object | string | null, string[]][] = [
    [null, [noFile]],
    [{}, [noProject, noLand]],
    [{ project: "x", branches: { land: " " } }, [noLand]],
    [{ project: "", branches: { land: "main" }, preview: "https://example.test" }, [noProject]],
    [[], ["scripts/agents/kit.json must hold one JSON object"]],
    // branches.direct: the shell reader and the Node reader say the same thing.
    [{ project: "x", branches: { land: "dev", release: "main", direct: true } }, [sameBranch]],
    [{ project: "x", branches: { land: "main", direct: true } }, [sameBranch]],
    [{ project: "x", branches: { land: "main", release: "main", direct: "yes" } }, ['"branches.direct" must be true or false in scripts/agents/kit.json']],
    [{ project: "x", branches: { land: "main", release: "main", direct: true } }, []],
    [{ project: "x", branches: { land: "main" }, unit: { local: "affect" } }, ['"unit.local" must be "affected" or left out in scripts/agents/kit.json']],
    [{ project: "x", branches: { land: "main" }, unit: { local: "affected" } }, []],
  ];
  for (const [settings, problems] of cases.slice(0, 5)) {
    const root = temp(t);
    if (settings !== null) settingsFile(root, settings);
    assert.throws(() => kitSettings(root), { message: problems.join("; ") }, JSON.stringify(settings));
    assert.deepEqual(kitSettingsFileProblems(root), problems, JSON.stringify(settings));
    const shell = bash("kit_settings_problems", { KIT_ROOT: root });
    assert.equal(shell.status, 1, JSON.stringify(settings));
    assert.equal(shell.stdout, `${problems.join("\n")}\n`, JSON.stringify(settings));
  }
  for (const [settings, problems] of cases.slice(5)) {
    const root = temp(t);
    settingsFile(root, settings as object);
    if (problems.length) assert.throws(() => kitSettings(root), { message: problems.join("; ") }, JSON.stringify(settings));
    else assert.doesNotThrow(() => kitSettings(root));
    const shellDirect = bash("kit_settings_problems", { KIT_ROOT: root });
    assert.equal(shellDirect.stdout, problems.length ? `${problems.join("\n")}\n` : "", JSON.stringify(settings));
    assert.equal(shellDirect.status, problems.length ? 1 : 0, JSON.stringify(settings));
  }
  const broken = temp(t);
  settingsFile(broken, '{ "project": ');
  assert.throws(() => kitSettings(broken), /^Error: scripts\/agents\/kit\.json is unreadable: /);
  const shell = bash("kit_settings_problems", { KIT_ROOT: broken });
  assert.equal(shell.status, 1);
  assert.match(shell.stdout, /^scripts\/agents\/kit\.json is unreadable: /);
  // One reader: the shell prints Node's very line, not one of its own (jq would word the parse error differently).
  assert.equal(shell.stdout, `${kitSettingsFileProblems(broken).join("\n")}\n`);
  assert.throws(() => kitSettings(broken), { message: kitSettingsFileProblems(broken).join("; ") });
  const good = temp(t);
  settingsFile(good, { project: "x", branches: { land: "main" } });
  assert.deepEqual(kitSettings(good), { project: "x", branches: { land: "main" } });
  assert.equal(bash("kit_settings_problems && kit_setting .branches.land", { KIT_ROOT: good }).stdout, "main\n");
});

test("a missing, broken or incomplete settings file fails doctor with what to add", t => {
  const commands = temp(t);
  symlinkSync(doctor, join(commands, "doctor"));
  for (const [settings, problem] of [[undefined, noFile], ['{ "project": ', "scripts/agents/kit.json is unreadable: "], [{ project: "x" }, noLand]] as const) {
    const f = repo(t, settings);
    const output = f.run(["doctor"], { KIT_COMMANDS_DIR: commands });
    assert.equal(output.status, 1, output.stdout + output.stderr);
    const line = output.stdout.split("\n").find(text => text.startsWith("✗ settings: "));
    assert.ok(line?.startsWith(`✗ settings: ${problem}`), output.stdout);
    // Only a missing file is to be added; an existing one is to be edited.
    assert.ok(line.endsWith(settings === undefined ? '; fix: add scripts/agents/kit.json with "project" and "branches": { "land": "<branch>" }'
      : "; fix: edit scripts/agents/kit.json as the problem says"), line);
    assert.match(output.stdout, /^✗ base: no land branch; fix: fix scripts\/agents\/kit\.json first$/m);
    assert.match(lastLine(output)!, /^RESULT: fail doctor \d+ failed: settings,base/);
  }
  const f = repo(t, { project: "kit-land", branches: { land: "main" } });
  const output = f.run(["doctor"], { KIT_COMMANDS_DIR: commands });
  assert.match(output.stdout, /^✓ settings: scripts\/agents\/kit\.json \(kit-land, lands on main\)$/m);
  assert.match(output.stdout, /^✓ base: contains origin\/main [0-9a-f]{7}$/m);
  // No sharedNodeModules: the project keeps its own dependencies, or none, so doctor skips the check.
  assert.match(output.stdout, /^✓ node_modules: skipped \(no sharedNodeModules in scripts\/agents\/kit\.json\)$/m);
});

test("a change to the kit's settings is never docs, whatever the settings say", () => {
  const settings = { project: "wide", paths: { docs: [".*"] } };
  assert.equal(classify([{ status: "M", path: "README.md" }], { settings }).tier, "docs");
  const made = classify([{ status: "M", path: "README.md" }, { status: "M", path: "scripts/agents/kit.json" }], { settings });
  assert.equal(made.tier, "full");
  assert.equal(made.reason, "2 files, scripts/agents/kit.json is code");
});

test("a missing optional key turns its feature off with a plain line", t => {
  const f = repo(t, { project: "kit-land", branches: { land: "main" } });
  const unit = f.run(["unit", "tests/a.test.ts"]);
  assert.equal(unit.status, 1, unit.stdout + unit.stderr);
  assert.match(unit.stderr, /^unit\.sh needs unit\.run in scripts\/agents\/kit\.json$/m);
  assert.match(unit.stderr, /^problem: unit\.sh needs unit\.run in scripts\/agents\/kit\.json$/m);
  assert.equal(lastLine(unit), "RESULT: fail unit unit.sh needs unit.run in scripts/agents/kit.json");
  // No paths and no feature list: every change is code, and nothing needs a feature-list update.
  const settings = { project: "kit-land", branches: { land: "main" } }, rows = [{ status: "M", path: "src/ui/a.css" }];
  assert.equal(classify(rows, { settings }).tier, "full");
  assert.deepEqual(featureListGuard(rows, { settings }), { ok: true });
  assert.equal(featureListGuard(rows, { settings: { ...settings, featureList: "FEATURES.md", paths: { visible: ["^src/ui/"] } } }).ok, false);
});

test("environment overrides still win over the settings file", t => {
  const root = temp(t);
  settingsFile(root, { project: "x", branches: { land: "main" }, mainRoot: "/settings/main", devRoot: "/settings/dev" });
  const saved = { root: process.env.KIT_ROOT, main: process.env.KIT_MAIN_ROOT, dev: process.env.KIT_DEV_ROOT };
  t.after(() => {
    for (const [key, value] of [["KIT_ROOT", saved.root], ["KIT_MAIN_ROOT", saved.main], ["KIT_DEV_ROOT", saved.dev]] as const)
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
  });
  process.env.KIT_ROOT = root;
  delete process.env.KIT_MAIN_ROOT; delete process.env.KIT_DEV_ROOT;
  assert.equal(kitMainRoot(), "/settings/main");
  assert.equal(kitDevRoot(kitSettings(root)), "/settings/dev");
  assert.equal(bash("kit_main_root; kit_dev_root", { KIT_ROOT: root }).stdout, "/settings/main\n/settings/dev\n");
  process.env.KIT_MAIN_ROOT = "/env/main"; process.env.KIT_DEV_ROOT = "/env/dev";
  assert.equal(kitMainRoot(), "/env/main");
  assert.equal(kitDevRoot(kitSettings(root)), "/env/dev");
  assert.equal(bash("kit_main_root; kit_dev_root", { KIT_ROOT: root, KIT_MAIN_ROOT: "/env/main", KIT_DEV_ROOT: "/env/dev" }).stdout, "/env/main\n/env/dev\n");
});

test("kit_main_root is kitMainRoot's answer, read through Node, so the settings' mainRoot counts with or without jq", t => {
  const root = temp(t);
  settingsFile(root, { project: "x", branches: { land: "main" }, mainRoot: "/settings/main" });
  for (const PATH of [clean.PATH, withoutJq(t)]) {
    const main = bash("kit_main_root", { KIT_ROOT: root, KIT_MAIN_ROOT: "", PATH });
    assert.equal(main.stdout, "/settings/main\n", main.stderr);
    assert.equal(main.stderr, "");
  }
});

test("without Node the shell helpers still answer: the settings go unchecked, the main worktree, ASE_OWNER, and no wait", t => {
  const dir = realpathSync(temp(t)), bin = join(dir, "bin"), empty = join(dir, "empty"), root = join(dir, "work"), lock = join(dir, "state/agent-kit/quiet.lock");
  for (const path of [bin, empty, root, dirname(lock)]) mkdirSync(path, { recursive: true });
  executable(join(bin, "node"), "#!/bin/sh\nprintf 'v22.0.0\\n'\n");
  assert.equal(spawnSync("git", ["init", "-q", root]).status, 0);
  settingsFile(root, { project: "x", branches: { land: "main" }, mainRoot: "/settings/main" });
  const noNode = { KIT_ROOT: root, KIT_MAIN_ROOT: "", PATH: `${bin}:/usr/bin:/bin`, CLAUDE_NODE_SEARCH_ROOT: empty, XDG_STATE_HOME: join(dir, "state") };
  const problems = bash("kit_settings_problems", noNode);
  assert.equal(problems.status, 1);
  assert.equal(problems.stdout, "scripts/agents/kit.json was not checked (kit-lib.mjs did not run)\n");
  assert.match(problems.stderr, /no Node >=24 found/);
  // The main worktree, quietly, so kit doctor run on its own can still say Node is missing.
  const main = bash("kit_main_root", noNode);
  assert.equal(main.stdout, `${root}\n`, main.stderr);
  assert.equal(main.stderr, "");
  for (const [owner, expected] of [["fleet\nlead", "fleet lead\n"], ["", "unknown\n"]]) {
    assert.equal(bash("kit_owner", { ...noNode, ASE_OWNER: owner }).stdout, expected, JSON.stringify(owner));
  }
  // Another run holds the quiet lock: without Node nothing waits, and nothing says so. $SECONDS counts whole
  // seconds, and the search for a Node can cross one tick on a busy machine; a real wait lasts until the 3-second
  // holder ends, so 0 or 1 still means nothing waited.
  writeFileSync(lock, "1 someone 60\n");
  const quiet = bash(`flock -x ${JSON.stringify(lock)} sleep 3 > /dev/null 2>&1 & holder=$!; while flock -n ${JSON.stringify(lock)} true; do sleep 0.05; done; start=$SECONDS; kit_quiet_wait; echo "waited $((SECONDS - start))"; kill "$holder"`, noNode);
  assert.match(quiet.stdout, /^waited [01]\n$/, quiet.stderr);
  assert.equal(quiet.stderr, "");
});

test("the playwright setting reaches project commands as KIT_PLAYWRIGHT_MODULE, unless the variable is set", t => {
  // Each project has `show`, which prints the variable, and `nest`, which runs a command (`show` by default) in
  // another project through the front door as kit next does for a worktree (KIT_ROOT names the other project).
  const project = (settings: object) => {
    const root = realpathSync(temp(t));
    settingsFile(root, { project: "x", branches: { land: "main" }, commands: "commands", ...settings });
    mkdirSync(join(root, "commands"));
    executable(join(root, "commands/show"), '#!/bin/bash\n# kit: print KIT_PLAYWRIGHT_MODULE\necho "module=${KIT_PLAYWRIGHT_MODULE-unset}"\n');
    executable(join(root, "commands/nest"), '#!/bin/bash\n# kit: a command in NESTED_ROOT\nKIT_ROOT=$NESTED_ROOT exec "$NESTED_KIT" "${@:-show}"\n');
    return root;
  };
  const spawn = (root: string, args: string[], extra: NodeJS.ProcessEnv = {}) =>
    spawnSync(kit, args, { cwd: root, env: { ...clean, KIT_ROOT: root, NESTED_KIT: kit, KIT_GROK: join(root, "no-grok"), ...extra }, encoding: "utf8", timeout: 60_000 });
  const run = (root: string, command: string, extra: NodeJS.ProcessEnv = {}) => {
    const result = spawn(root, [command], extra);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return result.stdout.split("\n")[0];
  };
  const relative = project({ playwright: "vendor/playwright" });
  assert.equal(run(relative, "show"), `module=${relative}/vendor/playwright`);
  assert.equal(run(relative, "show", { KIT_PLAYWRIGHT_MODULE: "" }), `module=${relative}/vendor/playwright`);
  // A relative or symlinked KIT_ROOT still gives the real absolute path.
  assert.equal(run(relative, "show", { KIT_ROOT: "." }), `module=${relative}/vendor/playwright`);
  const link = join(temp(t), "link");
  symlinkSync(relative, link);
  assert.equal(run(link, "show"), `module=${relative}/vendor/playwright`);
  assert.equal(run(project({ playwright: "/opt/playwright" }), "show"), "module=/opt/playwright");
  assert.equal(run(relative, "show", { KIT_PLAYWRIGHT_MODULE: "/caller/playwright" }), "module=/caller/playwright");
  assert.equal(run(project({}), "show"), "module=unset");
  // Without jq the setting cannot be read, so the variable stays unset and the command still runs.
  assert.equal(run(relative, "show", { PATH: withoutJq(t), KIT_COMMANDS_DIR: join(relative, "commands") }), "module=unset");
  // A person's relative value is read against the top folder too, by commands and doctor alike.
  mkdirSync(join(relative, "vendor/mine"), { recursive: true });
  assert.equal(run(relative, "show", { KIT_PLAYWRIGHT_MODULE: "vendor/mine" }), `module=${relative}/vendor/mine`);
  const mine = spawn(relative, ["doctor"], { KIT_PLAYWRIGHT_MODULE: "vendor/mine" });
  assert.ok(mine.stdout.split("\n").includes(`✓ playwright: ${relative}/vendor/mine`), mine.stdout + mine.stderr);
  // A nested front door reads its own project's setting, unless a person set the variable.
  const a = project({ playwright: "vendor/a" }), b = project({ playwright: "vendor/b" });
  assert.equal(run(a, "nest", { NESTED_ROOT: b }), `module=${b}/vendor/b`);
  assert.equal(run(a, "nest", { NESTED_ROOT: project({}) }), "module=unset");
  assert.equal(run(a, "nest", { NESTED_ROOT: b, KIT_PLAYWRIGHT_MODULE: "/caller/playwright" }), "module=/caller/playwright");
  // From a nested front door, kit doctor checks the same path the project's commands see.
  mkdirSync(join(b, "vendor/b"), { recursive: true });
  const checked = spawn(a, ["nest", "doctor"], { NESTED_ROOT: b });
  assert.ok(checked.stdout.split("\n").includes(`✓ playwright: ${b}/vendor/b`), checked.stdout + checked.stderr);
});

test("land: main reaches review, unit --affected, pr --dry-run and wait ci", t => {
  const f = repo(t, { project: "kit-land", branches: { land: "main" } });
  // An invalid model stops the review after it states its scope, before any CLI runs.
  const review = f.run(["review"], { ASE_REVIEW_MODEL: "-invalid" });
  assert.match(review.stdout, /^scope: --base origin\/main \(git diff [0-9a-f]{40}\.\.\.HEAD\)$/m);
  assert.match(lastLine(review)!, /^RESULT: fail /);
  // A specs command in the project's own folder makes kit pr run kit specs against main; unit.files names the unit tests.
  settingsFile(f.root, { project: "kit-land", branches: { land: "main" }, commands: "scripts/agents/project.d", unit: { files: "tests/*.test.ts" } });
  mkdirSync(join(f.root, "scripts/agents/project.d"));
  executable(join(f.root, "scripts/agents/project.d/specs"), "#!/bin/sh\necho 'Usage: kit specs'\n");
  f.git("add", "-A"); f.git("commit", "-qm", "Add a specs command");
  // The repo has no origin/dev, so the selection can only come from origin/main.
  const unit = f.run(["unit", "--affected", "--list"]);
  assert.equal(unit.status, 0, unit.stdout + unit.stderr);
  assert.match(unit.stdout, /^tests\/a\.test\.ts — changed$/m);
  assert.equal(lastLine(unit), "RESULT: ok unit 1 selected (list only)");
  const pr = f.run(["pr", "--dry-run"]);
  assert.equal(pr.status, 0, pr.stdout + pr.stderr);
  assert.match(pr.stdout, /^base: main$/m);
  assert.match(pr.stdout, /^check: skipped \(no checks\.check in scripts\/agents\/kit\.json\)$/m);
  assert.match(lastLine(pr)!, /^RESULT: ok dry-run [0-9a-f]{7} feature\/x -> main$/);
  assert.match(f.called(), /^kit specs --affected --base origin\/main$/m);
  const ci = f.run(["wait", "ci", "--timeout", "10s"], { KIT_WAIT_POLL_MS: "50" });
  assert.equal(ci.status, 0, ci.stdout + ci.stderr);
  assert.match(lastLine(ci)!, /^RESULT: ok ci main abcdef0 green /);
  assert.match(f.called(), /^gh api repos\/\{owner\}\/\{repo\}\/commits\/main --jq \.sha$/m);
  assert.match(f.called(), /^gh run list --workflow 1 --branch main /m);
});

test("wait ci follows branches.ci over land, and a --pr wait needs no settings", t => {
  const f = repo(t, { project: "kit-land", branches: { land: "main", ci: "ci-branch" } });
  const ci = f.run(["wait", "ci", "--timeout", "10s"], { KIT_WAIT_POLL_MS: "50" });
  assert.equal(ci.status, 0, ci.stdout + ci.stderr);
  assert.match(lastLine(ci)!, /^RESULT: ok ci ci-branch abcdef0 green /);
  assert.match(f.called(), /^gh api repos\/\{owner\}\/\{repo\}\/commits\/ci-branch --jq \.sha$/m);
  assert.match(f.called(), /^gh run list --workflow 1 --branch ci-branch /m);
  // A broken file stops a plain wait but not one that names its PR.
  const broken = repo(t, '{ "project": ');
  const plain = broken.run(["wait", "ci", "--timeout", "10s"], { KIT_WAIT_POLL_MS: "50" });
  assert.notEqual(plain.status, 0, plain.stdout + plain.stderr);
  const pr = broken.run(["wait", "ci", "--pr", "7", "--timeout", "10s"], { KIT_WAIT_POLL_MS: "50" });
  assert.equal(pr.status, 0, pr.stdout + pr.stderr);
  assert.match(lastLine(pr)!, /^RESULT: ok ci pr 7 abcdef0 green /);
  assert.match(broken.called(), /^gh run list --workflow 1 --branch feature\/x /m);
});

test("with no remote, wait ci says no GitHub repo instead of failing on gh", t => {
  const f = repo(t, { project: "techies-playground", branches: { land: "main", release: "main", ci: "main" }, checks: { test: "npm test" } });
  f.git("remote", "remove", "origin");
  const ci = f.run(["wait", "ci", "--timeout", "10s"], { KIT_WAIT_POLL_MS: "50" });
  assert.equal(ci.status, 0, ci.stdout + ci.stderr);
  assert.equal(lastLine(ci), "RESULT: ok ci main: no GitHub repo (no origin remote), no checks to wait for");
  assert.equal(f.called(), "");
});

test("wait ci reads the remote of KIT_ROOT, not of the folder it runs in", t => {
  const f = repo(t, { project: "kit-land", branches: { land: "main" } });
  const elsewhere = temp(t);
  const ci = spawnSync(kit, ["wait", "ci", "--timeout", "10s"], { cwd: elsewhere, env: { ...f.env, KIT_WAIT_POLL_MS: "50" }, encoding: "utf8", timeout: 30_000 });
  assert.match(lastLine(ci)!, /^RESULT: ok ci main abcdef0 green /, ci.stdout + ci.stderr);
  assert.match(f.called(), /^gh run list /m);
});

test("bash-guard's server hint names the servers setting, else port.sh where the project has one, else kit bg", t => {
  const root = temp(t);
  spawnSync("git", ["init", "-q", root], { env: clean });
  const hint = () => {
    const result = spawnSync("bash", [resolve("hooks/bash-guard.sh")], { cwd: root, env: { ...clean, CLAUDE_PROJECT_DIR: root }, encoding: "utf8",
      input: JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "setsid npx vite" } }) });
    assert.equal(result.status, 2, result.stderr);
    return result.stderr.trim();
  };
  settingsFile(root, { project: "techies-playground", branches: { land: "main" } });
  assert.equal(hint(), "start servers through scripts/agents/kit bg <name> -- <command>");
  executable(join(root, "scripts/agents/port.sh"), "#!/bin/sh\n");
  assert.equal(hint(), "start servers through scripts/agents/port.sh");
  settingsFile(root, { project: "techies-playground", branches: { land: "main" }, servers: "npm run serve:slot" });
  assert.equal(hint(), "start servers through npm run serve:slot");
  settingsFile(root, { project: "techies-playground", branches: { land: "main" }, servers: "tools\\serve.cmd \\n" });
  assert.equal(hint(), "start servers through tools\\serve.cmd \\n");
});

test("bash and node agree on mainRoot, which only a valid file supplies", t => {
  const root = temp(t);
  spawnSync("git", ["init", "-q", root], { env: clean });
  const saved = process.env.KIT_ROOT, savedMain = process.env.KIT_MAIN_ROOT;
  t.after(() => {
    if (saved === undefined) delete process.env.KIT_ROOT; else process.env.KIT_ROOT = saved;
    if (savedMain === undefined) delete process.env.KIT_MAIN_ROOT; else process.env.KIT_MAIN_ROOT = savedMain;
  });
  process.env.KIT_ROOT = root;
  delete process.env.KIT_MAIN_ROOT;
  settingsFile(root, { project: "x", mainRoot: "/a" });
  // Incomplete: both use the main worktree, never the file's mainRoot.
  assert.equal(kitMainRoot(), realpathSync(root));
  assert.equal(bash("kit_main_root", { KIT_ROOT: root }).stdout, `${kitMainRoot()}\n`);
});

test("a maps folder with a trailing slash is read as one spelling", t => {
  const root = temp(t);
  settingsFile(root, { project: "x", branches: { land: "main" }, maps: "docs/wayfinder/" });
  assert.equal(kitSettings(root).maps, "docs/wayfinder");
  assert.equal(scoreMap("docs/wayfinder/alpha/build/tickets/01-x.md", kitMaps(kitSettings(root))), "alpha");
});

test("deps add takes its prefix from KIT_DEV_ROOT, then devRoot, else asks for --prefix", t => {
  const root = temp(t);
  settingsFile(root, { project: "x", branches: { land: "main" }, devRoot: "/settings/dev" });
  const saved = process.env.KIT_DEV_ROOT;
  t.after(() => { if (saved === undefined) delete process.env.KIT_DEV_ROOT; else process.env.KIT_DEV_ROOT = saved; });
  delete process.env.KIT_DEV_ROOT;
  assert.equal(optionsFor(["add", "left-pad"], root).prefix, "/settings/dev");
  assert.equal(optionsFor(["add", "left-pad", "--prefix", "/given"], root).prefix, "/given");
  process.env.KIT_DEV_ROOT = "/env/dev";
  assert.equal(optionsFor(["add", "left-pad"], root).prefix, "/env/dev");
  // The override wins even without a usable settings file.
  const bare = temp(t);
  assert.equal(optionsFor(["add", "left-pad"], bare).prefix, "/env/dev");
  delete process.env.KIT_DEV_ROOT;
  assert.throws(() => optionsFor(["add", "left-pad"], bare),
    (error: Error) => error.constructor.name === "UsageError" && error.message === "add needs --prefix or devRoot in scripts/agents/kit.json");
});

test("kit pr pairs --release with branches.release, whatever its name", t => {
  const prod = repo(t, { project: "kit-land", branches: { land: "main", release: "prod" } });
  for (const [args, message] of [[["--base", "prod"], "--base prod requires --release"], [["--release"], "--release requires --base prod"]] as const) {
    const output = prod.run(["pr", "--dry-run", ...args]);
    assert.equal(output.status, 1, output.stdout + output.stderr);
    assert.equal(lastLine(output), `RESULT: fail guards: ${message}`);
  }
  // The release branch itself is never a PR branch.
  prod.git("switch", "-q", "-c", "prod");
  const onProd = prod.run(["pr", "--dry-run"]);
  assert.equal(onProd.status, 1, onProd.stdout + onProd.stderr);
  assert.equal(lastLine(onProd), "RESULT: fail guards: refusing branch prod");
  const none = repo(t, { project: "kit-land", branches: { land: "main" } });
  const output = none.run(["pr", "--dry-run", "--release"]);
  assert.equal(lastLine(output), "RESULT: fail guards: --release needs branches.release in scripts/agents/kit.json");
});

test("worktree.sh names, bases and links a worktree from the settings file", t => {
  const f = repo(t, { project: "kit-land", branches: { land: "main" } });
  const made = spawnSync("bash", [resolve("worktree.sh"), "feature/y"], { cwd: f.root, env: { ...f.env, KIT_MAIN_ROOT: "" }, encoding: "utf8" });
  assert.equal(made.status, 0, made.stderr);
  const path = join(dirname(realpathSync(f.root)), "kit-land-feature-y");
  assert.equal(made.stdout, `${path}\n`);
  assert.match(readFileSync(join(path, ".scratch/owner"), "utf8"), / feature\/y origin\/main\n$/);
  assert.match(made.stderr, /No sharedNodeModules in scripts\/agents\/kit\.json/);
  assert.equal(existsSync(join(path, "node_modules")), false);
  // Without worktreeLinks a worktree shares nothing else with the main checkout.
  assert.deepEqual(readdirSync(join(path, ".scratch")), ["owner"]);
});

test("worktree.sh links each worktreeLinks path from the main checkout, even before it exists, and refuses a bad list", t => {
  const settings = { project: "kit-land", branches: { land: "main" } };
  const f = repo(t, settings);
  const make = (branch: string) => spawnSync("bash", [resolve("worktree.sh"), branch], { cwd: f.root, env: { ...f.env, KIT_MAIN_ROOT: "" }, encoding: "utf8" });
  writeFileSync(join(f.root, "scripts/agents/kit.json"), JSON.stringify({ ...settings, worktreeLinks: [".scratch/native-static-preview", "fixtures/shared/data"] }));
  const made = make("feature/y");
  assert.equal(made.status, 0, made.stderr);
  const path = made.stdout.trim();
  for (const link of [".scratch/native-static-preview", "fixtures/shared/data"]) {
    assert.ok(lstatSync(join(path, link)).isSymbolicLink(), link);
    assert.equal(readlinkSync(join(path, link)), join(realpathSync(f.root), link));
  }
  for (const worktreeLinks of ["x", [1], ["/abs"], ["a/../../out"], [""]]) {
    writeFileSync(join(f.root, "scripts/agents/kit.json"), JSON.stringify({ ...settings, worktreeLinks }));
    const refused = make("feature/z");
    assert.equal(refused.status, 1, JSON.stringify(worktreeLinks));
    assert.equal(refused.stderr, "worktree.sh: worktreeLinks in scripts/agents/kit.json must be a list of relative paths inside the project\n");
    assert.equal(existsSync(join(dirname(path), "kit-land-feature-z")), false);
  }
});

test("worktree.sh links the real folder behind a symlinked sharedNodeModules, and refuses a missing one", t => {
  const f = repo(t);
  const modules = join(f.dir, "modules"), link = join(f.dir, "modules-link");
  mkdirSync(modules);
  symlinkSync(modules, link);
  settingsFile(f.root, { project: "kit-land", branches: { land: "main" }, sharedNodeModules: link });
  const worktree = (branch: string) =>
    spawnSync("bash", [resolve("worktree.sh"), branch], { cwd: f.root, env: { ...f.env, KIT_MAIN_ROOT: "" }, encoding: "utf8" });
  const made = worktree("feature/linked");
  assert.equal(made.status, 0, made.stderr);
  const path = join(dirname(realpathSync(f.root)), "kit-land-feature-linked");
  assert.equal(readlinkSync(join(path, "node_modules")), realpathSync(modules));
  settingsFile(f.root, { project: "kit-land", branches: { land: "main" }, sharedNodeModules: join(f.dir, "gone") });
  const missing = worktree("feature/missing");
  assert.equal(missing.status, 1, missing.stderr);
  assert.equal(missing.stderr, `Missing node_modules: ${join(f.dir, "gone")}\n`);
  assert.equal(existsSync(join(dirname(realpathSync(f.root)), "kit-land-feature-missing")), false);
  assert.equal(f.git("branch", "--list", "feature/missing"), "");
});

test("without jq, unit.sh and worktree.sh name it and stop, making no worktree", t => {
  const f = repo(t, { project: "kit-land", branches: { land: "main" }, unit: { run: "node --test", files: "tests/*.test.ts" },
    commands: "scripts/agents/project.d" });
  mkdirSync(join(f.root, "scripts/agents/project.d"));
  executable(join(f.root, "scripts/agents/project.d/own"), "#!/bin/sh\necho 'RESULT: ok own ran'\n");
  const env = { ...f.env, PATH: withoutJq(t), KIT_MAIN_ROOT: "" };
  const unit = spawnSync("/bin/bash", [resolve("unit.sh"), "tests/a.test.ts"], { cwd: f.root, env, encoding: "utf8" });
  assert.equal(unit.status, 1, unit.stdout + unit.stderr);
  assert.equal(unit.stderr, "unit.sh: jq is not installed; install jq\n");
  const named = f.run(["unit", "tests/a.test.ts"], { PATH: env.PATH });
  assert.equal(named.status, 1, named.stdout + named.stderr);
  assert.match(named.stderr, /^problem: jq is not installed; install jq$/m);
  assert.equal(lastLine(named), "RESULT: fail unit jq is not installed; install jq");
  // A shared command still runs through the front door, which names jq once on stderr.
  const version = f.run(["version"], { PATH: env.PATH });
  assert.equal(version.status, 0, version.stdout + version.stderr);
  assert.match(lastLine(version)!, /^RESULT: ok version /);
  assert.equal(version.stderr, "jq is not installed; install jq\n");
  const made = spawnSync("/bin/bash", [resolve("worktree.sh"), "feature/nojq"], { cwd: f.root, env, encoding: "utf8" });
  assert.equal(made.status, 1, made.stdout + made.stderr);
  assert.equal(made.stderr, "worktree.sh: jq is not installed; install jq\n");
  assert.equal(existsSync(join(dirname(realpathSync(f.root)), "kit-land-feature-nojq")), false);
  assert.equal(f.git("branch", "--list", "feature/nojq"), "");
  // kit_setting itself fails, naming jq, rather than reading every key as unset.
  const setting = bash("kit_setting .project", { KIT_ROOT: f.root, PATH: env.PATH });
  assert.equal(setting.status, 1, setting.stdout + setting.stderr);
  assert.equal(setting.stdout, "");
  assert.equal(setting.stderr, "jq is not installed; install jq\n");
  // An unknown command names jq too, not a good settings file as unreadable.
  const unknown = f.run(["nosuch"], { PATH: env.PATH });
  assert.equal(unknown.status, 2, unknown.stdout + unknown.stderr);
  assert.match(unknown.stderr, /^kit: unknown command 'nosuch' \(jq is not installed; install jq\)$/m);
  assert.doesNotMatch(unknown.stderr, /unreadable/);
  assert.equal(lastLine(unknown), "RESULT: fail unknown command nosuch (jq is not installed; install jq)");
  // With jq the project's own command runs; without it the hint explains why kit cannot find it.
  assert.equal(lastLine(f.run(["own"])), "RESULT: ok own ran");
  const own = f.run(["own"], { PATH: env.PATH });
  assert.equal(own.status, 2, own.stdout + own.stderr);
  assert.match(own.stderr, /^kit: unknown command 'own' \(jq is not installed; install jq\)$/m);
  // The main checkout falls back to git's common folder, quietly, as with a settings file that has no mainRoot.
  const main = bash("kit_main_root", { KIT_ROOT: f.root, PATH: env.PATH });
  assert.equal(main.status, 0, main.stderr);
  assert.equal(main.stdout, `${f.git("rev-parse", "--path-format=absolute", "--git-common-dir").replace(/\/\.git$/, "")}\n`);
  assert.equal(main.stderr, "");
});

test("without a maps folder, tickets.mjs reads nothing and score still lists records", t => {
  const f = repo(t, { project: "kit-land", branches: { land: "main" }, devRoot: "/settings/dev" });
  const tickets = spawnSync(process.execPath, [resolve("tickets.mjs"), "check"], { cwd: f.root, env: f.env, encoding: "utf8" });
  assert.equal(tickets.status, 0, tickets.stderr);
  assert.equal(tickets.stdout, "No maps folder in scripts/agents/kit.json; no tickets to read.\n");
  // kitScore files records under _untracked without maps; kit score lists them, and only a page or snapshot needs maps.
  const records = join(f.main, ".scratch/scoreboard/_untracked");
  mkdirSync(records, { recursive: true });
  writeFileSync(join(records, "feature%2Fx.json"), JSON.stringify({ ticket: null, title: null, kind: null, builder: null, phases: [], rounds: 1, reviews: [], cost: null, costs: {}, landed: null }));
  const listed = f.run(["score"]);
  assert.equal(listed.status, 0, listed.stdout + listed.stderr);
  assert.match(listed.stdout, /^score: _untracked \(1 pieces\)$/m);
  const page = f.run(["score", "_untracked", "--html"]);
  assert.equal(page.status, 1, page.stdout + page.stderr);
  assert.equal(lastLine(page), 'RESULT: fail score no "maps" folder in scripts/agents/kit.json; this command needs one');
});

test("a settings problem fails kit review, kit unit --affected and unit.sh as a failure, not a usage error", t => {
  const f = repo(t, { project: "kit-land" });
  const review = f.run(["review"]);
  assert.equal(review.status, 1, review.stdout + review.stderr);
  assert.match(review.stderr, /^problem: add "branches": \{ "land": "<branch>" \} to scripts\/agents\/kit\.json$/m);
  assert.doesNotMatch(review.stderr, /Usage:/);
  const broken = repo(t, '{ "project": ');
  const unit = spawnSync("bash", [resolve("unit.sh"), "tests/a.test.ts"], { cwd: broken.root, env: broken.env, encoding: "utf8" });
  assert.equal(unit.status, 1, unit.stdout + unit.stderr);
  assert.match(unit.stderr, /^unit\.sh: scripts\/agents\/kit\.json is unreadable: /m);
  // kit unit with a named file ends on the problem unit.sh printed, without its prefix.
  const named = broken.run(["unit", "tests/a.test.ts"]);
  assert.equal(named.status, 1, named.stdout + named.stderr);
  assert.doesNotMatch(named.stderr, /Usage:/);
  const cause = unit.stderr.trimEnd().replace(/^unit\.sh: /, "");
  assert.match(cause, /^scripts\/agents\/kit\.json is unreadable: \S/);
  assert.ok(named.stderr.split("\n").includes(`problem: ${cause}`), named.stderr);
  assert.equal(lastLine(named), `RESULT: fail unit ${cause}`);
  const affected = broken.run(["unit", "--affected"]);
  assert.equal(affected.status, 1, affected.stdout + affected.stderr);
  assert.match(affected.stderr, /^problem: scripts\/agents\/kit\.json is unreadable: /m);
  assert.doesNotMatch(affected.stderr, /Usage:/);
  assert.match(lastLine(affected)!, /^RESULT: fail unit scripts\/agents\/kit\.json is unreadable: /);
  const missing = repo(t);
  const none = missing.run(["unit", "--affected"]);
  assert.equal(none.status, 1, none.stdout + none.stderr);
  assert.match(none.stderr, new RegExp(`^problem: ${noFile.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "m"));
  assert.doesNotMatch(none.stderr, /Usage:/);
  assert.equal(lastLine(none), `RESULT: fail unit ${noFile}`);
});

test("the kit's own CI runs on pull requests and pushes into its land, release and CI branches", () => {
  // Without this, a PR into a newly named land branch gets no CI and kit pr lands it after review with "ci: none",
  // and kit wait ci (branches.ci, else branches.land) waits for a run that never starts.
  const { branches } = JSON.parse(readFileSync("scripts/agents/kit.json", "utf8"));
  const workflow = readFileSync(".github/workflows/ci.yml", "utf8");
  for (const event of ["pull_request", "push"]) {
    const line = workflow.match(new RegExp(`^  ${event}:\\n    branches: \\[([^\\]]*)\\]`, "m"));
    assert.ok(line, `ci.yml has no "${event}: branches: [...]" list`);
    const listed = line[1].split(",").map(name => name.trim());
    for (const branch of new Set([branches.land, branches.release, branches.ci ?? branches.land])) assert.ok(listed.includes(branch), `ci.yml ${event} does not list ${branch}`);
  }
});

test("branches.direct (a private repo landing straight on main) needs one branch as land and release, and must be true or false", t => {
  const settings = (branches: object) => ({ project: "x", branches });
  assert.deepEqual(kitSettingsProblems(settings({ land: "main", release: "main", direct: true })), []);
  assert.deepEqual(kitSettingsProblems(settings({ land: "dev", release: "main", direct: false })), []);
  const sameBranch = 'direct landing needs the same branch as "land" and "release" in scripts/agents/kit.json (for example both "main")';
  assert.deepEqual(kitSettingsProblems(settings({ land: "dev", release: "main", direct: true })), [sameBranch]);
  assert.deepEqual(kitSettingsProblems(settings({ land: "main", direct: true })), [sameBranch]);
  assert.deepEqual(kitSettingsProblems(settings({ land: "main", release: "main", direct: "yes" })), ['"branches.direct" must be true or false in scripts/agents/kit.json']);
  // The reader every command uses throws the same plain line.
  const dir = temp(t);
  mkdirSync(join(dir, "scripts/agents"), { recursive: true });
  writeFileSync(join(dir, "scripts/agents/kit.json"), JSON.stringify(settings({ land: "dev", release: "main", direct: true })));
  assert.throws(() => kitSettings(dir), new RegExp(sameBranch.replace(/[()]/g, "\\$&")));
});

test("directPush.paths (the notes list) must be a non-empty list of plain paths, as the push guard reads it", t => {
  const settings = (directPush: unknown) => ({ project: "x", branches: { land: "main", release: "main", direct: true }, directPush });
  assert.deepEqual(kitSettingsProblems(settings({ paths: ["**/*.md", "youtube/**/*.json"] })), []);
  const bad = '"directPush.paths" must be a non-empty list of plain paths (no leading /, no .., no pathspec magic) in scripts/agents/kit.json, like ["**/*.md"]';
  for (const directPush of [null, "**/*.md", {}, { paths: [] }, { paths: "**/*.md" }, { paths: ["**/*.md", 3] }, { paths: [""] },
    { paths: ["/docs/*.md"] }, { paths: [":(top)*.md"] }, { paths: ["!x"] }, { paths: ["docs/../*.md"] }, { paths: [" a.md"] }, { paths: ["a\nb.md"] }])
    assert.deepEqual(kitSettingsProblems(settings(directPush)), [bad], JSON.stringify(directPush));
  const dir = temp(t);
  mkdirSync(join(dir, "scripts/agents"), { recursive: true });
  writeFileSync(join(dir, "scripts/agents/kit.json"), JSON.stringify(settings({ paths: [] })));
  assert.throws(() => kitSettings(dir), { message: bad });
});
