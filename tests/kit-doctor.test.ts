import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { kitFiles } from "./support/kit-files.ts";
import { insideKitPrLock, kitEnv } from "./support/kit-env.ts";
import { loadLimit } from "./support/machine-load.ts";
import { onLinux, onMacos, pathWithoutBwrap } from "./support/no-bwrap.ts";

const repo = resolve(".");
const kit = join(repo, "kit");
const doctor = join(repo, "kit.d/doctor");
const library = join(repo, "kit-lib.sh");

function temp(t: { after: (fn: () => void) => void }) {
  const directory = mkdtempSync(join(tmpdir(), "kit-doctor-"));
  // A machine-copy fixture is read-only, as kit update leaves it.
  t.after(() => { spawnSync("chmod", ["-R", "u+w", directory]); rmSync(directory, { recursive: true, force: true }); });
  return directory;
}

function git(root: string, ...args: string[]) {
  const result = spawnSync("git", ["-C", root, ...args], { encoding: "utf8", timeout: 5000 });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function commit(root: string, ...files: string[]) {
  git(root, "add", ...files);
  git(root, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-m", "fixture");
}

function executable(file: string, body: string) {
  writeFileSync(file, `#!/bin/bash\n${body}\n`);
  chmodSync(file, 0o755);
}

function fixture(t: { after: (fn: () => void) => void }) {
  const directory = temp(t);
  const main = join(directory, "native-site-editor");
  const dev = `${main}-dev`;
  const build = `${main}-build-x`;
  git(directory, "init", "--bare", "--initial-branch=dev", "origin.git");
  git(directory, "clone", join(directory, "origin.git"), main);
  git(main, "checkout", "-b", "main");
  mkdirSync(join(main, "scripts/agents/hooks"), { recursive: true });
  for (const name of ["run.sh", "bash-guard.sh"]) {
    copyFileSync(join(repo, "hooks", name), join(main, "scripts/agents/hooks", name));
  }
  mkdirSync(join(main, ".claude"));
  mkdirSync(join(main, ".codex"));
  writeFileSync(join(main, ".claude/settings.json"), "{}\n");
  writeFileSync(join(main, ".codex/hooks.json"), "{}\n");
  writeFileSync(join(main, "scripts/agents/kit.json"), JSON.stringify({ project: "native-site-editor", branches: { land: "dev" },
    devRoot: dev, sharedNodeModules: join(dev, "node_modules") }));
  commit(main, "scripts", ".claude", ".codex");
  git(main, "push", "origin", "HEAD:dev");
  git(main, "fetch", "origin");
  git(main, "worktree", "add", "-b", "dev", dev, "origin/dev");
  git(main, "worktree", "add", "-b", "build/x", build, "origin/dev");
  mkdirSync(join(dev, "node_modules"));
  symlinkSync(join(dev, "node_modules"), join(build, "node_modules"));
  symlinkSync(join(dev, "node_modules"), join(main, "node_modules"));
  // A small command set keeps doctor's help check quick; one test covers the real commands.
  const commands = join(directory, "commands");
  mkdirSync(commands);
  symlinkSync(doctor, join(commands, "doctor"));
  executable(join(commands, "ok"), 'printf "Usage: kit ok\\n"');
  const run = (args: string[] = [], root = build, env: NodeJS.ProcessEnv = {}, direct = false) => spawnSync(
    "/bin/bash", direct ? [doctor, ...args] : [kit, "doctor", ...args], {
      cwd: root, encoding: "utf8", timeout: 10_000,
      env: { ...kitEnv(), KIT_ROOT: root, KIT_MAIN_ROOT: main, KIT_LIB: library,
        KIT_COMMANDS_DIR: commands, KIT_GROK: join(directory, "no-grok"), KIT_SKILL_HOME: directory, ...env },
    },
  );
  return { directory, main, dev, build, commands, run };
}

// Without Node the RESULT line keeps its words (kit_result holds back only a URL it cannot hide, TOOLS-395), and
// kit-lib.sh says on stderr that Node is missing.
function failure(result: ReturnType<typeof spawnSync<string>>, name: string, noNode = false) {
  assert.equal(result.status, 1, result.stdout + result.stderr);
  const lines = result.stdout.trimEnd().split("\n");
  assert.equal(lines.filter(line => line.startsWith("RESULT: ")).length, 1);
  // The kit note shows whenever the kit's own version runs; the PR target, skills and API route notes always show.
  assert.equal(lines.filter(line => !line.startsWith("✓ kit: ") && !line.startsWith("✗ PR target: ") && !/^[✓✗] skills map: /.test(line) && !line.startsWith("api route: ") && !/^(✗ )?(key lock|keyed steps): /.test(line)).length, 13, result.stdout);
  assert.ok(lines.some(line => line.startsWith(`✗ ${name}: `) && line.includes("; fix: ")), result.stdout);
  assert.equal(lines.at(-1), `RESULT: fail doctor 1 failed: ${name}`);
  assert.equal(result.stderr, noNode ? "kit: no Node >=24 found (system, npx cache or nvm)\n" : "");
}

test("doctor checks all eleven conditions quickly, notes Grok, and quiet success prints only RESULT", (t) => {
  const f = fixture(t);
  // Git tracks only the executable bit; the rest of the mode follows the umask.
  assert.equal(statSync(doctor).mode & 0o111, 0o111);
  const start = performance.now();
  const result = f.run();
  const elapsed = performance.now() - start;
  assert.equal(result.status, 0, result.stdout + result.stderr);
  // 4 s (TOOLS-537): doctor runs 2.3-2.8 s on Lex's quiet 16-core machine; a hang still trips the 10 s run timeout first.
  const quick = loadLimit(4000);
  assert.ok(elapsed < quick.ms, `doctor took ${Math.round(elapsed)} ms; ${quick.note}`);
  const lines = result.stdout.trimEnd().split("\n");
  assert.deepEqual(lines.slice(0, 14).map(line => line.split(":")[0]), [
    "✓ settings", "✓ place", "✓ base", "✓ hook config", "✓ hooks live", "✓ node", "✓ node_modules", "✓ conflicts", "✓ commands", "✓ help", "✓ kit home", "✓ kit", "✗ PR target", "✗ grok",
  ]);
  assert.equal(lines[0], "✓ settings: scripts/agents/kit.json (native-site-editor, lands on dev)");
  assert.equal(lines[8], `✓ commands: 2 in ${f.commands} (KIT_COMMANDS_DIR)`);
  assert.equal(lines[9], "✓ help: 2 commands answer --help");
  assert.equal(lines[10], `✓ kit home: a copy of ${realpathSync(dirname(library))} runs kit version for a project with only its settings and front door`);
  // The kit's commit and age beside the project's is a note, not a counted check.
  assert.match(lines[11], new RegExp(`^✓ kit: commit [0-9a-f]{7,} \\(checkout ${repo}, commit \\d+ \\w+ old\\); project [0-9a-f]{7,}$`));
  // The fixture's origin is a folder, so kit pr would have no repo to open a PR in: a note, not a counted check.
  assert.equal(lines[12], `✗ PR target: origin (${join(f.directory, "origin.git")}) is not a GitHub repo gh knows, so kit pr cannot open a PR; ` +
    "fix: git remote set-url origin <the project's GitHub repo>, or gh auth login for its host");
  assert.equal(lines[13], "✗ grok: not installed (optional reviewer); fix: install the grok CLI for Grok reviews");
  // The fixture's machine has no skills: each one the skills map names is a note, never a failure.
  assert.match(lines[14], /^✗ skills map: 20 of 20 skills it names are not on this machine: caveman, good-css, .*, emil-prep-for-prod \(optional; briefs give the kit's own line instead\); fix: /);
  // The opt-in API credit route is off here: one note, not a counted check.
  assert.equal(lines[15], "api route: off (headless Claude calls use the subscription; KIT_API_KEY_FILE turns the API route on)");
  // The key lock: one note, on where bubblewrap runs, else a ✗ note (never a counted check).
  assert.match(lines[16], /^(key lock: on \(bubblewrap runs; agents the kit starts cannot read the key files\)|key lock: on \(inside kit pr's key lock for its checks: .*\)|✗ key lock: .*)$/);
  // Keyed steps (TOOLS-390): whether git's ssh runs in the clean room here, one note under the key lock's.
  assert.match(lines[17], /^(keyed steps: clean room on \(git's ssh starts where the worktrees and the Git folder are empty\)|keyed steps: inside kit pr's key lock for its checks: .*|keyed steps: not on this machine .*|✗ keyed steps: .*)$/);
  assert.equal(lines.length, 19);
  assert.match(lines[18], /^RESULT: ok doctor 11\/11 checks passed(; warning: (key lock (cannot start|has a gap|is off) \(see the ✗ key lock line\)|keyed steps cannot start their clean room \(see the ✗ keyed steps line\)))?$/);
  assert.equal(result.stderr, "");
  const quiet = f.run(["--quiet"]);
  assert.equal(quiet.status, 0, quiet.stderr);
  assert.equal(quiet.stdout, "RESULT: ok doctor 11/11 checks passed\n");
  assert.equal(quiet.stderr, "");
});

test("doctor reports a logged-in or logged-out Grok CLI without failing", (t) => {
  const f = fixture(t);
  const grok = join(f.directory, "grok");
  executable(grok, 'printf "You are logged in with grok.com.\\n\\nDefault model: grok-4.7\\n"');
  const ready = f.run([], f.build, { KIT_GROK: grok });
  assert.equal(ready.status, 0, ready.stdout + ready.stderr);
  assert.ok(ready.stdout.includes("✓ grok: installed and logged in (optional reviewer)\n"), ready.stdout);
  executable(grok, 'printf "You are not logged in.\\n"; exit 1');
  const signedOut = f.run([], f.build, { KIT_GROK: grok });
  assert.equal(signedOut.status, 0, signedOut.stdout + signedOut.stderr);
  assert.ok(signedOut.stdout.includes("✗ grok: not logged in (optional reviewer); fix: grok login\n"), signedOut.stdout);
  assert.equal(f.run(["--quiet"], f.build, { KIT_GROK: grok }).stdout, "RESULT: ok doctor 11/11 checks passed\n");
  // A hung, failing or reworded CLI is not mistaken for a logged-out one.
  executable(grok, 'printf "Logged in as lex\\n"');
  const reworded = f.run([], f.build, { KIT_GROK: grok });
  assert.equal(reworded.status, 0, reworded.stdout + reworded.stderr);
  assert.ok(reworded.stdout.includes("✗ grok: unrecognised 'grok models' output (optional reviewer); fix: run grok models and check its login line\n"), reworded.stdout);
  executable(grok, "sleep 5");
  const hung = f.run([], f.build, { KIT_GROK: grok, KIT_GROK_TIMEOUT: "0.2" });
  assert.equal(hung.status, 0, hung.stdout + hung.stderr);
  assert.ok(hung.stdout.includes("✗ grok: 'grok models' timed out (optional reviewer); fix: check the network or the grok CLI\n"), hung.stdout);
  executable(grok, 'printf "error: connection refused\\n" >&2; exit 3');
  const offline = f.run([], f.build, { KIT_GROK: grok });
  assert.equal(offline.status, 0, offline.stdout + offline.stderr);
  assert.ok(offline.stdout.includes("✗ grok: 'grok models' failed with status 3 (optional reviewer); fix: check the network or the grok CLI\n"), offline.stdout);
});

test("doctor rejects the main checkout even through an alias", (t) => {
  const f = fixture(t);
  const alias = join(f.directory, "main-alias");
  symlinkSync(f.main, alias);
  failure(f.run([], alias), "place");
});

test("doctor rejects the dev worktree but notes its allowed base and real dependencies", (t) => {
  const f = fixture(t);
  const result = f.run([], f.dev);
  failure(result, "place");
  assert.match(result.stdout, /✓ base: dev in the dev worktree/);
  assert.match(result.stdout, /✓ node_modules: .*\(dev worktree\)/);
});

test("doctor rejects an unrelated branch", (t) => {
  const f = fixture(t);
  // Keep the tracked hook files while creating a commit with no parent.
  git(f.build, "checkout", "--orphan", "unrelated");
  git(f.build, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-m", "unrelated");
  const result = f.run();
  failure(result, "base");
  assert.match(result.stdout, /not based on origin\/dev \(merge-base none\)/);
});

test("doctor's worktree hints name the shared kit's worktree.sh, which exists, not a scripts/agents/worktree.sh the project lacks (TOOLS-380)", (t) => {
  const f = fixture(t);
  assert.ok(statSync(join(repo, "worktree.sh")).isFile(), "the kit's own worktree.sh is the file the hint names");
  const hint = '"$(scripts/agents/kit --home)/worktree.sh"';
  // The dev worktree is the wrong place to build: doctor says how to make a build worktree.
  const place = f.run([], f.dev);
  failure(place, "place");
  const placeLine = place.stdout.split("\n").find(line => line.startsWith("✗ place: "));
  assert.ok(placeLine?.includes(`create a worktree with ${hint} <branch> origin/dev`), placeLine);
  // A branch with no common history with origin/dev gets the same hint when it is recreated.
  git(f.build, "checkout", "--orphan", "unrelated");
  git(f.build, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-m", "unrelated");
  const base = f.run();
  failure(base, "base");
  const baseLine = base.stdout.split("\n").find(line => line.startsWith("✗ base: "));
  assert.ok(baseLine?.includes(`recreate with ${hint} <branch> origin/dev`), baseLine);
  for (const line of [placeLine, baseLine]) assert.ok(!line?.includes("scripts/agents/worktree.sh"), line);
});

test("doctor reports missing origin/dev", (t) => {
  const f = fixture(t);
  // GitHub no longer has dev either, so doctor's own fetch cannot bring it back.
  git(join(f.directory, "origin.git"), "branch", "-m", "dev", "old-dev");
  git(f.build, "update-ref", "-d", "refs/remotes/origin/dev");
  const result = f.run();
  failure(result, "base");
  assert.match(result.stdout, /missing origin\/dev \(fetch failed; judged the last fetched origin\/dev\); fix: git fetch origin/);
});

test("doctor fetches the land branch before judging the base", (t) => {
  const f = fixture(t);
  // Another clone lands a commit on GitHub; this clone has not fetched it.
  const other = join(f.directory, "other");
  git(f.directory, "clone", "-q", "--branch", "dev", join(f.directory, "origin.git"), other);
  writeFileSync(join(other, "landed.txt"), "landed elsewhere\n");
  commit(other, "landed.txt");
  git(other, "push", "-q", "origin", "dev");
  const result = f.run();
  assert.equal(result.status, 0, result.stdout);
  assert.match(result.stdout, /✓ base: 1 commits behind origin\/dev; rebase before landing\n/);
  assert.equal(git(f.build, "rev-parse", "origin/dev"), git(other, "rev-parse", "HEAD"));
});

test("doctor accepts a branch cut from an earlier fetched dev tip", (t) => {
  const f = fixture(t);
  writeFileSync(join(f.build, "branch.txt"), "independent branch work\n");
  commit(f.build, "branch.txt");
  writeFileSync(join(f.dev, "advance.txt"), "new dev work\n");
  commit(f.dev, "advance.txt");
  git(f.dev, "push", "origin", "dev");
  git(f.build, "fetch", "origin");
  const result = f.run();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /✓ base: 1 commits behind origin\/dev; rebase before landing/);
});

test("doctor rejects a base that stopped being the dev tip over a day ago, across later fetches", (t) => {
  const f = fixture(t);
  const old = git(f.build, "rev-parse", "HEAD");
  const advance = (name: string, env: NodeJS.ProcessEnv = {}) => {
    writeFileSync(join(f.dev, name), "new dev work\n");
    commit(f.dev, name);
    // Pushing updates the shared origin/dev ref; the reflog records the committer date.
    const pushed = spawnSync("git", ["-C", f.dev, "push", "origin", "dev"], { encoding: "utf8", env: { ...process.env, ...env } });
    assert.equal(pushed.status, 0, pushed.stderr);
    git(f.build, "fetch", "origin");
  };
  const twoDaysAgo = `${Math.floor(Date.now() / 1000) - 2 * 86400} +0000`;
  advance("first.txt", { GIT_COMMITTER_DATE: twoDaysAgo });
  advance("second.txt");
  const result = f.run();
  failure(result, "base");
  assert.ok(result.stdout.includes(`stale: origin/dev moved on from merge-base ${old.slice(0, 7)} over a day ago`), result.stdout);
});

test("doctor rejects a common ancestor that was never a fetched dev tip", (t) => {
  const f = fixture(t);
  const old = git(f.build, "rev-parse", "HEAD");
  writeFileSync(join(f.dev, "advance.txt"), "new dev work\n");
  commit(f.dev, "advance.txt");
  git(f.dev, "push", "origin", "dev");
  git(f.build, "fetch", "origin");
  git(f.build, "reflog", "expire", "--expire=all", "refs/remotes/origin/dev");
  const result = f.run();
  failure(result, "base");
  assert.ok(result.stdout.includes(`merge-base ${old.slice(0, 7)}`));
});

// techies-playground's settings (research 04): lands on main, its own node_modules or none, work in the main checkout.
function playground(t: { after: (fn: () => void) => void }, extra: Record<string, unknown> = {}, remote = true) {
  const directory = temp(t), root = join(directory, "techies-playground");
  if (remote) {
    git(directory, "init", "-q", "--bare", "--initial-branch=main", "origin.git");
    git(directory, "clone", "-q", join(directory, "origin.git"), root);
  } else git(directory, "init", "-q", "--initial-branch=main", root);
  mkdirSync(join(root, "scripts/agents/hooks"), { recursive: true });
  for (const name of ["run.sh", "bash-guard.sh"]) copyFileSync(join(repo, "hooks", name), join(root, "scripts/agents/hooks", name));
  mkdirSync(join(root, ".claude")); mkdirSync(join(root, ".codex"));
  writeFileSync(join(root, ".claude/settings.json"), "{}\n");
  writeFileSync(join(root, ".codex/hooks.json"), "{}\n");
  writeFileSync(join(root, "scripts/agents/kit.json"), JSON.stringify({ project: "techies-playground", mainRoot: root,
    branches: { land: "main", release: "main", ci: "main" }, checks: { test: "npm test" }, ...extra }));
  commit(root, "scripts", ".claude", ".codex");
  if (remote) git(root, "push", "-q", "origin", "main");
  const commands = join(directory, "commands");
  mkdirSync(commands);
  symlinkSync(doctor, join(commands, "doctor"));
  const run = (env: NodeJS.ProcessEnv = {}) => spawnSync("/bin/bash", [kit, "doctor"], {
    cwd: root, encoding: "utf8", timeout: 10_000,
    env: { ...kitEnv(), KIT_ROOT: root, KIT_MAIN_ROOT: "", KIT_LIB: library, KIT_COMMANDS_DIR: commands, KIT_GROK: join(directory, "no-grok"), KIT_SKILL_HOME: directory, ...env },
  });
  return { directory, root, run };
}

test("doctor passes in the main checkout with allowMainCheckout and skips node_modules without sharedNodeModules", (t) => {
  const refused = playground(t).run();
  assert.equal(refused.status, 1, refused.stdout);
  assert.match(refused.stdout, /✗ place: main or dev worktree/);
  const f = playground(t, { allowMainCheckout: true });
  const result = f.run();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.ok(result.stdout.includes(`✓ settings: scripts/agents/kit.json (techies-playground, lands on main)\n`), result.stdout);
  assert.ok(result.stdout.includes(`✓ place: ${f.root} (main checkout; allowMainCheckout)\n`), result.stdout);
  assert.match(result.stdout, /✓ base: main in the main checkout, 0 commits behind origin\/main\n/);
  assert.match(result.stdout, /✓ node_modules: skipped \(no sharedNodeModules in scripts\/agents\/kit\.json\)\n/);
  assert.match(result.stdout, /RESULT: ok doctor 11\/11 checks passed\n$/);
});

test("in an allowMainCheckout main checkout doctor counts commits behind on the land branch and judges other branches by merge-base", (t) => {
  const f = playground(t, { allowMainCheckout: true });
  const other = join(f.directory, "other");
  git(f.directory, "clone", "-q", join(f.directory, "origin.git"), other);
  for (const name of ["a.txt", "b.txt"]) { writeFileSync(join(other, name), `${name}\n`); commit(other, name); }
  git(other, "push", "-q", "origin", "main");
  const behind = f.run();
  assert.equal(behind.status, 0, behind.stdout);
  assert.match(behind.stdout, /^✓ base: main in the main checkout, 2 commits behind origin\/main$/m);
  git(f.root, "merge", "-q", "--ff-only", "origin/main");
  git(f.root, "checkout", "-q", "-b", "feature");
  const feature = f.run();
  assert.equal(feature.status, 0, feature.stdout);
  assert.match(feature.stdout, /^✓ base: contains origin\/main [0-9a-f]{7}$/m);
  git(f.root, "checkout", "-q", "--orphan", "unrelated");
  commit(f.root, "scripts");
  const unrelated = f.run();
  assert.match(unrelated.stdout, /^✗ base: not based on origin\/main \(merge-base none\)/m);
});

test("doctor adds the project's checks.doctor lines and the playwright module, each counted", (t) => {
  const f = playground(t, { allowMainCheckout: true, playwright: "vendor/playwright/index.mjs",
    checks: { test: "npm test", doctor: ["printf 'Python 3.12.3\\n'", "printf 'no browser\\n' >&2; exit 3"] } });
  const result = f.run();
  assert.equal(result.status, 1, result.stdout);
  assert.ok(result.stdout.includes(`✗ playwright: ${f.root}/vendor/playwright/index.mjs is missing; fix: install Playwright there`), result.stdout);
  assert.ok(result.stdout.includes("✓ printf 'Python 3.12.3\\n': Python 3.12.3\n"), result.stdout);
  assert.ok(result.stdout.includes(`✗ printf 'no browser\\n' >&2; exit 3: exit 3: no browser; fix: see "checks.doctor" in scripts/agents/kit.json\n`), result.stdout);
  assert.match(result.stdout, /RESULT: fail doctor 2 failed: playwright,printf 'no browser\\n' >&2; exit 3\n$/);
  mkdirSync(join(f.root, "vendor/playwright"), { recursive: true });
  writeFileSync(join(f.root, "vendor/playwright/index.mjs"), "export {};\n");
  const found = f.run();
  assert.ok(found.stdout.includes(`✓ playwright: ${f.root}/vendor/playwright/index.mjs\n`), found.stdout);
  // The module env override wins over the setting.
  const moved = f.run({ KIT_PLAYWRIGHT_MODULE: join(f.directory, "missing.mjs") });
  assert.ok(moved.stdout.includes(`✗ playwright: ${join(f.directory, "missing.mjs")} is missing`), moved.stdout);
  const passing = playground(t, { allowMainCheckout: true, checks: { test: "npm test", doctor: "node --version" } }).run();
  assert.equal(passing.status, 0, passing.stdout);
  assert.match(passing.stdout, /✓ node --version: v\d+/);
  assert.match(passing.stdout, /RESULT: ok doctor 12\/12 checks passed\n$/);
});

test("doctor lists skillGuard.allow's own skills, counted, and fails on another skill path or a too-wide entry", (t) => {
  const plain = playground(t, { allowMainCheckout: true }).run();
  assert.doesNotMatch(plain.stdout, /skills:/);
  // A null list is unset for doctor and the guard alike.
  assert.doesNotMatch(playground(t, { allowMainCheckout: true, skillGuard: { allow: null } }).run().stdout, /skills:/);
  // The kit's own repo refuses the list; the fix is to drop it, never to name a folder.
  const kitRepo = playground(t, { allowMainCheckout: true, skillGuard: { allow: [".claude/skills/heron"] } });
  mkdirSync(join(kitRepo.root, "kit.d"));
  writeFileSync(join(kitRepo.root, "skill-guard.mjs"), "\n"); writeFileSync(join(kitRepo.root, "kit.d/doctor"), "\n");
  commit(kitRepo.root, "skill-guard.mjs", "kit.d");
  const refused = kitRepo.run();
  assert.ok(refused.stdout.includes(`✗ skills: scripts/agents/kit.json: skillGuard.allow is refused in the kit's own repo, which never keeps a skill; fix: remove "skillGuard" from scripts/agents/kit.json (the kit repo never keeps a skill)\n`), refused.stdout);
  const empty = playground(t, { allowMainCheckout: true, skillGuard: { allow: [] } }).run();
  assert.equal(empty.status, 0, empty.stdout);
  assert.ok(empty.stdout.includes("✓ skills: allowed own skills: none (skillGuard.allow); no other skill paths tracked\n"), empty.stdout);
  const f = playground(t, { allowMainCheckout: true, skillGuard: { allow: [".claude/skills/heron"] } });
  mkdirSync(join(f.root, ".claude/skills/heron"), { recursive: true });
  writeFileSync(join(f.root, ".claude/skills/heron/SKILL.md"), "x\n");
  git(f.root, "add", "-f", ".claude/skills"); commit(f.root);
  const listed = f.run();
  assert.equal(listed.status, 0, listed.stdout);
  assert.ok(listed.stdout.includes("✓ skills: allowed own skills: .claude/skills/heron (skillGuard.allow); no other skill paths tracked\n"), listed.stdout);
  assert.match(listed.stdout, /RESULT: ok doctor 12\/12 checks passed\n$/);
  mkdirSync(join(f.root, "skills"));
  writeFileSync(join(f.root, "skills/egret.md"), "x\n");
  git(f.root, "add", "-f", "skills"); commit(f.root);
  const other = f.run();
  assert.equal(other.status, 1, other.stdout);
  assert.ok(other.stdout.includes("✗ skills: skills/egret.md: a skill file or skills/ folder is tracked; fix: remove the skill files (paid skills never go in a repo);"), other.stdout);
  writeFileSync(join(f.root, "scripts/agents/kit.json"), JSON.stringify({ project: "techies-playground", mainRoot: f.root, allowMainCheckout: true,
    branches: { land: "main" }, skillGuard: { allow: [".claude/skills"] } }));
  const wide = f.run();
  assert.ok(wide.stdout.includes('✗ skills: scripts/agents/kit.json: skillGuard.allow entry ".claude/skills" is not one skill folder\'s repo path (and 2 more); fix: name one skill folder per entry'), wide.stdout);
});

test("the doctor RESULT counts every line it checked, but not the optional grok and kit notes", (t) => {
  const f = playground(t, { allowMainCheckout: true, playwright: "vendor/playwright", checks: { doctor: "true" } });
  mkdirSync(join(f.root, "vendor/playwright"), { recursive: true });
  const grok = join(f.directory, "grok");
  executable(grok, 'printf "You are logged in with grok.com.\\n"');
  const result = f.run({ KIT_GROK: grok });
  assert.equal(result.status, 0, result.stdout);
  assert.match(result.stdout, /^✓ grok: installed and logged in \(optional reviewer\)$/m);
  assert.match(result.stdout, /^✓ kit: commit /m);
  assert.equal(result.stdout.split("\n").filter(line => line.startsWith("✓ ")).length, 15);
  assert.match(result.stdout, /RESULT: ok doctor 13\/13 checks passed\n$/);
});

test("a checks.doctor command that hangs fails as timed out", (t) => {
  const result = playground(t, { allowMainCheckout: true, checks: { doctor: "sleep 5" } }).run({ KIT_DOCTOR_CHECK_TIMEOUT: "0.3" });
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stdout, /^✗ sleep 5: timed out; fix: see "checks\.doctor" in scripts\/agents\/kit\.json$/m);
});

test("doctor notes a failed fetch on a passing base and judges the last fetched tip", (t) => {
  const f = fixture(t);
  git(f.build, "remote", "set-url", "origin", join(f.directory, "unreachable.git"));
  const result = f.run();
  assert.equal(result.status, 0, result.stdout);
  assert.match(result.stdout, /^✓ base: contains origin\/dev [0-9a-f]{7} \(fetch failed; judged the last fetched origin\/dev\)$/m);
});

test("doctor says no GitHub repo for a repo without a remote and still passes", (t) => {
  const result = playground(t, { allowMainCheckout: true }, false).run();
  assert.equal(result.status, 0, result.stdout);
  assert.match(result.stdout, /✓ base: no GitHub repo \(no origin remote\); nothing to fetch\n/);
  assert.match(result.stdout, /^✓ PR target: none \(no origin remote\)$/m);
});

test("doctor shows the GitHub repo PRs go to: origin's, never the upstream a site made from the starter has", (t) => {
  const f = fixture(t);
  // insteadOf keeps fetches on the local origin while origin names the site's GitHub repo.
  git(f.build, "config", `url.${join(f.directory, "origin.git")}.insteadOf`, "git@github.com:acme/site.git");
  git(f.build, "remote", "set-url", "origin", "git@github.com:acme/site.git");
  const alone = f.run();
  assert.equal(alone.status, 0, alone.stdout);
  assert.match(alone.stdout, /^✓ PR target: acme\/site \(origin\)$/m);
  // origin wins over a GH_REPO already set, as kit pr tells gh.
  assert.match(f.run([], f.build, { GH_REPO: "acme/starter" }).stdout, /^✓ PR target: acme\/site \(origin\)$/m);
  git(f.build, "remote", "add", "upstream", "https://github.com/acme/starter.git");
  git(f.build, "remote", "add", "mirror", "https://git.example.com/acme/site.git");
  const result = f.run();
  assert.equal(result.status, 0, result.stdout);
  assert.match(result.stdout, /^✓ PR target: acme\/site \(origin; other remotes not used: mirror, upstream\)$/m);
  assert.match(result.stdout, /RESULT: ok doctor 11\/11 checks passed\n$/);
  // An enterprise origin keeps its host.
  git(f.build, "config", `url.${join(f.directory, "origin.git")}.insteadOf`, "git@git.example.com:acme/site.git");
  git(f.build, "remote", "set-url", "origin", "git@git.example.com:acme/site.git");
  assert.match(f.run().stdout, /^✓ PR target: git\.example\.com\/acme\/site \(origin; other remotes not used: mirror, upstream\)$/m);
  // A GitLab origin is no GitHub repo gh knows.
  const bin = join(f.directory, "bin");
  mkdirSync(bin);
  executable(join(bin, "ssh"), 'echo "hostname $3"');
  git(f.build, "config", `url.${join(f.directory, "origin.git")}.insteadOf`, "git@gitlab.com:acme/site.git");
  git(f.build, "remote", "set-url", "origin", "git@gitlab.com:acme/site.git");
  assert.match(f.run([], f.build, { PATH: `${bin}:${process.env.PATH}` }).stdout,
    /^✗ PR target: origin \(git@gitlab\.com:acme\/site\.git\) is not a GitHub repo gh knows, so kit pr cannot open a PR; /m);
  // A lookup that cannot run says so rather than blame a good origin.
  git(f.build, "remote", "set-url", "origin", "git@github.com:acme/site.git");
  const broken = f.run([], f.build, { KIT_LIB_MJS: join(f.directory, "missing/kit-lib.mjs") }, true).stdout;
  assert.match(broken, /^✗ PR target: not checked \(kit-lib\.mjs failed: .+\); fix: run scripts\/agents\/kit update$/m);
  assert.doesNotMatch(broken, /is not a GitHub repo/);
  // A folder origin with GH_REPO set: kit pr opens its PRs there.
  git(f.build, "remote", "set-url", "origin", join(f.directory, "origin.git"));
  assert.match(f.run([], f.build, { GH_REPO: "acme/site" }).stdout, /^✓ PR target: acme\/site \(GH_REPO; origin is not a GitHub repo\)$/m);
  // An origin whose url was taken out is named as such.
  git(f.build, "config", "--unset", "remote.origin.url");
  assert.match(f.run().stdout, /^✗ PR target: origin \(no url\) is not a GitHub repo gh knows, so kit pr cannot open a PR; /m);
  git(f.build, "config", "remote.origin.url", "git@github.com:acme/site.git");
  // A note, so --quiet leaves it out.
  assert.equal(f.run(["--quiet"]).stdout, "RESULT: ok doctor 11/11 checks passed\n");
});

test("doctor shows a token in origin's url by the host only", (t) => {
  const f = fixture(t);
  const token = "ke63-fake-token-0000";
  for (const url of [`https://ke63:${token}@gitlab.example.com/acme/site.git`, `https://x-access-token:${token}@github.com/acme/site.git`]) {
    git(f.build, "config", `url.${join(f.directory, "origin.git")}.insteadOf`, url);
    git(f.build, "remote", "set-url", "origin", url);
    const result = f.run();
    assert.equal(`${result.stdout}${result.stderr}`.includes(token), false, result.stdout + result.stderr);
    assert.match(result.stdout, url.includes("gitlab")
      ? /^✗ PR target: origin \(https:\/\/gitlab\.example\.com\/acme\/site\.git\) is not a GitHub repo gh knows, /m
      : /^✓ PR target: acme\/site \(origin\)$/m);
  }
});

test("doctor names missing hook configuration", (t) => {
  const f = fixture(t);
  rmSync(join(f.build, ".codex/hooks.json"));
  const result = f.run();
  failure(result, "hook config");
  assert.match(result.stdout, /✗ hook config: missing \.codex\/hooks.json;/);
});

test("doctor requires a live rejection from the real hook runner", (t) => {
  const f = fixture(t);
  writeFileSync(join(f.build, "scripts/agents/hooks/bash-guard.sh"), "exit 0\n");
  const result = f.run();
  failure(result, "hooks live");
  assert.match(result.stdout, /returned status 0 \(expected 2\)/);
});

test("doctor reports Node below 24 without searching the user's installations", (t) => {
  const f = fixture(t);
  const bin = join(f.directory, "bin");
  const empty = join(f.directory, "empty");
  mkdirSync(bin); mkdirSync(empty);
  executable(join(bin, "node"), "printf 'v22.0.0\\n'");
  failure(f.run([], f.build, { PATH: `${bin}:/usr/bin:/bin`, CLAUDE_NODE_SEARCH_ROOT: empty }, true), "node", true);
  // Run on its own with no root given, doctor needs Node to find the project, and says so in one RESULT line.
  const rootless = f.run([], f.build, { PATH: `${bin}:/usr/bin:/bin`, CLAUDE_NODE_SEARCH_ROOT: empty, KIT_ROOT: undefined, KIT_MAIN_ROOT: undefined }, true);
  assert.equal(rootless.status, 1, rootless.stderr);
  assert.equal(rootless.stdout, "RESULT: fail doctor cannot find the project without Node >=24 (system, npx cache or nvm); install Node 24 (nvm) or fix PATH\n");
  // Without Node the skill guard cannot run: a project's skills check says it skipped.
  const settings = JSON.parse(readFileSync(join(f.build, "scripts/agents/kit.json"), "utf8"));
  writeFileSync(join(f.build, "scripts/agents/kit.json"), JSON.stringify({ ...settings, skillGuard: { allow: [".claude/skills/heron"] } }));
  const skipped = f.run([], f.build, { PATH: `${bin}:/usr/bin:/bin`, CLAUDE_NODE_SEARCH_ROOT: empty }, true);
  assert.ok(skipped.stdout.includes("✓ skills: skipped (Node not found)\n"), skipped.stdout);
  // Node checks the settings file, so without it a file that is there goes unchecked; a missing one is still named.
  assert.ok(skipped.stdout.includes("✓ settings: skipped (Node >=24 not found)\n"), skipped.stdout);
  rmSync(join(f.build, "scripts/agents/kit.json"));
  const missing = f.run([], f.build, { PATH: `${bin}:/usr/bin:/bin`, CLAUDE_NODE_SEARCH_ROOT: empty }, true);
  assert.ok(missing.stdout.includes('✗ settings: no scripts/agents/kit.json; fix: add scripts/agents/kit.json with "project" and "branches": { "land": "<branch>" }\n'), missing.stdout);
});

test("doctor says a Node it skipped in the worktree is why it found none, not that Node is missing", (t) => {
  const f = fixture(t);
  const bin = join(f.directory, "bin");
  const empty = join(f.directory, "empty");
  const planted = join(f.build, "planted");
  const marker = join(f.directory, "planted-node-ran");
  mkdirSync(bin); mkdirSync(empty); mkdirSync(planted);
  executable(join(bin, "node"), "printf 'v22.0.0\\n'");
  executable(join(planted, "node"), `echo "ran $* from $(cat /proc/$PPID/cmdline | tr "\\\\0" " ")" >> ${JSON.stringify(marker)}; printf 'v99.0.0\\n'`);
  const env = { PATH: `${bin}:${planted}:/usr/bin:/bin`, CLAUDE_NODE_SEARCH_ROOT: empty };
  const result = f.run([], f.build, env, true);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.equal(result.stdout.trimEnd().split("\n").at(-1), "RESULT: fail doctor 1 failed: node");
  assert.match(result.stderr, /^kit: no Node >=24 found \(system, npx cache or nvm\)\nkit: a node the kit does not trust was skipped/);
  assert.match(result.stdout, /✗ node: Node >=24 not found; fix: a node the kit does not trust was skipped \(one inside this worktree/);
  const rootless = f.run([], f.build, { ...env, KIT_ROOT: undefined, KIT_MAIN_ROOT: undefined }, true);
  assert.equal(rootless.status, 1, rootless.stderr);
  assert.match(rootless.stdout, /^RESULT: fail doctor cannot find the project without Node >=24: a node the kit does not trust was skipped/);
  // Neither doctor's lookup nor its kit home check (a kit started in another project) runs it.
  assert.equal(existsSync(marker), false, existsSync(marker) ? readFileSync(marker, "utf8") : "");
});

// The kit home copy runs in a temporary project outside the worktree, where the worktree is an ordinary PATH folder:
// it runs only the Node doctor checked (KIT_NODE_PIN), so with an older Node first it never asks a node planted in
// the worktree for its version (TOOLS-496).
test("doctor's kit home copy runs only the Node doctor checked, never one planted in the worktree", (t) => {
  const f = fixture(t);
  const bin = join(f.directory, "bin");
  const trusted = join(f.directory, "trusted");
  const empty = join(f.directory, "empty");
  const planted = join(f.build, "planted");
  const marker = join(f.directory, "planted-node-ran");
  mkdirSync(bin); mkdirSync(trusted); mkdirSync(empty); mkdirSync(planted);
  executable(join(bin, "node"), "printf 'v22.0.0\\n'");
  symlinkSync(process.execPath, join(trusted, "node"));
  executable(join(planted, "node"), `echo "ran $*" >> ${JSON.stringify(marker)}; printf 'v99.0.0\\n'`);
  const result = f.run([], f.build, { PATH: `${bin}:${planted}:${trusted}:/usr/bin:/bin`, CLAUDE_NODE_SEARCH_ROOT: empty, KIT_NODE: undefined, KIT_NODE_FOUND_FOR: undefined, KIT_NODE_PIN: undefined }, true);
  assert.ok(result.stdout.includes(`✓ node: ${process.version}\n`), result.stdout + result.stderr);
  assert.ok(result.stdout.includes("✓ kit home: a copy of "), result.stdout + result.stderr);
  assert.equal(existsSync(marker), false, existsSync(marker) ? readFileSync(marker, "utf8") : "");
});

test("doctor shows the Node version without the carriage return Node on Windows ends it with", (t) => {
  const f = fixture(t);
  const bin = join(f.directory, "bin");
  mkdirSync(bin);
  executable(join(bin, "node"), `if [ "$1" = --version ]; then printf '${process.version}\\r\\n'; exit; fi\nexec '${process.execPath}' "$@"`);
  const result = f.run([], f.build, { PATH: `${bin}:/usr/bin:/bin`, KIT_NODE: undefined }, true);
  assert.ok(result.stdout.includes(`✓ node: ${process.version}\n`), result.stdout);
  assert.equal(result.stdout.includes("\r"), false);
});

test("doctor says the kit needs repair, not the settings, when Node runs but kit-lib.mjs does not load", (t) => {
  const f = fixture(t);
  // A kit library without review-findings.mjs, which kit-lib.mjs imports.
  const broken = join(f.directory, "broken-kit");
  mkdirSync(broken);
  for (const name of ["kit-lib.sh", "kit-lib.mjs", "atomic-write.mjs"]) copyFileSync(join(repo, name), join(broken, name));
  const result = f.run([], f.build, { KIT_LIB: join(broken, "kit-lib.sh") }, true);
  assert.ok(result.stdout.includes("✗ settings: scripts/agents/kit.json was not checked (kit-lib.mjs did not run); fix: repair the kit: run scripts/agents/kit update, or restore kit-lib.mjs and the files beside it\n"), result.stdout);
  assert.doesNotMatch(result.stdout, /edit scripts\/agents\/kit\.json/);
  // Run on its own with no root given, it cannot find the project, and says the kit needs repair, not Node.
  const rootless = f.run([], f.build, { KIT_LIB: join(broken, "kit-lib.sh"), KIT_ROOT: undefined, KIT_MAIN_ROOT: undefined }, true);
  assert.equal(rootless.status, 1, rootless.stderr);
  assert.equal(rootless.stdout, "RESULT: fail doctor cannot find the project: kit-lib.mjs did not load (its error is above); run scripts/agents/kit update to repair the kit\n");
});

for (const kind of ["missing", "real directory", "dangling link", "different shared directory", "shared missing", "shared dangling"]) {
  test(`doctor rejects node_modules: ${kind}`, (t) => {
    const f = fixture(t);
    const modules = join(f.build, "node_modules");
    rmSync(modules);
    if (kind === "real directory") mkdirSync(modules);
    if (kind === "dangling link") symlinkSync(join(f.directory, "missing"), modules);
    if (kind === "shared missing" || kind === "shared dangling") {
      rmSync(join(f.dev, "node_modules"), { recursive: true });
      if (kind === "shared dangling") symlinkSync(join(f.directory, "gone"), join(f.dev, "node_modules"));
    }
    if (kind === "different shared directory" || kind.startsWith("shared ")) {
      const other = join(f.directory, "other_modules");
      mkdirSync(other);
      symlinkSync(other, modules);
    }
    const result = f.run();
    failure(result, "node_modules");
    // A shared-folder problem names the setting and its path, not "the dev worktree".
    const shared = join(f.dev, "node_modules");
    const line = result.stdout.split("\n").find(text => text.startsWith("✗ node_modules: "));
    if (kind.startsWith("shared ")) {
      assert.equal(line, `✗ node_modules: shared ${shared} is missing or dangling; fix: restore it or fix sharedNodeModules in scripts/agents/kit.json`);
    }
    if (kind === "different shared directory") {
      assert.equal(line, `✗ node_modules: node_modules differs from sharedNodeModules (${shared}); fix: ln -s "$(realpath ${shared})" node_modules`);
    }
  });
}

test("doctor passes an installed node_modules without sharedNodeModules and says it is not shared", (t) => {
  const f = fixture(t);
  writeFileSync(join(f.build, "scripts/agents/kit.json"), JSON.stringify({ project: "native-site-editor", branches: { land: "dev" }, devRoot: f.dev }));
  const result = f.run();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.ok(result.stdout.includes(`✓ node_modules: ${realpathSync(join(f.dev, "node_modules"))} (not shared: no sharedNodeModules in scripts/agents/kit.json)\n`), result.stdout);
});

test("doctor names a missing jq instead of calling a good settings file unreadable", (t) => {
  const f = fixture(t);
  // Every command /usr/bin holds except jq, and the Node running this test as node; nothing else on PATH,
  // so a Node installed in /usr/bin cannot bring jq back. It assumes a merged /usr (bash, git and coreutils in /usr/bin).
  const bin = join(f.directory, "bin");
  mkdirSync(bin);
  for (const name of readdirSync("/usr/bin")) if (!["jq", "node"].includes(name)) symlinkSync(join("/usr/bin", name), join(bin, name));
  symlinkSync(process.execPath, join(bin, "node"));
  assert.notEqual(spawnSync("/bin/bash", ["-c", "command -v jq"], { env: { PATH: bin } }).status, 0, "jq is still on the test PATH");
  // The project's own checks and Playwright module cannot be read either; doctor says it skipped them.
  writeFileSync(join(f.build, "scripts/agents/kit.json"), JSON.stringify({ project: "native-site-editor", branches: { land: "dev" },
    devRoot: f.dev, sharedNodeModules: join(f.dev, "node_modules"), checks: { doctor: "true" } }));
  for (const direct of [true, false]) {
    const result = f.run([], f.build, { PATH: bin }, direct);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    const lines = result.stdout.trimEnd().split("\n");
    assert.ok(lines.includes("✗ settings: jq is not installed, so scripts/agents/kit.json cannot be read; fix: install jq"), result.stdout);
    // The checks that need a setting say jq skipped them; no other line blames the settings file.
    for (const name of ["place", "base", "node_modules", "playwright", "checks.doctor"]) assert.ok(lines.includes(`✓ ${name}: skipped (jq is not installed)`), result.stdout);
    assert.deepEqual(lines.filter(line => line.includes("scripts/agents/kit.json")), [lines.find(line => line.startsWith("✗ settings: "))]);
    // The hooks read their input with jq too, so the probe cannot be rejected; every other check passes or skips.
    assert.equal(lines.at(-1), "RESULT: fail doctor 2 failed: settings,hooks live");
    assert.ok(!lines.some(line => line.startsWith("✓ skills: ")), result.stdout);
  }
  // A project that sets skillGuard hears that jq skipped its skills check.
  writeFileSync(join(f.build, "scripts/agents/kit.json"), JSON.stringify({ project: "native-site-editor", branches: { land: "dev" },
    devRoot: f.dev, skillGuard: { allow: [".claude/skills/heron"] } }));
  assert.ok(f.run([], f.build, { PATH: bin }, true).stdout.includes("✓ skills: skipped (jq is not installed)\n"));
  // Without KIT_COMMANDS_DIR doctor reads the shared folder and would read the settings' commands folder;
  // without jq it skips that folder and says why, without blaming the settings file.
  mkdirSync(join(f.build, "scripts/agents/project.d"));
  writeFileSync(join(f.build, "scripts/agents/kit.json"), JSON.stringify({ project: "native-site-editor", branches: { land: "dev" },
    devRoot: f.dev, commands: "scripts/agents/project.d" }));
  const shared = readdirSync(dirname(doctor)).filter(name => !/^[._]/.test(name)).length;
  const own = f.run([], f.build, { PATH: bin, KIT_COMMANDS_DIR: "" }, true);
  const lines = own.stdout.trimEnd().split("\n");
  assert.ok(lines.includes(`✓ commands: ${shared} shared, project folder skipped (jq is not installed)`), own.stdout);
  assert.ok(lines.includes(`✓ kit home: a copy of ${realpathSync(dirname(dirname(doctor)))} runs kit version for a project with only its settings and front door`), own.stdout);
  assert.equal(lines.at(-1), "RESULT: fail doctor 2 failed: settings,hooks live");
  // KIT_PLAYWRIGHT_MODULE needs no jq, so doctor still checks the module it names.
  const module = join(f.directory, "playwright.js");
  writeFileSync(module, "");
  const named = f.run([], f.build, { PATH: bin, KIT_PLAYWRIGHT_MODULE: module }, true);
  assert.ok(named.stdout.split("\n").includes(`✓ playwright: ${module}`), named.stdout);
  assert.doesNotMatch(named.stdout, /playwright: skipped/);
  const gone = join(f.directory, "no-playwright.js");
  const missing = f.run([], f.build, { PATH: bin, KIT_PLAYWRIGHT_MODULE: gone }, true);
  assert.ok(missing.stdout.split("\n").includes(`✗ playwright: ${gone} is missing; fix: install Playwright there or fix "playwright" in scripts/agents/kit.json`), missing.stdout);
});

test("doctor names each command whose --help fails, prints no usage or hangs", (t) => {
  const f = fixture(t);
  executable(join(f.commands, "broken"), 'printf "SyntaxError: missing import\\n" >&2; exit 1');
  executable(join(f.commands, "silent"), "exit 0");
  executable(join(f.commands, "stuck"), "sleep 5");
  const result = f.run([], f.build, { KIT_HELP_TIMEOUT: "0.3" });
  failure(result, "help");
  assert.ok(result.stdout.includes("✗ help: broken (exit 1), silent (no usage), stuck (timed out); fix: run scripts/agents/kit <command> --help and repair it\n"), result.stdout);
});

test("doctor kills a help that ignores SIGTERM and names it as timed out", (t) => {
  const f = fixture(t);
  executable(join(f.commands, "deaf"), 'trap "" TERM; while :; do sleep 0.1; done');
  const start = performance.now();
  const result = f.run([], f.build, { KIT_HELP_TIMEOUT: "0.3" });
  const elapsed = performance.now() - start;
  failure(result, "help");
  const killed = loadLimit(6000);
  assert.ok(elapsed < killed.ms, `doctor took ${Math.round(elapsed)} ms; ${killed.note}`);
  assert.ok(result.stdout.includes("✗ help: deaf (timed out); fix:"), result.stdout);
});

test("doctor --quiet, the mode agent.sh gates on, still fails and names a broken --help", (t) => {
  const f = fixture(t);
  executable(join(f.commands, "broken"), 'printf "SyntaxError: missing import\\n" >&2; exit 1');
  const result = f.run(["--quiet"], f.build, { KIT_HELP_TIMEOUT: "0.3" });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.equal(result.stdout, "✗ help: broken (exit 1); fix: run scripts/agents/kit <command> --help and repair it\nRESULT: fail doctor 1 failed: help\n");
  assert.equal(result.stderr, "");
});

test("KIT_DOCTOR_SKIP=help turns a broken --help into a problem line and skips only that check", (t) => {
  const f = fixture(t);
  executable(join(f.commands, "broken"), 'printf "SyntaxError: missing import\\n" >&2; exit 1');
  const problem = "problem: help: broken (exit 1); fix: run scripts/agents/kit <command> --help and repair it\n";
  const quiet = f.run(["--quiet"], f.build, { KIT_HELP_TIMEOUT: "0.3", KIT_DOCTOR_SKIP: "help" });
  assert.equal(quiet.status, 0, quiet.stdout + quiet.stderr);
  assert.equal(quiet.stdout, `${problem}RESULT: ok doctor 10/10 checks passed; skipped help (KIT_DOCTOR_SKIP)\n`);
  assert.equal(quiet.stderr, "");
  // Without --quiet the problem line sits among the passing lines, in the help check's place.
  const loud = f.run([], f.build, { KIT_HELP_TIMEOUT: "0.3", KIT_DOCTOR_SKIP: "help" });
  assert.equal(loud.status, 0, loud.stdout + loud.stderr);
  const lines = loud.stdout.trimEnd().split("\n");
  const at = lines.indexOf(problem.trimEnd());
  assert.ok(at > 0 && lines[at - 1].startsWith("✓ commands: ") && lines[at + 1].startsWith("✓ kit home: "), loud.stdout);
  assert.ok(!lines.some(line => line.startsWith("✓ help") || line.startsWith("✗ help")), loud.stdout);
  assert.equal(lines.at(-1), "RESULT: ok doctor 10/10 checks passed; skipped help (KIT_DOCTOR_SKIP)");
  // Other checks still run and fail; no other name is honoured.
  rmSync(join(f.build, ".codex/hooks.json"));
  const other = f.run(["--quiet"], f.build, { KIT_HELP_TIMEOUT: "0.3", KIT_DOCTOR_SKIP: "hook config,help" });
  assert.equal(other.status, 1, other.stdout + other.stderr);
  assert.ok(other.stdout.includes(problem), other.stdout);
  assert.ok(other.stdout.endsWith("RESULT: fail doctor 1 failed: hook config\n"), other.stdout);
});

test("KIT_DOCTOR_SKIP=help keeps a working help check counted", (t) => {
  const f = fixture(t);
  const result = f.run(["--quiet"], f.build, { KIT_DOCTOR_SKIP: "help" });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(result.stdout, "RESULT: ok doctor 11/11 checks passed\n");
});

test("doctor shows the copy error on the kit home line and still fails in quiet mode", (t) => {
  const f = fixture(t);
  const bin = join(f.directory, "bin");
  mkdirSync(bin);
  executable(join(bin, "cp"), 'printf "cp: No space left on device\\ncp: more errors\\n" >&2; exit 1');
  const result = f.run(["--quiet"], f.build, { TMPDIR: f.directory, PATH: `${bin}:${process.env.PATH}` });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.equal(result.stdout, `✗ kit home: cannot copy ${realpathSync(repo)}: cp: No space left on device; fix: check that the kit folder is readable and ${realpathSync(f.directory)} has free space\n` +
    "RESULT: fail doctor 1 failed: kit home\n");
  assert.equal(result.stderr, "");
});

test("doctor fails when a copy of the kit named by KIT_HOME cannot run kit version", (t) => {
  const f = fixture(t);
  // A kit whose front door still needs something only the project has fails from its copy.
  const home = join(f.directory, "kit-home");
  mkdirSync(home);
  // The temporary project's front door is the copy's: it gets the copy as KIT_HOME and the project as KIT_ROOT.
  executable(join(home, "kit"), '[[ -f $KIT_HOME/kit && -f $KIT_ROOT/scripts/agents/kit.json && $KIT_ROOT != "$KIT_HOME" ]] || exit 3; printf "RESULT: fail helper missing\\n"; exit 1');
  // Run doctor directly: the front door would refuse this KIT_HOME itself.
  const result = f.run([], f.build, { KIT_HOME: home }, true);
  failure(result, "kit home");
  assert.ok(result.stdout.includes(`✗ kit home: a copy of ${home} fails kit version: RESULT: fail helper missing; fix: reach shared helpers through KIT_HOME, not scripts/agents/\n`), result.stdout);
});

test("the kit home check moves a commands folder inside the kit out of the copy and into the project", (t) => {
  const f = fixture(t);
  // The kit's own project: its scripts/agents is the kit, holding the project's commands folder as this editor's does.
  const home = join(f.build, "scripts/agents");
  mkdirSync(join(home, "kit.d"));
  mkdirSync(join(home, "project.d"));
  // The shell library asks kit-lib.mjs for the settings check.
  for (const name of ["kit-lib.sh", "kit-lib.mjs", "atomic-write.mjs", "review-findings.mjs"]) copyFileSync(join(repo, name), join(home, name));
  executable(join(home, "kit.d/doctor"), readFileSync(doctor, "utf8"));
  executable(join(home, "kit.d/version"), 'printf "Usage: kit version\\n"');
  writeFileSync(join(home, "project.d/marker"), "");
  writeFileSync(join(home, "kit.json"), JSON.stringify({ project: "native-site-editor", branches: { land: "dev" },
    devRoot: f.dev, sharedNodeModules: join(f.dev, "node_modules"), commands: "scripts/agents/project.d" }));
  // The copy's front door runs for the temporary project, not the build (which holds the same marker), and says where the commands folder went.
  executable(join(home, "kit"), '[[ ! $KIT_ROOT -ef $REAL_BUILD ]] || { printf "RESULT: fail real project\\n"; exit 1; }\n' +
    '[[ ! -e $KIT_HOME/project.d/marker ]] || { printf "RESULT: fail marker in the copy\\n"; exit 1; }\n' +
    '[[ -f $KIT_ROOT/scripts/agents/project.d/marker ]] || { printf "RESULT: fail no commands folder in the project\\n"; exit 1; }\n' +
    'printf "RESULT: ok version fake\\n"');
  const result = spawnSync("/bin/bash", [join(home, "kit.d/doctor")], {
    cwd: f.build, encoding: "utf8", timeout: 10_000,
    env: { ...kitEnv(), KIT_ROOT: f.build, KIT_MAIN_ROOT: f.main, KIT_LIB: undefined, KIT_COMMANDS_DIR: undefined, KIT_GROK: join(f.directory, "no-grok"),
      REAL_BUILD: f.build },
  });
  assert.ok(result.stdout.includes("✓ commands: 2 shared, 0 in scripts/agents/project.d\n"), result.stdout);
  assert.ok(result.stdout.includes(`✓ kit home: a copy of ${realpathSync(home)} runs kit version for a project with only its settings and front door\n`), result.stdout);
});

test("doctor fails the help check when the command folder has no commands", (t) => {
  const f = fixture(t);
  const empty = join(f.directory, "no-commands");
  mkdirSync(empty);
  writeFileSync(join(empty, "readme"), "not a command\n");
  // Run doctor directly: the kit front door reads the same empty folder.
  const result = f.run([], f.build, { KIT_COMMANDS_DIR: empty }, true);
  failure(result, "help");
  assert.ok(result.stdout.includes(`✗ help: no commands in ${empty}; fix: restore the kit's kit.d/ (kit update) or the "commands" folder\n`), result.stdout);
});

test("doctor passes the help check when every real shared command answers --help", (t) => {
  const f = fixture(t);
  const shared = readdirSync(join(repo, "kit.d")).filter(name => !/^[._]/.test(name) && statSync(join(repo, "kit.d", name)).mode & 0o111).length;
  // From this repository, the kit's own, through the front door; it has no project commands folder.
  // Under the fixture's 10 s spawn limit, a slow help is named rather than cut off.
  const result = f.run([], repo, { KIT_COMMANDS_DIR: undefined, KIT_HELP_TIMEOUT: "5" });
  assert.ok(result.stdout.includes(`✓ commands: ${shared} shared, no project folder (no "commands" in scripts/agents/kit.json)\n`), result.stdout);
  assert.ok(result.stdout.includes(`✓ help: ${shared} commands answer --help\n`), result.stdout);
});

test("doctor fails a project command that takes a shared name, naming both files", (t) => {
  const f = fixture(t);
  // Without KIT_COMMANDS_DIR the shared folder is the one doctor sits in, here the fixture's command folder.
  const own = join(f.build, "own");
  mkdirSync(own);
  executable(join(own, "ok.sh"), 'printf "Usage: kit ok (project)\\n"');
  executable(join(own, "mine"), 'printf "Usage: kit mine\\n"');
  writeFileSync(join(f.build, "scripts/agents/kit.json"), JSON.stringify({ project: "native-site-editor", branches: { land: "dev" },
    devRoot: f.dev, sharedNodeModules: join(f.dev, "node_modules"), commands: "own" }));
  const direct = (root = f.build) => spawnSync("/bin/bash", [join(f.commands, "doctor")], {
    cwd: root, encoding: "utf8", timeout: 10_000,
    env: { ...kitEnv(), KIT_ROOT: root, KIT_MAIN_ROOT: f.main, KIT_LIB: library, KIT_COMMANDS_DIR: undefined, KIT_GROK: join(f.directory, "no-grok") },
  });
  const clash = direct();
  failure(clash, "commands");
  assert.ok(clash.stdout.includes(`✗ commands: ok in both ${join(f.commands, "ok")} and ${join(own, "ok.sh")}; fix: rename the project command\n`), clash.stdout);
  rmSync(join(own, "ok.sh"));
  const clean = direct();
  assert.equal(clean.status, 0, clean.stdout + clean.stderr);
  assert.match(clean.stdout, /^✓ commands: 2 shared, 1 in own$/m);
  assert.match(clean.stdout, /^✓ help: 3 commands answer --help$/m);
  rmSync(own, { recursive: true });
  const missing = direct();
  failure(missing, "commands");
  assert.ok(missing.stdout.includes(`✗ commands: no folder ${own}; fix: create it or fix "commands" in scripts/agents/kit.json\n`), missing.stdout);
  // An old "commands" naming the shared folder is said plainly, not as a clash of every command with itself.
  writeFileSync(join(f.build, "scripts/agents/kit.json"), JSON.stringify({ project: "native-site-editor", branches: { land: "dev" },
    devRoot: f.dev, sharedNodeModules: join(f.dev, "node_modules"), commands: f.commands }));
  const shared = direct();
  failure(shared, "commands");
  assert.ok(shared.stdout.includes(`✗ commands: "commands" names the shared folder ${f.commands}; fix: point "commands" in scripts/agents/kit.json at the project's own folder\n`), shared.stdout);
  assert.match(shared.stdout, /^✓ help: 2 commands answer --help$/m);
});

test("doctor says it did not check the project folder when the settings file is unreadable", (t) => {
  const f = fixture(t);
  const settings = join(f.build, "scripts/agents/kit.json");
  const direct = (env: NodeJS.ProcessEnv = {}) => spawnSync("/bin/bash", [join(f.commands, "doctor")], {
    cwd: f.build, encoding: "utf8", timeout: 10_000,
    env: { ...kitEnv(), KIT_ROOT: f.build, KIT_MAIN_ROOT: f.main, KIT_LIB: library, KIT_COMMANDS_DIR: undefined, KIT_GROK: join(f.directory, "no-grok"), ...env },
  });
  // A readable file without "commands" keeps the plain pass line.
  const readable = direct();
  assert.match(readable.stdout, /^✓ commands: 2 shared, no project folder \(no "commands" in scripts\/agents\/kit\.json\)$/m);
  // A readable file that only lacks required keys fails the settings line but still has its project folder checked.
  const own = join(f.build, "own");
  mkdirSync(own);
  executable(join(own, "mine"), 'printf "Usage: kit mine\\n"');
  writeFileSync(settings, JSON.stringify({ commands: "own" }));
  const incomplete = direct();
  assert.match(incomplete.stdout, /^✗ settings: /m);
  assert.match(incomplete.stdout, /^✓ commands: 2 shared, 1 in own$/m);
  // A file that is not one JSON object is unreadable too.
  writeFileSync(settings, "[]");
  assert.ok(direct().stdout.includes("✗ commands: project folder not checked (scripts/agents/kit.json unreadable), 2 shared; fix: run kit doctor after fixing scripts/agents/kit.json\n"));
  writeFileSync(settings, '{ "commands": ');
  // KIT_COMMANDS_DIR never reads the settings file for "commands", broken or not.
  const override = direct({ KIT_COMMANDS_DIR: f.commands });
  assert.ok(override.stdout.includes(`✓ commands: 2 in ${f.commands} (KIT_COMMANDS_DIR)\n`), override.stdout);
  assert.doesNotMatch(override.stdout, /project folder not checked/);
  const broken = direct();
  assert.equal(broken.status, 1, broken.stdout + broken.stderr);
  assert.ok(broken.stdout.includes("✗ commands: project folder not checked (scripts/agents/kit.json unreadable), 2 shared; fix: run kit doctor after fixing scripts/agents/kit.json\n"), broken.stdout);
  assert.doesNotMatch(broken.stdout, /no "commands" in scripts\/agents\/kit\.json/);
  // The shared folder is still checked.
  assert.match(broken.stdout, /^✓ help: 2 commands answer --help$/m);
  rmSync(settings);
  assert.match(direct().stdout, /^✗ commands: project folder not checked \(scripts\/agents\/kit\.json missing\), 2 shared; /m);
});

test("doctor reports only the first three conflict locations", (t) => {
  const f = fixture(t);
  writeFileSync(join(f.build, "conflict.txt"), `${"<".repeat(7)} ours\n${">".repeat(7)} theirs\n`.repeat(2));
  commit(f.build, "conflict.txt");
  const result = f.run();
  failure(result, "conflicts");
  assert.match(result.stdout, /✗ conflicts: conflict.txt:1 conflict.txt:2 conflict.txt:3; fix:/);
  assert.doesNotMatch(result.stdout, /conflict.txt:4/);
});

test("doctor's live hook probe passes through the hook launcher when current names a machine copy", (t) => {
  const f = fixture(t);
  copyFileSync(join(repo, "launcher/hooks-run.sh"), join(f.build, "scripts/agents/hooks/run.sh"));
  const data = join(f.directory, "data"), sha = "0123456789abcdef0123456789abcdef01234567";
  cpSync(repo, join(data, "agent-kit", sha), { recursive: true, filter: kitFiles });
  symlinkSync(sha, join(data, "agent-kit/current"));
  // KIT_HOME names another kit: the probe drops it and the hook launcher finds current itself.
  const result = f.run([], f.build, { XDG_DATA_HOME: data, XDG_CACHE_HOME: join(f.directory, "cache"), KIT_HOME: repo });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.ok(result.stdout.includes("✓ hooks live: bash-guard rejects the probe (status 2)\n"), result.stdout);
});

test("doctor fails when the hooks cannot reach a kit: the hook launcher's warning, not silence", (t) => {
  const f = fixture(t);
  copyFileSync(join(repo, "launcher/hooks-run.sh"), join(f.build, "scripts/agents/hooks/run.sh"));
  // No machine copy and no cache clone; the KIT_HOME doctor itself runs on does not reach the probe.
  const result = f.run([], f.build, { XDG_DATA_HOME: join(f.directory, "data"), XDG_CACHE_HOME: join(f.directory, "cache"),
    KIT_HOME: repo });
  failure(result, "hooks live");
  assert.ok(result.stdout.includes("✗ hooks live: hooks cannot reach a kit (Agent Kit not found); fix: run scripts/agents/kit update to fill the machine copy\n"), result.stdout);
});

test("doctor warns, without failing, on a machine copy two days after its last kit update", (t) => {
  const f = fixture(t);
  const data = join(f.directory, "data"), sha = "0123456789abcdef0123456789abcdef01234567";
  const home = join(data, "agent-kit", sha);
  cpSync(repo, home, { recursive: true, filter: kitFiles });
  writeFileSync(join(data, "agent-kit/updated"), `${Math.floor(Date.now() / 1000) - 2 * 86400 - 60}\n`);
  symlinkSync(sha, join(data, "agent-kit/current"));
  // A machine copy is read-only; doctor's own copy of it must still clean up.
  spawnSync("chmod", ["-R", "a-w", home]);
  const env = { XDG_DATA_HOME: data, KIT_HOME: home };
  const result = f.run([], f.build, env);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const project = git(f.build, "rev-parse", "--short", "HEAD");
  assert.ok(result.stdout.includes(`✓ kit home: a copy of ${home} runs kit version`), result.stdout);
  assert.ok(result.stdout.includes(`✗ kit: commit 0123456 (machine copy, updated 2 days ago); project ${project}; ` +
    "kit not updated for 2 days; fix: run scripts/agents/kit update\n"), result.stdout);
  assert.ok(result.stdout.endsWith("RESULT: ok doctor 11/11 checks passed; warning: kit not updated for 2 days\n"), result.stdout);
  // Quiet still shows the warning; a fresh copy shows nothing extra.
  assert.equal(f.run(["--quiet"], f.build, env).stdout, `✗ kit: commit 0123456 (machine copy, updated 2 days ago); project ${project}; ` +
    "kit not updated for 2 days; fix: run scripts/agents/kit update\nRESULT: ok doctor 11/11 checks passed; warning: kit not updated for 2 days\n");
  spawnSync("chmod", ["u+w", join(data, "agent-kit")]);
  writeFileSync(join(data, "agent-kit/updated"), `${Math.floor(Date.now() / 1000) - 3 * 3600}\n`);
  const fresh = f.run([], f.build, env);
  assert.equal(fresh.status, 0, fresh.stdout + fresh.stderr);
  assert.ok(fresh.stdout.includes(`✓ kit: commit 0123456 (machine copy, updated 3 hours ago); project ${project}\n`), fresh.stdout);
  assert.equal(f.run(["--quiet"], f.build, env).stdout, "RESULT: ok doctor 11/11 checks passed\n");
  // A machine copy with no update time warns straight away.
  rmSync(join(data, "agent-kit/updated"));
  assert.equal(f.run(["--quiet"], f.build, env).stdout, `✗ kit: commit 0123456 (machine copy, update time unknown); project ${project}; ` +
    "kit update time unknown; fix: run scripts/agents/kit update\nRESULT: ok doctor 11/11 checks passed; warning: kit update time unknown\n");
});

test("doctor warns, with the same wording, on a launcher cache clone two days old", (t) => {
  const f = fixture(t);
  const home = join(f.directory, "cache", "agent-kit");
  cpSync(repo, home, { recursive: true, filter: kitFiles });
  git(f.directory, "init", "-q", home);
  git(home, "add", "-A");
  git(home, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "kit");
  writeFileSync(join(home, ".git/kit-cloned"), `${Math.floor(Date.now() / 1000) - 2 * 86400 - 60}\n`);
  const sha = git(home, "rev-parse", "--short", "HEAD"), project = git(f.build, "rev-parse", "--short", "HEAD");
  const env = { XDG_CACHE_HOME: join(f.directory, "cache"), KIT_HOME: home };
  const note = `✗ kit: commit ${sha} (cache clone ${home}, cloned 2 days ago); project ${project}; ` +
    "kit not updated for 2 days; fix: run scripts/agents/kit update\n";
  const result = f.run([], f.build, env);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.ok(result.stdout.includes(note), result.stdout);
  assert.ok(result.stdout.endsWith("RESULT: ok doctor 11/11 checks passed; warning: kit not updated for 2 days\n"), result.stdout);
  assert.equal(f.run(["--quiet"], f.build, env).stdout, `${note}RESULT: ok doctor 11/11 checks passed; warning: kit not updated for 2 days\n`);
});

test("doctor runs every check after failures and quiet prints only failures and RESULT", (t) => {
  const f = fixture(t);
  rmSync(join(f.build, ".claude/settings.json"));
  rmSync(join(f.build, ".codex/hooks.json"));
  rmSync(join(f.build, "node_modules"));
  const result = f.run(["--quiet"]);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /missing \.claude\/settings.json \.codex\/hooks.json/);
  assert.deepEqual(result.stdout.trimEnd().split("\n").map(line => line.split(":")[0]), [
    "✗ hook config", "✗ node_modules", "RESULT",
  ]);
  assert.ok(result.stdout.endsWith("RESULT: fail doctor 2 failed: hook config,node_modules\n"));
  assert.equal(result.stderr, "");
});

test("doctor provides help and rejects unknown arguments", (t) => {
  const f = fixture(t);
  for (const flag of ["--help", "-h"]) {
    const result = f.run([flag]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^Usage: kit doctor \[--quiet\]/);
    assert.doesNotMatch(result.stdout, /RESULT:/);
  }
  const result = f.run(["--unknown"]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /^Usage: kit doctor/);
  assert.equal(result.stdout, "RESULT: fail doctor unknown argument --unknown\n");
});

function gateFixture(t: { after: (fn: () => void) => void }) {
  const directory = temp(t);
  const bin = join(directory, "bin");
  const commands = join(directory, "commands");
  const capture = join(directory, "capture");
  mkdirSync(bin); mkdirSync(commands);
  for (const cli of ["codex", "claude"]) executable(join(bin, cli), "exit 9");
  executable(join(commands, "doctor"), 'printf "%s\\n%s\\n" "$PWD" "$KIT_ROOT" > "$DOCTOR_CAPTURE"\nprintf "✗ x\\nRESULT: fail doctor 1 failed: x\\n"\nexit 1');
  const brief = join(directory, "brief.md");
  writeFileSync(brief, "test brief\n");
  const run = (root: string, input = brief, env: NodeJS.ProcessEnv = {}) => spawnSync(
    "/bin/bash", [join(repo, "agent.sh"), "build", root, input, "--out", join(directory, "out")], {
      cwd: directory, encoding: "utf8", timeout: 10_000,
      env: { ...kitEnv(), PATH: `${bin}:${process.env.PATH}`, KIT_COMMANDS_DIR: commands,
        DOCTOR_CAPTURE: capture, ASE_SKIP_DOCTOR: "", ...env },
    },
  );
  return { directory, commands, capture, run };
}

test("agent.sh refuses this kit's worktree and forwards doctor diagnostics", (t) => {
  const f = gateFixture(t);
  // A nested directory still gates at the worktree toplevel.
  const result = f.run(join(repo, "scripts"));
  assert.equal(result.status, 3, result.stdout + result.stderr);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /✗ x\nRESULT: fail doctor 1 failed: x\nagent.sh: kit doctor failed in /);
  assert.match(result.stderr, /ASE_SKIP_DOCTOR=1 is for tests only/);
  assert.equal(readFileSync(f.capture, "utf8"), `${repo}\n${repo}\n`);
});

test("agent.sh test bypass reaches runner validation without a doctor failure", (t) => {
  const f = gateFixture(t);
  const result = f.run(repo, join(f.directory, "missing.md"), { ASE_SKIP_DOCTOR: "1" });
  assert.equal(result.status, 2, result.stdout + result.stderr);
  assert.doesNotMatch(result.stderr, /kit doctor/);
});

test("agent.sh silently consumes successful doctor output", (t) => {
  const f = gateFixture(t);
  executable(join(f.commands, "doctor"), 'printf "RESULT: ok doctor 7/7 checks passed\\n"');
  const result = f.run(repo, join(f.directory, "missing.md"));
  assert.equal(result.status, 2, result.stdout + result.stderr);
  assert.doesNotMatch(result.stdout + result.stderr, /RESULT:|kit doctor/);
});

test("agent.sh skips other repositories and invalid worktree paths", (t) => {
  const f = gateFixture(t);
  const other = join(f.directory, "other");
  mkdirSync(other);
  git(other, "init");
  for (const root of [other, join(f.directory, "missing"), f.directory]) {
    const result = f.run(root, join(f.directory, "missing.md"));
    assert.equal(result.status, 2, result.stdout + result.stderr);
    assert.doesNotMatch(result.stderr, /kit doctor/);
  }
});

test("agent.sh gates a separate checkout of the kit", (t) => {
  const f = gateFixture(t);
  const clone = join(f.directory, "clone");
  mkdirSync(join(clone, "scripts/agents"), { recursive: true });
  git(clone, "init");
  writeFileSync(join(clone, "scripts/agents/kit"), "#!/bin/bash\n");
  const result = f.run(clone, join(f.directory, "missing.md"));
  assert.equal(result.status, 3, result.stdout + result.stderr);
  assert.match(result.stderr, /agent.sh: kit doctor failed in /);
});

test("a broken --help stops agent.sh review and kit doctor but not agent.sh build, which names it", (t) => {
  const f = fixture(t);
  executable(join(f.commands, "broken"), 'printf "SyntaxError: missing import\\n" >&2; exit 1');
  // A front door marks the fixture worktree as a kit checkout, so agent.sh gates it.
  executable(join(f.build, "scripts/agents/kit"), "exit 0");
  const env = { ...kitEnv(), KIT_MAIN_ROOT: f.main, KIT_LIB: library, KIT_COMMANDS_DIR: f.commands,
    KIT_GROK: join(f.directory, "no-grok"), KIT_HELP_TIMEOUT: "0.3", ASE_SKIP_DOCTOR: "", KIT_DOCTOR_SKIP: "" };
  const agent = (...args: string[]) => spawnSync("/bin/bash", [join(repo, "agent.sh"), ...args], {
    cwd: f.directory, encoding: "utf8", timeout: 10_000, env,
  });
  const missing = join(f.directory, "missing.md");
  const problem = "problem: help: broken (exit 1); fix: run scripts/agents/kit <command> --help and repair it\n";
  const build = agent("build", f.build, missing, "--out", join(f.directory, "out-build"));
  // Past the gate the runner rejects the missing brief (exit 2).
  assert.equal(build.status, 2, build.stdout + build.stderr);
  assert.ok(build.stderr.startsWith(`${problem}agent.sh: building in ${f.build} despite the problem above; the builder should repair it\n`), build.stderr);
  assert.doesNotMatch(build.stderr, /kit doctor failed/);
  const review = agent("review", f.build, missing, "--out", join(f.directory, "out-review"));
  assert.equal(review.status, 3, review.stdout + review.stderr);
  assert.match(review.stderr, /^✗ help: broken \(exit 1\); fix: .*\nRESULT: fail doctor 1 failed: help\nagent.sh: kit doctor failed in /);
  // A KIT_DOCTOR_SKIP from the caller does not reach a review's gate.
  const forced = spawnSync("/bin/bash", [join(repo, "agent.sh"), "review", f.build, missing], {
    cwd: f.directory, encoding: "utf8", timeout: 10_000, env: { ...env, KIT_DOCTOR_SKIP: "help" },
  });
  assert.equal(forced.status, 3, forced.stdout + forced.stderr);
  // A resumed run gates as the kind it recorded; a status.json without a kind (an older runner) gets the full gate.
  for (const kind of ["build", "review", undefined]) {
    const out = join(f.directory, `resume-${kind ?? "no-kind"}`);
    mkdirSync(out);
    writeFileSync(join(out, "status.json"), JSON.stringify({ worktree: f.build, kind }));
    const resumed = agent("--resume", out);
    if (kind === "build") {
      // Past the gate the runner refuses a status.json with no session (exit 1).
      assert.equal(resumed.status, 1, resumed.stderr);
      assert.ok(resumed.stderr.startsWith(`${problem}agent.sh: building in ${f.build} despite the problem above; the builder should repair it\n`), resumed.stderr);
      assert.match(resumed.stderr, /no session id recorded/);
    } else {
      assert.equal(resumed.status, 3, resumed.stderr);
      assert.match(resumed.stderr, /^✗ help: broken/);
    }
  }
  // An unreadable status.json stops the resume before any gate.
  const broken = join(f.directory, "resume-broken");
  mkdirSync(broken);
  writeFileSync(join(broken, "status.json"), "{");
  const unreadable = agent("--resume", broken);
  assert.equal(unreadable.status, 1, unreadable.stderr);
  assert.match(unreadable.stderr, /SyntaxError/);
  assert.doesNotMatch(unreadable.stderr, /building in/);
  // A status.json without a worktree gates nothing and the runner refuses it.
  writeFileSync(join(broken, "status.json"), JSON.stringify({ kind: "build" }));
  const nowhere = agent("--resume", broken);
  assert.notEqual(nowhere.status, 0, nowhere.stderr);
  assert.doesNotMatch(nowhere.stderr, /building in|kit doctor/);
  const doctor = f.run(["--quiet"], f.build, { KIT_HELP_TIMEOUT: "0.3" });
  assert.equal(doctor.status, 1, doctor.stdout + doctor.stderr);
  assert.ok(doctor.stdout.endsWith("RESULT: fail doctor 1 failed: help\n"), doctor.stdout);
  // The skip covers only the help: a build with another failing check is still refused.
  rmSync(join(f.build, ".codex/hooks.json"));
  const refused = agent("build", f.build, missing, "--out", join(f.directory, "out-refused"));
  assert.equal(refused.status, 3, refused.stdout + refused.stderr);
  assert.match(refused.stderr, /RESULT: fail doctor 1 failed: hook config\n/);
  assert.doesNotMatch(refused.stderr, /building in/);
});

test("agent.sh hands the builder no KIT_DOCTOR_SKIP, so its own kit doctor sees a broken help", (t) => {
  const f = fixture(t);
  executable(join(f.commands, "broken"), "exit 1");
  executable(join(f.build, "scripts/agents/kit"), "exit 0");
  const bin = join(f.directory, "bin");
  const seen = join(f.build, ".scratch/seen");
  mkdirSync(join(f.build, ".scratch"), { recursive: true });
  mkdirSync(bin);
  executable(join(bin, "claude"), `printf '%s\\n' "\${KIT_DOCTOR_SKIP-unset}" > ${JSON.stringify(seen)}; exit 1`);
  const brief = join(f.directory, "brief.md");
  writeFileSync(brief, "test brief\n");
  const result = spawnSync("/bin/bash", [join(repo, "agent.sh"), "build", f.build, brief, "--cli", "claude", "--out", join(f.directory, "out")], {
    cwd: f.directory, encoding: "utf8", timeout: 10_000,
    env: { ...kitEnv(), PATH: `${bin}:${process.env.PATH}`, KIT_MAIN_ROOT: f.main, KIT_LIB: library, KIT_COMMANDS_DIR: f.commands,
      KIT_GROK: join(f.directory, "no-grok"), KIT_HELP_TIMEOUT: "0.3", ASE_SKIP_DOCTOR: "", KIT_DOCTOR_SKIP: "help" },
  });
  assert.match(result.stderr, /agent.sh: building in /);
  assert.equal(readFileSync(seen, "utf8"), "unset\n", result.stdout + result.stderr);
});

test("a broken version command, which the kit home check runs, does not stop agent.sh build either", (t) => {
  const f = fixture(t);
  executable(join(f.commands, "version"), 'printf "SyntaxError: missing import\\n" >&2; exit 1');
  executable(join(f.build, "scripts/agents/kit"), "exit 0");
  // The kit home check copies KIT_HOME and runs its version; this home's version fails as the broken one does.
  const home = join(f.directory, "kit-home");
  mkdirSync(home);
  for (const name of ["kit-lib.sh", "kit-lib.mjs", "atomic-write.mjs", "review-findings.mjs"]) copyFileSync(join(repo, name), join(home, name));
  executable(join(home, "kit"), 'printf "SyntaxError: missing import\\n" >&2; exit 1');
  const env = { ...kitEnv(), KIT_MAIN_ROOT: f.main, KIT_LIB: library, KIT_COMMANDS_DIR: f.commands, KIT_HOME: home,
    KIT_GROK: join(f.directory, "no-grok"), KIT_HELP_TIMEOUT: "0.3", ASE_SKIP_DOCTOR: "", KIT_DOCTOR_SKIP: "" };
  const agent = (kind: string) => spawnSync("/bin/bash", [join(repo, "agent.sh"), kind, f.build, join(f.directory, "missing.md")], {
    cwd: f.directory, encoding: "utf8", timeout: 10_000, env,
  });
  const build = agent("build");
  assert.equal(build.status, 2, build.stdout + build.stderr);
  assert.ok(build.stderr.startsWith("problem: help: version (exit 1); fix: run scripts/agents/kit <command> --help and repair it\n" +
    `problem: kit home: a copy of ${home} fails kit version: SyntaxError: missing import; fix: repair kit version (its --help is broken too)\n` +
    `agent.sh: building in ${f.build} despite the problem above; the builder should repair it\n`), build.stderr);
  const review = agent("review");
  assert.equal(review.status, 3, review.stdout + review.stderr);
  assert.match(review.stderr, /RESULT: fail doctor 2 failed: help,kit home\n/);
  const skipped = f.run(["--quiet"], f.build, { KIT_HOME: home, KIT_HELP_TIMEOUT: "0.3", KIT_DOCTOR_SKIP: "help" });
  assert.equal(skipped.status, 0, skipped.stdout + skipped.stderr);
  assert.ok(skipped.stdout.endsWith("RESULT: ok doctor 9/9 checks passed; skipped help, kit home (KIT_DOCTOR_SKIP)\n"), skipped.stdout);
  // A copy that fails some other way keeps the gate: a missing helper, or the same words with another exit.
  for (const body of ['printf "kit-lib.sh: No such file or directory\\n" >&2; exit 1', 'printf "SyntaxError: missing import\\n" >&2; exit 2']) {
    executable(join(home, "kit"), body);
    const refused = agent("build");
    assert.equal(refused.status, 3, refused.stdout + refused.stderr);
    assert.match(refused.stderr, /^problem: help: version \(exit 1\); fix: .*\n✗ kit home: a copy of .* fails kit version: .*; fix: reach shared helpers through KIT_HOME, not scripts\/agents\/\nRESULT: fail doctor 1 failed: kit home\nagent.sh: kit doctor failed in /, refused.stderr);
  }
  executable(join(home, "kit"), 'printf "SyntaxError: missing import\\n" >&2; exit 1');
  // Another command's broken help leaves a failing kit home check failing.
  rmSync(join(f.commands, "version"));
  executable(join(f.commands, "other"), "exit 1");
  const other = agent("build");
  assert.equal(other.status, 3, other.stdout + other.stderr);
  assert.match(other.stderr, /RESULT: fail doctor 1 failed: kit home\n/);
});

test("the kit home check follows the help skip only for a version that fails, not one without usage or a home that cannot be copied", (t) => {
  const f = fixture(t);
  const missingHome = join(f.directory, "no-kit-home");
  // Run doctor directly: the front door refuses a missing KIT_HOME itself.
  const run = () => f.run(["--quiet"], f.build, { KIT_HOME: missingHome, KIT_HELP_TIMEOUT: "0.3", KIT_DOCTOR_SKIP: "help" }, true);
  executable(join(f.commands, "version"), 'printf "version help\\n"');
  const unused = run();
  assert.equal(unused.status, 1, unused.stdout + unused.stderr);
  assert.ok(unused.stdout.startsWith("problem: help: version (no usage); fix:"), unused.stdout);
  assert.ok(unused.stdout.includes(`✗ kit home: cannot copy ${missingHome}: kit folder is missing or is not a directory; fix:`), unused.stdout);
  assert.ok(unused.stdout.endsWith("RESULT: fail doctor 1 failed: kit home\n"), unused.stdout);
  // A copyable home whose version fails is no different: a help that only lacks Usage: still exits 0.
  const home = join(f.directory, "kit-home");
  mkdirSync(home);
  executable(join(home, "kit"), 'printf "version help\\n"; exit 1');
  const copied = f.run(["--quiet"], f.build, { KIT_HOME: home, KIT_HELP_TIMEOUT: "0.3", KIT_DOCTOR_SKIP: "help" }, true);
  assert.equal(copied.status, 1, copied.stdout + copied.stderr);
  assert.ok(copied.stdout.startsWith("problem: help: version (no usage); fix:"), copied.stdout);
  assert.ok(copied.stdout.includes(`✗ kit home: a copy of ${home} fails kit version: version help; fix:`), copied.stdout);
  assert.ok(copied.stdout.endsWith("RESULT: fail doctor 1 failed: kit home\n"), copied.stdout);
  executable(join(f.commands, "version"), "exit 1");
  const uncopied = run();
  assert.equal(uncopied.status, 1, uncopied.stdout + uncopied.stderr);
  assert.ok(uncopied.stdout.startsWith("problem: help: version (exit 1); fix:"), uncopied.stdout);
  assert.ok(uncopied.stdout.endsWith("RESULT: fail doctor 1 failed: kit home\n"), uncopied.stdout);
});

test("a version whose help and copy both hang skips the kit home check; a copy that fails fast does not", (t) => {
  const f = fixture(t);
  executable(join(f.commands, "version"), "sleep 5");
  const home = join(f.directory, "kit-home");
  mkdirSync(home);
  executable(join(home, "kit"), "sleep 5");
  // Run doctor directly: the front door refuses a KIT_HOME without kit-lib.sh itself.
  // Each limit is its own: the help's and the copy's both run out.
  const run = () => f.run(["--quiet"], f.build, { KIT_HOME: home, KIT_HELP_TIMEOUT: "0.3", KIT_HOME_TIMEOUT: "0.5", KIT_DOCTOR_SKIP: "help" }, true);
  const hung = run();
  assert.equal(hung.status, 0, hung.stdout + hung.stderr);
  assert.ok(hung.stdout.startsWith("problem: help: version (timed out); fix:"), hung.stdout);
  // The copy printed nothing before it was stopped, so the line says it timed out.
  assert.ok(hung.stdout.includes(`problem: kit home: a copy of ${home} fails kit version: (timed out); fix:`), hung.stdout);
  assert.ok(hung.stdout.endsWith("RESULT: ok doctor 9/9 checks passed; skipped help, kit home (KIT_DOCTOR_SKIP)\n"), hung.stdout);
  // A help that ignores SIGTERM is killed (137) while the copy stops at SIGTERM (124): still both timed out.
  executable(join(f.commands, "version"), "trap '' TERM; sleep 5");
  const killed = run();
  assert.equal(killed.status, 0, killed.stdout + killed.stderr);
  assert.ok(killed.stdout.startsWith("problem: help: version (timed out); fix:"), killed.stdout);
  assert.ok(killed.stdout.endsWith("RESULT: ok doctor 9/9 checks passed; skipped help, kit home (KIT_DOCTOR_SKIP)\n"), killed.stdout);
  executable(join(f.commands, "version"), "sleep 5");
  executable(join(home, "kit"), 'printf "RESULT: fail helper missing\\n"; exit 1');
  const fast = run();
  assert.equal(fast.status, 1, fast.stdout + fast.stderr);
  assert.ok(fast.stdout.includes(`✗ kit home: a copy of ${home} fails kit version: RESULT: fail helper missing; fix:`), fast.stdout);
  assert.ok(fast.stdout.endsWith("RESULT: fail doctor 1 failed: kit home\n"), fast.stdout);
  // A help that fails fast while the copy hangs is not the same failure either.
  executable(join(f.commands, "version"), "exit 1");
  executable(join(home, "kit"), "sleep 5");
  const crossed = run();
  assert.equal(crossed.status, 1, crossed.stdout + crossed.stderr);
  assert.ok(crossed.stdout.startsWith("problem: help: version (exit 1); fix:"), crossed.stdout);
  assert.ok(crossed.stdout.includes(`✗ kit home: a copy of ${home} fails kit version: (timed out); fix:`), crossed.stdout);
  assert.ok(crossed.stdout.endsWith("RESULT: fail doctor 1 failed: kit home\n"), crossed.stdout);
});

test("through the real front door, a copy's version failing as its help did is skipped, reading the copy's path as the kit's", (t) => {
  const f = fixture(t);
  // A kit home with the real front door, its library and a version that fails naming its own path.
  const home = join(f.directory, "kit-home");
  mkdirSync(join(home, "kit.d"), { recursive: true });
  for (const name of ["kit", "kit-lib.sh", "kit-lib.mjs", "atomic-write.mjs", "review-findings.mjs"]) copyFileSync(join(repo, name), join(home, name));
  chmodSync(join(home, "kit"), 0o755);
  symlinkSync(doctor, join(home, "kit.d/doctor"));
  executable(join(home, "kit.d/version"), 'printf "%s: Cannot find module kit-lib.mjs\\n" "$0" >&2; exit 1');
  const run = (env: NodeJS.ProcessEnv = {}, args = ["--quiet"]) => spawnSync("/bin/bash", [join(home, "kit"), "doctor", ...args], {
    cwd: f.build, encoding: "utf8", timeout: 10_000,
    env: { ...kitEnv(), KIT_ROOT: f.build, KIT_MAIN_ROOT: f.main, KIT_GROK: join(f.directory, "no-grok"),
      KIT_HOME: "", KIT_HOME_DEFAULT: "", KIT_LIB: "", KIT_COMMANDS_DIR: "", KIT_HELP_TIMEOUT: "2", ...env },
  });
  const skipped = run({ KIT_DOCTOR_SKIP: "help" });
  assert.equal(skipped.status, 0, skipped.stdout + skipped.stderr);
  assert.equal(skipped.stdout, `problem: help: version (exit 1); fix: run scripts/agents/kit <command> --help and repair it\n` +
    `problem: kit home: a copy of ${home} fails kit version: RESULT: fail version exited 1 without a RESULT line; fix: repair kit version (its --help is broken too)\n` +
    "RESULT: ok doctor 9/9 checks passed; skipped help, kit home (KIT_DOCTOR_SKIP)\n");
  const plain = run();
  assert.equal(plain.status, 1, plain.stdout + plain.stderr);
  assert.ok(plain.stdout.endsWith("RESULT: fail doctor 2 failed: help,kit home\n"), plain.stdout);
  // A version that prints nothing leaves only the front door's line, which is left out of the match.
  executable(join(home, "kit.d/version"), "exit 1");
  const silent = run({ KIT_DOCTOR_SKIP: "help" });
  assert.equal(silent.status, 0, silent.stdout + silent.stderr);
  assert.ok(silent.stdout.includes(`problem: kit home: a copy of ${home} fails kit version: RESULT: fail version exited 1 without a RESULT line; fix:`), silent.stdout);
  assert.ok(silent.stdout.endsWith("RESULT: ok doctor 9/9 checks passed; skipped help, kit home (KIT_DOCTOR_SKIP)\n"), silent.stdout);
  // A version with its own RESULT line gets none from the front door, so the whole output matches; one stream
  // keeps the order (the front door relays stdout only).
  executable(join(home, "kit.d/version"), 'printf "%s: broken\\n" "$0"; printf "RESULT: fail version broken\\n"; exit 1');
  const own = run({ KIT_DOCTOR_SKIP: "help" });
  assert.equal(own.status, 0, own.stdout + own.stderr);
  assert.ok(own.stdout.includes(`problem: kit home: a copy of ${home} fails kit version: RESULT: fail version broken; fix:`), own.stdout);
  assert.ok(own.stdout.endsWith("RESULT: ok doctor 9/9 checks passed; skipped help, kit home (KIT_DOCTOR_SKIP)\n"), own.stdout);
  // A last line without a newline: the front door ends it before its own RESULT line, which is left out.
  executable(join(home, "kit.d/version"), 'printf "partial"; exit 1');
  const partial = run({ KIT_DOCTOR_SKIP: "help" });
  assert.equal(partial.status, 0, partial.stdout + partial.stderr);
  assert.ok(partial.stdout.includes(`problem: kit home: a copy of ${home} fails kit version: RESULT: fail version exited 1 without a RESULT line; fix:`), partial.stdout);
  assert.ok(partial.stdout.endsWith("RESULT: ok doctor 9/9 checks passed; skipped help, kit home (KIT_DOCTOR_SKIP)\n"), partial.stdout);
  // Trailing blank lines, dropped from the help's output, are dropped from the copy's too.
  executable(join(home, "kit.d/version"), 'printf "%s: broken\\n\\n\\n" "$0" >&2; exit 1');
  const blank = run({ KIT_DOCTOR_SKIP: "help" });
  assert.equal(blank.status, 0, blank.stdout + blank.stderr);
  assert.ok(blank.stdout.endsWith("RESULT: ok doctor 9/9 checks passed; skipped help, kit home (KIT_DOCTOR_SKIP)\n"), blank.stdout);
  // A version that hangs: timeout stops the copy's front door, which says so, and the status still reads as timed out.
  // Longer than the old fixed limit's margin, so a run that waits it out shows in the time.
  executable(join(home, "kit.d/version"), "sleep 8");
  const hangs = { KIT_HELP_TIMEOUT: "0.3", KIT_HOME_TIMEOUT: "0.5" };
  const hung = run({ ...hangs, KIT_DOCTOR_SKIP: "help" });
  assert.equal(hung.status, 0, hung.stdout + hung.stderr);
  assert.ok(hung.stdout.includes(`problem: kit home: a copy of ${home} fails kit version: RESULT: fail version interrupted (timed out); fix:`), hung.stdout);
  assert.ok(hung.stdout.endsWith("RESULT: ok doctor 9/9 checks passed; skipped help, kit home (KIT_DOCTOR_SKIP)\n"), hung.stdout);
  const unskipped = run(hangs);
  assert.equal(unskipped.status, 1, unskipped.stdout + unskipped.stderr);
  assert.ok(unskipped.stdout.endsWith("RESULT: fail doctor 2 failed: help,kit home\n"), unskipped.stdout);
  // The kit note's own version run stops at KIT_HOME_TIMEOUT too, and leaves the note out.
  const start = performance.now();
  const loud = run({ KIT_HELP_TIMEOUT: "0.3", KIT_HOME_TIMEOUT: "0.3", KIT_DOCTOR_SKIP: "help" }, []);
  const elapsed = performance.now() - start;
  assert.equal(loud.status, 0, loud.stdout + loud.stderr);
  assert.ok(!loud.stdout.split("\n").some(line => line.startsWith("✓ kit: ")), loud.stdout);
  assert.ok(elapsed < 5000, `doctor took ${elapsed}ms`);
  // An extra line, in a copy only (the copy's project has a front door, the worktree none), is not the same failure.
  executable(join(home, "kit.d/version"), "printf 'a\\n' >&2; [[ ! -f scripts/agents/kit ]] || printf 'b\\n' >&2; exit 1");
  const extra = run({ KIT_DOCTOR_SKIP: "help" });
  assert.equal(extra.status, 1, extra.stdout + extra.stderr);
  assert.ok(extra.stdout.startsWith("problem: help: version (exit 1); fix:"), extra.stdout);
  assert.ok(extra.stdout.includes(`✗ kit home: a copy of ${home} fails kit version: RESULT: fail version exited 1 without a RESULT line; fix:`), extra.stdout);
  assert.ok(extra.stdout.endsWith("RESULT: fail doctor 1 failed: kit home\n"), extra.stdout);
  // Output naming the copy's project rather than its kit is not read back, so the check refuses when unsure.
  executable(join(home, "kit.d/version"), 'printf "%s: broken\\n" "$KIT_ROOT" >&2; exit 1');
  const elsewhere = run({ KIT_DOCTOR_SKIP: "help" });
  assert.equal(elsewhere.status, 1, elsewhere.stdout + elsewhere.stderr);
  assert.ok(elsewhere.stdout.includes(`✗ kit home: a copy of ${home} fails kit version: RESULT: fail version exited 1 without a RESULT line; fix:`), elsewhere.stdout);
  assert.ok(elsewhere.stdout.endsWith("RESULT: fail doctor 1 failed: kit home\n"), elsewhere.stdout);
});

test("a resumed build with a full status.json passes the build gate and really starts its builder, without KIT_DOCTOR_SKIP", (t) => {
  const f = fixture(t);
  executable(join(f.commands, "broken"), "exit 1");
  executable(join(f.build, "scripts/agents/kit"), "exit 0");
  const bin = join(f.directory, "bin");
  const seen = join(f.build, ".scratch/seen");
  mkdirSync(join(f.build, ".scratch"), { recursive: true });
  mkdirSync(bin);
  executable(join(bin, "claude"), `printf '%s\\n' "\${KIT_DOCTOR_SKIP-unset}" "$*" > ${JSON.stringify(seen)}; exit 1`);
  const brief = join(f.directory, "brief.md");
  writeFileSync(brief, "test brief\n");
  const out = join(f.directory, "out");
  mkdirSync(out);
  writeFileSync(join(out, "status.json"), JSON.stringify({ pid: 2_147_483_647, pgid: null, kind: "build", model: "claude-opus-5-5",
    cli: "claude", effort: null, worktree: f.build, brief, out, started: "2026-10-01T00:00:00.000Z", updated: "2026-10-01T00:00:00.000Z",
    state: "interrupted", exitCode: 129, session: "resume-session-1", resumes: 0 }));
  const result = spawnSync("/bin/bash", [join(repo, "agent.sh"), "--resume", out], {
    cwd: f.directory, encoding: "utf8", timeout: 10_000,
    env: { ...kitEnv(), PATH: `${bin}:${process.env.PATH}`, KIT_MAIN_ROOT: f.main, KIT_LIB: library, KIT_COMMANDS_DIR: f.commands,
      KIT_GROK: join(f.directory, "no-grok"), KIT_HELP_TIMEOUT: "0.3", ASE_SKIP_DOCTOR: "", KIT_DOCTOR_SKIP: "help" },
  });
  assert.ok(result.stderr.startsWith("problem: help: broken (exit 1); fix: run scripts/agents/kit <command> --help and repair it\n" +
    `agent.sh: building in ${f.build} despite the problem above; the builder should repair it\n`), result.stderr);
  const [skip, args] = readFileSync(seen, "utf8").split("\n");
  assert.equal(skip, "unset", result.stdout + result.stderr);
  assert.match(args, /--resume resume-session-1/);
  assert.equal(JSON.parse(readFileSync(join(out, "status.json"), "utf8")).resumes, 1);
});

test("doctor warns once per piece kit init would add today, also when quiet, never failing; init.skip keeps a piece quiet", (t) => {
  const f = fixture(t);
  // A project set up by kit init before two pieces came in: a stand-in hook launcher in place of the old guard files.
  const agents = join(f.build, "scripts/agents");
  rmSync(join(agents, "hooks/bash-guard.sh"));
  executable(join(agents, "hooks/run.sh"), "cat > /dev/null; exit 2");
  copyFileSync(join(repo, "launcher/kit"), join(agents, "kit"));
  for (const path of [".claude/settings.json", ".codex/hooks.json"]) copyFileSync(join(repo, path), join(f.build, path));
  writeFileSync(join(f.build, "AGENTS.md"), "# Agents\n\nKitchen rulebook: `scripts/agents/kit rulebook`.\n");
  const sha = git(repo, "rev-parse", "--short", "HEAD");
  const fix = 'fix: run scripts/agents/kit init (or name it in "init.skip" in scripts/agents/kit.json to keep it out)';
  const warnings = [`✗ setup: missing since kit ${sha}: AGENTS.md kit --help (the line naming scripts/agents/kit --help); ${fix}`,
    `✗ setup: missing since kit ${sha}: AGENTS.md section "Review loop" (the line naming section "Review loop"); ${fix}`,
    `✗ setup: missing since kit ${sha}: AGENTS.md Messages to Lex (the Messages to Lex section); ${fix}`,
    `✗ setup: missing since kit ${sha}: CLAUDE.md (the one-line file that loads AGENTS.md); ${fix}`,
    `✗ setup: missing since kit ${sha}: .gitattributes (the line "* text=auto eol=lf"); ${fix}`];
  const passed = "RESULT: ok doctor 11/11 checks passed";
  const run = f.run();
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.deepEqual(run.stdout.split("\n").filter(line => line.startsWith("✗ setup: ")), warnings);
  assert.equal(run.stdout.trimEnd().split("\n").at(-1), `${passed}; warning: 5 setup pieces missing (run scripts/agents/kit init)`);
  const quiet = f.run(["--quiet"]);
  assert.equal(quiet.stdout, `${warnings.join("\n")}\n${passed}; warning: 5 setup pieces missing (run scripts/agents/kit init)\n`);
  // With the pieces added the warnings go.
  writeFileSync(join(f.build, ".gitattributes"), "* text=auto eol=lf\n");
  writeFileSync(join(f.build, "CLAUDE.md"), "@AGENTS.md\n");
  writeFileSync(join(f.build, "AGENTS.md"), "# Agents\n\nKitchen rulebook: `scripts/agents/kit rulebook`.\nCommands: `scripts/agents/kit --help`.\nReview loop: `scripts/agents/kit rulebook`, section \"Review loop\" (3 fix rounds, 5 only for risk; stop when only nits are left; one reviewer; a findings ledger in the PR).\n\n## Messages to Lex\n- Question first.\n");
  assert.equal(f.run(["--quiet"]).stdout, `${passed}\n`);
  // A Messages to Lex section older than the rulebook's is a warning too, and goes once it is brought up to date.
  const lines = "# Agents\n\nKitchen rulebook: `scripts/agents/kit rulebook`.\nCommands: `scripts/agents/kit --help`.\nReview loop: `scripts/agents/kit rulebook`, section \"Review loop\" (3 fix rounds, 5 only for risk; stop when only nits are left; one reviewer; a findings ledger in the PR).\n";
  writeFileSync(join(f.build, "AGENTS.md"), `${lines}\n## Messages to Lex\n<!-- messages-to-lex:start v0 -->\n- Old.\n<!-- messages-to-lex:end -->\n`);
  const stale = f.run(["--quiet"]);
  assert.equal(stale.stdout, `✗ setup: outdated since kit ${sha}: AGENTS.md Messages to Lex (older than the rulebook's); fix: run scripts/agents/kit init (or name it in "init.skip" in scripts/agents/kit.json to keep this copy as it is)\n${passed}; warning: 1 setup piece out of date (run scripts/agents/kit init)\n`);
  // Missing and out of date together: one summary line counts both.
  writeFileSync(join(f.build, "AGENTS.md"), `# Agents\n\nKitchen rulebook: \`scripts/agents/kit rulebook\`.\n\n## Messages to Lex\n<!-- messages-to-lex:start v0 -->\n- Old.\n<!-- messages-to-lex:end -->\n`);
  const both = f.run(["--quiet"]);
  assert.match(both.stdout, /warning: 2 setup pieces missing, 1 setup piece out of date \(run scripts\/agents\/kit init\)\n$/);
  rmSync(join(f.build, ".gitattributes"));
  writeFileSync(join(f.build, "AGENTS.md"), "# Agents\n");
  const settings = join(agents, "kit.json"), kept = JSON.parse(readFileSync(settings, "utf8"));
  writeFileSync(settings, JSON.stringify({ ...kept, init: { skip: [".gitattributes", "AGENTS.md"] } }));
  assert.equal(f.run(["--quiet"]).stdout, `${passed}\n`);
  // A list it cannot read is a warning too, never a failure.
  writeFileSync(settings, JSON.stringify({ ...kept, init: { skip: ".gitattributes" } }));
  const unread = f.run(["--quiet"]);
  assert.equal(unread.status, 0, unread.stdout + unread.stderr);
  assert.equal(unread.stdout, '✗ setup: not checked ("init.skip" in scripts/agents/kit.json must be a list of piece names; fix it first); ' +
    `fix: run scripts/agents/kit init --check to see why\n${passed}; warning: setup not checked (run scripts/agents/kit init --check)\n`);
});

test("doctor notes a machine without flock, which kit pr needs to keep browser runs one at a time, without failing", (t) => {
  const f = fixture(t);
  const result = f.run([], f.build, { KIT_FLOCK: join(f.directory, "no-flock") });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.ok(result.stdout.includes("✗ flock: not installed, so kit pr cannot keep browser runs one at a time; fix: install util-linux (flock)\n"), result.stdout);
  assert.match(result.stdout, /RESULT: ok doctor 11\/11 checks passed\n$/);
  assert.equal(f.run([], f.build).stdout.includes("flock"), false);
  // Windows has no flock to install, so there it is no fault.
  const windows = f.run([], f.build, { KIT_FLOCK: join(f.directory, "no-flock"), KIT_BG_PLATFORM: "win32" }).stdout;
  assert.match(windows, /^✓ flock: not on Windows; run one browser check at a time there$/m);
});

// TOOLS-579: on Windows Node refuses import("D:/..."), so doctor hands it file URLs. A folder name only a file URL can
// carry (# starts a fragment in a bare path) shows the same fault here.
test("doctor loads the kit's modules as file URLs", (t) => {
  const f = fixture(t);
  const library = join(f.directory, "kit#copy");
  mkdirSync(library);
  for (const name of readdirSync(".").filter(name => name.endsWith(".mjs"))) copyFileSync(name, join(library, name));
  git(f.build, "remote", "set-url", "origin", "git@github.com:acme/site.git");
  const result = f.run([], f.build, { KIT_LIB_MJS: join(library, "kit-lib.mjs") }, true);
  assert.match(result.stdout, /^✓ PR target: acme\/site /m);
});

test("doctor notes the skills the skills map names that are missing, counting the project's own additions", (t) => {
  const f = fixture(t);
  const home = join(f.directory, "skills-home");
  for (const name of ["good-css", "caveman"]) {
    mkdirSync(join(home, name === "caveman" ? ".codex/skills" : ".claude/skills", name), { recursive: true });
    writeFileSync(join(home, name === "caveman" ? ".codex/skills" : ".claude/skills", name, "SKILL.md"), "made-up test skill\n");
  }
  mkdirSync(join(home, ".claude/plugins/cache/vendor/plugin/skills/break-ui"), { recursive: true });
  writeFileSync(join(home, ".claude/plugins/cache/vendor/plugin/skills/break-ui/SKILL.md"), "made-up test skill\n");
  const settings = join(f.build, "scripts/agents/kit.json");
  writeFileSync(settings, JSON.stringify({ ...JSON.parse(readFileSync(settings, "utf8")), skills: { add: ["own-skill"] } }));
  const result = f.run([], f.build, { KIT_SKILL_HOME: home });
  assert.equal(result.status, 0, result.stdout);
  const line = result.stdout.split("\n").find(entry => entry.startsWith("✗ skills map: "))!;
  assert.match(line, /^✗ skills map: 18 of 21 /);
  for (const present of ["good-css", "caveman", "break-ui"]) assert.doesNotMatch(line, new RegExp(`[:,] ${present}[,( ]`));
  assert.match(line, /own-skill/);
  // A skill the project removes is no longer counted or named.
  writeFileSync(settings, JSON.stringify({ ...JSON.parse(readFileSync(settings, "utf8")), skills: { add: ["own-skill"], remove: ["emil-color"] } }));
  const removed = f.run([], f.build, { KIT_SKILL_HOME: home }).stdout.split("\n").find(entry => entry.startsWith("✗ skills map: "))!;
  assert.match(removed, /^✗ skills map: 17 of 20 /);
  assert.doesNotMatch(removed, /emil-color/);
});

test("doctor never asks GitHub whether the repo is private (its setup check runs kit init --check without that question)", (t) => {
  const f = fixture(t);
  // A project set up by the shared kit (no old guard files), so the setup check runs kit init --check.
  const agents = join(f.build, "scripts/agents");
  rmSync(join(agents, "hooks/bash-guard.sh"));
  executable(join(agents, "hooks/run.sh"), "cat > /dev/null; exit 2");
  copyFileSync(join(repo, "launcher/kit"), join(agents, "kit"));
  for (const path of [".claude/settings.json", ".codex/hooks.json"]) copyFileSync(join(repo, path), join(f.build, path));
  const bin = join(f.directory, "fake-gh");
  mkdirSync(bin);
  executable(join(bin, "gh"), `printf '%s\\n' "$*" >> ${JSON.stringify(join(bin, "calls.log"))}\nif [ "$1 $2" = "repo view" ]; then printf '{"visibility":"PRIVATE","nameWithOwner":"acme/tools","url":"https://github.com/acme/tools"}'; fi`);
  git(f.build, "remote", "set-url", "origin", "https://github.com/acme/tools.git");
  git(f.build, "config", `url.${join(f.directory, "origin.git")}.insteadOf`, "https://github.com/acme/tools.git");
  const ran = f.run(["--quiet"], f.build, { KIT_HOME: repo, KIT_LIB_MJS: join(repo, "kit-lib.mjs"), PATH: `${bin}:${process.env.PATH}` });
  assert.doesNotMatch(ran.stdout, /setup: not checked/, ran.stdout);
  const calls = (() => { try { return readFileSync(join(bin, "calls.log"), "utf8"); } catch { return ""; } })();
  assert.doesNotMatch(calls, /visibility/, calls);
  // The control: kit init --check run by hand in the same project does ask.
  const control = spawnSync(process.execPath, [join(repo, "kit.d/init"), "--check"], { cwd: f.build, encoding: "utf8", env: { ...kitEnv(), KIT_ROOT: f.build, KIT_HOME: repo, KIT_LIB_MJS: join(repo, "kit-lib.mjs"), PATH: `${bin}:${process.env.PATH}` } });
  let asked = "";
  try { asked = readFileSync(join(bin, "calls.log"), "utf8"); } catch { /* No call: the message below shows why. */ }
  assert.match(asked, /repo view acme\/tools --json visibility/, control.stdout + control.stderr);
});

test("the key lock note: on with a working bubblewrap, a ✗ note and a RESULT warning when the system blocks it", { skip: insideKitPrLock }, (t) => {
  const f = fixture(t);
  const bin = join(f.directory, "fake-bwrap");
  mkdirSync(bin);
  // A bwrap whose probe ran and found /proc and the display shut, then one the system refuses as Ubuntu's AppArmor rule does.
  executable(join(bin, "bwrap"), 'case "$*" in *" -e "*) echo inside; echo done ;; esac; exit 0');
  const on = f.run([], f.build, { PATH: `${bin}:${process.env.PATH}` });
  assert.equal(on.status, 0, on.stdout + on.stderr);
  assert.match(on.stdout, /^key lock: on \(bubblewrap runs; agents the kit starts cannot read the key files\)$/m);
  assert.match(on.stdout, /^keyed steps: clean room on \(git's ssh starts where the worktrees and the Git folder are empty\)$/m);
  executable(join(bin, "bwrap"), 'echo "bwrap: setting up uid map: Permission denied" >&2; exit 1');
  const blocked = f.run([], f.build, { PATH: `${bin}:${process.env.PATH}` });
  assert.equal(blocked.status, 0, blocked.stdout + blocked.stderr);
  assert.match(blocked.stdout, /^✗ key lock: the system blocks the sandboxes bubblewrap makes \(bwrap: setting up uid map: Permission denied\); give \/usr\/bin\/bwrap an AppArmor profile that allows user namespaces .*sysctl -w kernel\.apparmor_restrict_unprivileged_userns=0 \(the kit's Claude, Grok and OpenCode runs stop until it works\); fix: the step named above, or set ASE_KEY_GUARD=off/m);
  // The clean room for git's ssh cannot start either: its own ✗ line, but one warning on the RESULT line for both.
  assert.match(blocked.stdout, /^✗ keyed steps: clean room cannot start: the system blocks the sandboxes bubblewrap makes .*\(a fetch or push from an ssh remote stops until it works\); fix: the step named above, or set ASE_KEY_GUARD=off to run without the lock$/m);
  assert.match(blocked.stdout.trimEnd().split("\n").at(-1)!, /^RESULT: ok doctor 11\/11 checks passed; warning: key lock cannot start \(see the ✗ key lock line\)$/);
  // A bwrap that runs, but not with the room's own process list and /proc (a container that blocks them): the key lock
  // is on, and the clean room says why it cannot start, with its own RESULT warning.
  executable(join(bin, "bwrap"), `case "$*" in *--unshare-pid*) echo "bwrap: Can't mount proc on /newroot/proc: Operation not permitted" >&2; exit 1 ;; *" -e "*) echo inside; echo done ;; esac; exit 0`);
  const noRoom = f.run([], f.build, { PATH: `${bin}:${process.env.PATH}` });
  assert.equal(noRoom.status, 0, noRoom.stdout + noRoom.stderr);
  assert.match(noRoom.stdout, /^key lock: on /m);
  assert.match(noRoom.stdout, /^✗ keyed steps: clean room cannot start: bubblewrap cannot start it here \(bwrap: Can't mount proc on \/newroot\/proc: Operation not permitted\); run bwrap .* -- true to see why \(a fetch or push from an ssh remote stops until it works\)/m);
  assert.match(noRoom.stdout.trimEnd().split("\n").at(-1)!, /^RESULT: ok doctor 11\/11 checks passed; warning: keyed steps cannot start their clean room \(see the ✗ keyed steps line\)$/);
  // A bwrap that runs, with ssh's agent socket inside the worktree: a fetch or push would stop, so doctor says so once.
  executable(join(bin, "bwrap"), 'case "$*" in *" -e "*) echo inside; echo done ;; esac; exit 0');
  writeFileSync(join(f.build, "agent.sock"), "");
  const agentInside = f.run([], f.build, { PATH: `${bin}:${process.env.PATH}`, SSH_AUTH_SOCK: join(f.build, "agent.sock") });
  assert.equal(agentInside.status, 0, agentInside.stdout + agentInside.stderr);
  assert.match(agentInside.stdout, /^key lock: on /m);
  assert.match(agentInside.stdout, /^✗ keyed steps: clean room would hide ssh's agent \(\S+agent\.sock\), which is inside the worktree or the Git folder \(\S+\); keep the repository out of it \(a fetch or push from an ssh remote stops until it works\); fix: the step named above, or set ASE_KEY_GUARD=off to run without the lock$/m);
  assert.match(agentInside.stdout.trimEnd().split("\n").at(-1)!, /^RESULT: ok doctor 11\/11 checks passed; warning: keyed steps cannot start their clean room \(see the ✗ keyed steps line\)$/);
  // A bwrap that starts but whose probe never reports back: the lock cannot be checked, so it is not on.
  executable(join(bin, "bwrap"), "exit 0");
  const unchecked = f.run([], f.build, { PATH: `${bin}:${process.env.PATH}` });
  assert.match(unchecked.stdout, /^✗ key lock: the start-up check inside bubblewrap gave no answer \(it printed nothing\); try again, and if it stays, check that Node runs there: bwrap --dev-bind \/ \/ -- node -e 1 /m);
  // A display that lets programs in without its cookie: a ✗ note and a RESULT warning, the lock still on.
  executable(join(bin, "bwrap"), 'case "$*" in *" -e "*) echo inside; echo "display-open X0"; echo done ;; esac; exit 0');
  const display = f.run([], f.build, { PATH: `${bin}:${process.env.PATH}` });
  assert.equal(display.status, 0, display.stdout + display.stderr);
  assert.match(display.stdout, /^✗ key lock: on, but the X display X0 lets programs in without its cookie, so a locked agent could read the clipboard, watch keys typed into X windows and type into them; do not copy or type keys while agents run, .*\(the lock stays on\)$/m);
  assert.match(display.stdout.trimEnd().split("\n").at(-1)!, /; warning: key lock has a gap \(see the ✗ key lock line\)$/);
  // A KIT_KEY_PATHS entry that is not a full path is not locked: the same kind of gap, named.
  executable(join(bin, "bwrap"), 'case "$*" in *" -e "*) echo inside; echo done ;; esac; exit 0');
  const entry = f.run([], f.build, { PATH: `${bin}:${process.env.PATH}`, KIT_KEY_PATHS: "keys/extra" });
  assert.match(entry.stdout, /^✗ key lock: on, but KIT_KEY_PATHS entry 'keys\/extra' is not a full path, so it is not locked; write it from \/ on \(the lock stays on\)$/m);
  assert.match(entry.stdout.trimEnd().split("\n").at(-1)!, /; warning: key lock has a gap \(see the ✗ key lock line\)$/);
});

test("the key lock note is truthful: off on a system without bubblewrap, a stop on Linux, and never on where a key folder would stop a run", { skip: insideKitPrLock }, (t) => {
  const f = fixture(t);
  const home = join(f.directory, "home"), bin = join(f.directory, "fake-bwrap");
  for (const folder of [join(home, ".config/gh"), bin]) mkdirSync(folder, { recursive: true });
  const none = pathWithoutBwrap(f.directory);
  // No bubblewrap on macOS or Windows: Claude, Grok and OpenCode run unwrapped, and doctor says so in one loud line.
  const missing = f.run([], f.build, { HOME: home, PATH: none, ...onMacos });
  assert.equal(missing.status, 0, missing.stdout + missing.stderr);
  assert.match(missing.stdout, /^✗ key lock: off on this machine \(no bubblewrap\); builders can read key files \(token variables are still dropped, and Codex keeps its own profile\); fix: none on a system without bubblewrap \(it is Linux only\); ASE_KEY_GUARD=on stops those runs instead of starting them unwrapped$/m);
  assert.match(missing.stdout.trimEnd().split("\n").at(-1)!, /^RESULT: ok doctor 11\/11 checks passed; warning: key lock is off \(see the ✗ key lock line\)$/);
  // Git's ssh there keeps today's path filter, and doctor says so (TOOLS-390).
  assert.match(missing.stdout, /^keyed steps: not on this machine \(no bubblewrap\): git's ssh is checked by its path, as before$/m);
  // ASE_KEY_GUARD=on there, or no bubblewrap on Linux: the runs stop, and the note says that instead, with a step that exists there.
  assert.match(f.run([], f.build, { HOME: home, PATH: none, ...onMacos, ASE_KEY_GUARD: "on" }).stdout,
    /^✗ key lock: this system has no bubblewrap \(it is Linux only\), and ASE_KEY_GUARD=on asks for the lock or no run; unset it to start Claude, Grok and OpenCode unwrapped \(the kit's Claude, Grok and OpenCode runs stop until it works\); fix: the step named above, or set ASE_KEY_GUARD=off/m);
  const linux = f.run([], f.build, { HOME: home, PATH: none, ...onLinux });
  assert.match(linux.stdout, /^✗ key lock: bubblewrap \(bwrap\) is not installed; install it \(apt install bubblewrap\) \(the kit's Claude, Grok and OpenCode runs stop until it works\); fix: the step named above, or set ASE_KEY_GUARD=off/m);
  assert.match(linux.stdout.trimEnd().split("\n").at(-1)!, /; warning: key lock cannot start \(see the ✗ key lock line\)$/);
  assert.match(linux.stdout, /^✗ keyed steps: clean room cannot start: bubblewrap \(bwrap\) is not installed; install it \(apt install bubblewrap\) \(a fetch or push from an ssh remote stops until it works\)/m);
  // A key folder that links to the worktree, or to the repository's Git folder, would stop the runs that lock it:
  // doctor finds it and does not say "on".
  executable(join(bin, "bwrap"), 'case "$*" in *" -e "*) echo inside; echo done ;; esac; exit 0');
  const locked = { HOME: home, PATH: `${bin}:${process.env.PATH}` };
  for (const kept of [f.build, join(f.main, ".git")]) {
    symlinkSync(kept, join(home, ".config/gh/w"));
    const refused = f.run([], f.build, locked);
    assert.equal(refused.status, 0, refused.stdout + refused.stderr);
    assert.doesNotMatch(refused.stdout, /^key lock: on/m);
    assert.ok(refused.stdout.split("\n").includes(`✗ key lock: a key folder links to a folder the lock cannot hide (${join(home, ".config/gh/w")} -> ${kept}); move the keys into a folder of their own (the kit's runs that lock it stop until it is fixed); fix: the step named above, or set ASE_KEY_GUARD=off to run agents without the lock`), refused.stdout);
    assert.match(refused.stdout.trimEnd().split("\n").at(-1)!, /; warning: key lock cannot start \(see the ✗ key lock line\)$/);
    rmSync(join(home, ".config/gh/w"));
  }
  assert.match(f.run([], f.build, locked).stdout, /^key lock: on \(bubblewrap runs; agents the kit starts cannot read the key files\)$/m);
});

test("a broken API route is a doctor warning on the RESULT line, never a failure", (t) => {
  const f = fixture(t);
  const bad = join(f.directory, "open-key");
  writeFileSync(bad, "not-a-real-key\n", { mode: 0o644 });
  chmodSync(bad, 0o644);
  const run = f.run(["--quiet"], f.build, { KIT_API_KEY_FILE: bad });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /^✗ api route: on, but KIT_API_KEY_FILE .* can be read by others \(mode 644\); run chmod 600 on it \(optional; only runs on the API route fail\); fix: /m);
  assert.match(run.stdout.trimEnd().split("\n").at(-1)!, /^RESULT: ok doctor 11\/11 checks passed; warning: api route needs attention \(see the ✗ api route line\)$/);
});
