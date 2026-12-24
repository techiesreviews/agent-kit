import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { kitEnv } from "./support/kit-env.ts";
// @ts-expect-error The kit's helpers are plain JavaScript without declarations.
import { releaseCheck } from "../release-check.mjs";
// @ts-expect-error The kit's helpers are plain JavaScript without declarations.
import { reviewGate } from "../review-gate.mjs";

const check = resolve("kit.d/release-check");
const kit = resolve("kit");

// A project whose origin (a bare folder) has dev and main at one commit, checked out at main.
// No .gitignore, so a file under .scratch/ shows as untracked: the check must still pass it.
function fixture(t: TestContext, branches: Record<string, string> = { land: "dev", release: "main" }) {
  const dir = mkdtempSync(join(tmpdir(), "kit-release-check-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const origin = join(dir, "origin.git"), root = join(dir, "work");
  // Temporary HOME and XDG folders: the front door's kit-lib.sh reads HOME.
  const env: NodeJS.ProcessEnv = { ...kitEnv(), KIT_ROOT: root, ASE_OWNER: "ke-72", HOME: join(dir, "home"),
    XDG_STATE_HOME: join(dir, "state"), XDG_CONFIG_HOME: join(dir, "config"), XDG_CACHE_HOME: join(dir, "cache"), XDG_DATA_HOME: join(dir, "data"),
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" };
  delete env.GIT_SSH_COMMAND; delete env.GIT_SSH; delete env.KIT_RELEASE_CHECK_TIMEOUT;
  const gitAt = (cwd: string, ...args: string[]) => {
    const result = spawnSync("git", args, { cwd, env, encoding: "utf8", timeout: 10_000 });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  gitAt(dir, "init", "-q", "--bare", "--initial-branch=main", origin);
  gitAt(dir, "clone", "-q", origin, root);
  const git = (...args: string[]) => gitAt(root, ...args);
  git("config", "user.name", "Kit test"); git("config", "user.email", "kit@example.com");
  mkdirSync(join(root, "scripts/agents"), { recursive: true });
  writeFileSync(join(root, "scripts/agents/kit.json"), JSON.stringify({ project: "site", branches }));
  writeFileSync(join(root, "page.html"), "<p>live</p>\n");
  git("add", "."); git("commit", "-q", "-m", "base");
  git("branch", "dev"); git("push", "-q", "origin", "main", "dev");
  const commit = (cwd: string, subject: string) => {
    writeFileSync(join(cwd, `${subject.replaceAll(" ", "-")}.txt`), `${subject}\n`);
    gitAt(cwd, "add", "."); gitAt(cwd, "commit", "-q", "-m", subject);
  };
  // Another clone, standing in for a merge on GitHub.
  const peer = () => {
    const path = join(dir, "peer"); gitAt(dir, "clone", "-q", origin, path);
    gitAt(path, "config", "user.name", "Peer"); gitAt(path, "config", "user.email", "peer@example.com");
    return path;
  };
  const refs = () => gitAt(origin, "for-each-ref", "--format=%(refname) %(objectname)");
  const run = (args: string[] = [], overrides: NodeJS.ProcessEnv = {}, front = false) => {
    const result = spawnSync(front ? kit : check, front ? ["release-check", ...args] : args,
      { cwd: root, env: { ...env, ...overrides }, encoding: "utf8", timeout: 20_000 });
    assert.equal(result.error, undefined, result.error?.message);
    return result;
  };
  return { dir, root, origin, env, git, gitAt, commit, peer, refs, run, short: () => git("rev-parse", "--short", "HEAD") };
}

const lastLine = (stdout: string) => stdout.trimEnd().split("\n").at(-1) ?? "";
const results = (stdout: string) => stdout.split("\n").filter(line => line.startsWith("RESULT: "));

test("help names the command, its options and what it checks", t => {
  const f = fixture(t);
  for (const front of [false, true]) {
    const result = f.run(["--help"], {}, front);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^Usage: kit release-check \[--land\] \[--waive "<reason>"\]/);
    assert.match(result.stdout, /origin\/<release>/); assert.match(result.stdout, /\.scratch\//);
    assert.deepEqual(results(result.stdout), []);
  }
  for (const args of [["--wat"], ["--waive"], ["--waive", " "], ["--land", "--land"]]) {
    const result = f.run(args);
    assert.equal(result.status, 2); assert.match(result.stderr, /^Usage:/);
    assert.match(lastLine(result.stdout), /^RESULT: fail invalid arguments: /);
  }
});

test("a clean HEAD exactly on origin/<release> passes, and a file under .scratch/ does not count", t => {
  const f = fixture(t);
  mkdirSync(join(f.root, ".scratch/pr"), { recursive: true });
  writeFileSync(join(f.root, ".scratch/pr/log.txt"), "a kit log\n");
  const result = f.run();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(results(result.stdout).length, 1);
  assert.equal(lastLine(result.stdout), `RESULT: ok release-check ${f.short()} is origin/main, nothing unsaved`);
});

test("the deploy form, the kit front door, passes a clean checkout and fails an unsaved file", t => {
  const f = fixture(t);
  let result = f.run([], {}, true);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(lastLine(result.stdout), `RESULT: ok release-check ${f.short()} is origin/main, nothing unsaved`);
  writeFileSync(join(f.root, "draft.html"), "x\n");
  result = f.run([], {}, true);
  assert.equal(result.status, 1);
  assert.match(lastLine(result.stdout), /^RESULT: fail unsaved files \(draft\.html\): /);
});

test("a project whose landing branch is live checks that same branch", t => {
  const f = fixture(t, { land: "main", release: "main" });
  assert.equal(f.run().status, 0);
  assert.equal(f.run(["--land"]).status, 0);
  f.commit(f.root, "local fix");
  const result = f.run();
  assert.equal(result.status, 1);
  assert.equal(lastLine(result.stdout), `RESULT: fail HEAD ${f.short()} is 1 commit ahead of origin/main: what goes live must be on main; land it with kit pr`);
});

test("a changed or untracked file fails with the files named", t => {
  const f = fixture(t);
  writeFileSync(join(f.root, "page.html"), "<p>edited</p>\n");
  writeFileSync(join(f.root, "draft.html"), "<p>new</p>\n");
  const result = f.run();
  assert.equal(result.status, 1);
  assert.match(lastLine(result.stdout), /^RESULT: fail unsaved files \(draft\.html, page\.html\): commit them through kit pr or remove them before going live$/);
  assert.match(result.stderr, /problem: unsaved files/);
});

test("more than five unsaved files are named five and counted; a changed file under .scratch/ does not count", t => {
  const f = fixture(t);
  mkdirSync(join(f.root, ".scratch"), { recursive: true });
  writeFileSync(join(f.root, ".scratch/kept.txt"), "tracked\n");
  f.git("add", "-f", ".scratch/kept.txt"); f.git("commit", "-q", "-m", "tracked scratch"); f.git("push", "-q", "origin", "main");
  writeFileSync(join(f.root, ".scratch/kept.txt"), "edited\n");
  let result = f.run();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  for (let i = 1; i <= 7; i++) writeFileSync(join(f.root, `draft-${i}.html`), "x\n");
  result = f.run();
  assert.equal(result.status, 1);
  assert.match(lastLine(result.stdout), /^RESULT: fail unsaved files \(draft-1\.html, draft-2\.html, draft-3\.html, draft-4\.html, draft-5\.html and 2 more\): /);
});

test("a token in origin's URL stays off the lines a failed fetch prints", t => {
  const f = fixture(t);
  f.git("remote", "set-url", "origin", "https://user:s3cret@127.0.0.1:9/x.git");
  const result = f.run();
  assert.equal(result.status, 1);
  assert.match(lastLine(result.stdout), /^RESULT: fail could not fetch origin \(/);
  assert.doesNotMatch(result.stdout + result.stderr, /s3cret/);
});

test("unsaved paths with spaces, accents and a deleted file are named as written", t => {
  const f = fixture(t);
  writeFileSync(join(f.root, "my draft.html"), "x\n"); writeFileSync(join(f.root, "café.html"), "x\n");
  rmSync(join(f.root, "page.html"));
  const result = f.run();
  assert.equal(result.status, 1);
  assert.match(lastLine(result.stdout), /^RESULT: fail unsaved files \(café\.html, my draft\.html, page\.html\): /);
});

test("an origin that does not answer fails after KIT_RELEASE_CHECK_TIMEOUT seconds", t => {
  const f = fixture(t), stall = join(f.dir, "stall.sh");
  // The helper git starts keeps running past git's own stop; the check must not wait for it.
  writeFileSync(stall, "#!/bin/sh\nsleep 8\n"); chmodSync(stall, 0o755);
  f.git("config", "protocol.ext.allow", "always"); f.git("remote", "set-url", "origin", `ext::${stall}`);
  const started = Date.now(), result = f.run([], { KIT_RELEASE_CHECK_TIMEOUT: "1" });
  assert.ok(Date.now() - started < 5000, `took ${Date.now() - started} ms`);
  assert.equal(result.status, 1);
  assert.equal(lastLine(result.stdout), "RESULT: fail could not fetch origin (no answer within 1 second): try again once origin answers");
  // A limit that is no positive number keeps the 120-second default: a helper that answers nothing within 2 seconds
  // fails as git's own error, not as a timeout.
  writeFileSync(stall, "#!/bin/sh\nsleep 2\n");
  for (const limit of ["abc", "0", "-5"]) {
    const slow = f.run([], { KIT_RELEASE_CHECK_TIMEOUT: limit });
    assert.equal(slow.status, 1);
    assert.match(lastLine(slow.stdout), /^RESULT: fail could not fetch origin \(/);
    assert.doesNotMatch(lastLine(slow.stdout), /no answer within/);
  }
});

test("no origin remote, and an origin that cannot be fetched, fail with their own lines", t => {
  const f = fixture(t);
  f.git("remote", "set-url", "origin", join(f.dir, "gone.git"));
  let result = f.run();
  assert.equal(result.status, 1);
  assert.match(lastLine(result.stdout), /^RESULT: fail could not fetch origin \(.+\): try again once origin answers$/);
  f.git("remote", "remove", "origin");
  result = f.run();
  assert.equal(result.status, 1);
  assert.equal(lastLine(result.stdout), "RESULT: fail no origin remote: the check compares HEAD with origin/main");
});

test("a single-branch clone that does not track the release branch still fetches it by name", t => {
  const f = fixture(t), only = join(f.dir, "only");
  f.gitAt(f.dir, "clone", "-q", "--single-branch", "--branch", "dev", f.origin, only);
  // dev and main are one commit, so the clone's HEAD is origin/main once main is fetched.
  const result = f.run([], { KIT_ROOT: only });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(lastLine(result.stdout), /^RESULT: ok release-check [a-f0-9]{7} is origin\/main, nothing unsaved$/);
});

test("a HEAD ahead of origin/<release> fails: its commit never reached the release branch", t => {
  const f = fixture(t);
  f.commit(f.root, "local fix");
  const result = f.run();
  assert.equal(result.status, 1);
  assert.equal(lastLine(result.stdout), `RESULT: fail HEAD ${f.short()} is 1 commit ahead of origin/main: what goes live must be on main; land it on dev with kit pr, then kit pr --release`);
});

test("a HEAD behind origin/<release> fails after a fetch, though the local origin/<release> was stale", t => {
  const f = fixture(t), peer = f.peer();
  f.commit(peer, "merged one"); f.commit(peer, "merged two");
  f.gitAt(peer, "push", "-q", "origin", "main");
  const result = f.run();
  assert.equal(result.status, 1);
  assert.equal(lastLine(result.stdout), `RESULT: fail HEAD ${f.short()} is 2 commits behind origin/main: update the checkout to origin/main before going live`);
});

test("an origin branch force-pushed back is fetched over the newer one the clone saw", t => {
  const f = fixture(t), peer = f.peer(), base = f.gitAt(peer, "rev-parse", "HEAD");
  f.commit(peer, "merged"); f.gitAt(peer, "push", "-q", "origin", "main");
  f.git("pull", "-q", "--ff-only", "origin", "main");
  f.gitAt(peer, "push", "-q", "--force", "origin", `${base}:main`);
  const result = f.run();
  assert.equal(result.status, 1);
  assert.equal(lastLine(result.stdout), `RESULT: fail HEAD ${f.short()} is 1 commit ahead of origin/main: what goes live must be on main; land it on dev with kit pr, then kit pr --release`);
});

test("a checkout with no commit fails with its own line", t => {
  const f = fixture(t);
  f.git("checkout", "-q", "--orphan", "empty"); f.git("rm", "-rfq", "."); f.git("clean", "-fdq");
  // The settings come back as the one unsaved file.
  mkdirSync(join(f.root, "scripts/agents"), { recursive: true });
  writeFileSync(join(f.root, "scripts/agents/kit.json"), JSON.stringify({ project: "site", branches: { land: "dev", release: "main" } }));
  const result = f.run();
  assert.equal(result.status, 1);
  assert.match(lastLine(result.stdout), /; no commit checked out: check out origin\/main before going live$/);
});

test("a HEAD that has split from origin/<release> names both counts", t => {
  const f = fixture(t), peer = f.peer();
  f.commit(peer, "merged"); f.gitAt(peer, "push", "-q", "origin", "main");
  f.commit(f.root, "local");
  const result = f.run();
  assert.equal(result.status, 1);
  assert.equal(lastLine(result.stdout), `RESULT: fail HEAD ${f.short()} and origin/main have split (1 commit ahead, 1 behind): what goes live must be on main; land it on dev with kit pr, then kit pr --release`);
});

test("a project without branches.release fails with the line saying so", t => {
  const f = fixture(t, { land: "main" });
  const result = f.run();
  assert.equal(result.status, 1);
  assert.equal(lastLine(result.stdout), "RESULT: fail no branches.release in scripts/agents/kit.json: name the branch that goes live there");
});

test("a release branch missing on origin fails with its own line", t => {
  const f = fixture(t, { land: "dev", release: "live" });
  const result = f.run();
  assert.equal(result.status, 1);
  assert.equal(lastLine(result.stdout), "RESULT: fail origin has no branch live: push nothing by hand; land the release with kit pr --release");
});

test("--land compares HEAD with origin/<land>, for kit pr --release", t => {
  const f = fixture(t), peer = f.peer();
  f.commit(peer, "landed"); f.gitAt(peer, "push", "-q", "origin", "HEAD:dev");
  let result = f.run(["--land"]);
  assert.equal(result.status, 1);
  assert.match(lastLine(result.stdout), /^RESULT: fail HEAD [a-f0-9]{7} is 1 commit behind origin\/dev: cut the release again from origin\/dev \(git reset --keep origin\/dev\) and rerun kit pr --release$/);
  f.git("fetch", "-q", "origin"); f.git("checkout", "-q", "--detach", "origin/dev");
  result = f.run(["--land"]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(lastLine(result.stdout), `RESULT: ok release-check ${f.short()} is origin/dev, nothing unsaved`);
  // Under --land, a HEAD ahead and a missing branch get advice that does not send kit pr --release round in a circle.
  f.commit(f.root, "unlanded");
  result = f.run(["--land"]);
  assert.equal(lastLine(result.stdout), `RESULT: fail HEAD ${f.short()} is 1 commit ahead of origin/dev: a release carries only what landed on dev; land it with kit pr first`);
});

test("a live landing branch missing on origin says to land work there, not to run kit pr --release", t => {
  const f = fixture(t, { land: "live", release: "live" });
  const result = f.run();
  assert.equal(lastLine(result.stdout), "RESULT: fail origin has no branch live: land work on live through kit pr first");
});

test("--land on an older cut with a commit made by hand says to land it, never to reset", t => {
  const f = fixture(t), peer = f.peer();
  f.commit(peer, "landed"); f.gitAt(peer, "push", "-q", "origin", "HEAD:dev");
  f.commit(f.root, "by hand");
  const result = f.run(["--land"]);
  assert.equal(result.status, 1);
  assert.equal(lastLine(result.stdout), `RESULT: fail HEAD ${f.short()} and origin/dev have split (1 commit ahead, 1 behind): a release carries only what landed on dev; land it with kit pr first`);
  assert.doesNotMatch(result.stdout, /reset/);
});

test("--land in a clone without origin/<release> still says to land a hand-made commit, never to reset", t => {
  const f = fixture(t), only = join(f.dir, "only");
  f.gitAt(f.dir, "clone", "-q", "--single-branch", "--branch", "dev", f.origin, only);
  f.gitAt(only, "config", "user.name", "Kit test"); f.gitAt(only, "config", "user.email", "kit@example.com");
  f.commit(only, "by hand");
  const result = f.run(["--land"], { KIT_ROOT: only });
  assert.equal(result.status, 1);
  assert.match(lastLine(result.stdout), /is 1 commit ahead of origin\/dev: a release carries only what landed on dev; land it with kit pr first$/);
  assert.doesNotMatch(result.stdout, /reset/);
});

test("--land with no landing branch on origin says to land work there first", t => {
  const f = fixture(t, { land: "trunk", release: "main" });
  const result = f.run(["--land"]);
  assert.equal(result.status, 1);
  assert.equal(lastLine(result.stdout), "RESULT: fail origin has no branch trunk: land work on trunk through kit pr first");
});

test("only a lead may --waive; a waiver passes, names the reason and what it let through", t => {
  const f = fixture(t);
  f.commit(f.root, "local fix");
  writeFileSync(join(f.root, "draft.html"), "<p>new</p>\n");
  let result = f.run(["--waive", "hotfix tonight"]);
  assert.equal(result.status, 2); assert.equal(lastLine(result.stdout), "RESULT: fail invalid arguments: --waive requires a *-lead owner");
  result = f.run(["--waive", "hotfix tonight"], { ASE_OWNER: "ke-lead" });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(results(result.stdout).length, 1);
  assert.match(lastLine(result.stdout), /^RESULT: ok release-check waived by ke-lead \(hotfix tonight\): unsaved files \(draft\.html\); HEAD [a-f0-9]{7} is 1 commit ahead of origin\/main$/);
  // A waiver with nothing to waive still says the check passed on its own.
  f.git("reset", "-q", "--hard", "origin/main"); rmSync(join(f.root, "draft.html"), { force: true });
  result = f.run(["--waive", "hotfix tonight"], { ASE_OWNER: "ke-lead" });
  assert.equal(result.status, 0);
  assert.equal(lastLine(result.stdout), `RESULT: ok release-check ${f.short()} is origin/main, nothing unsaved (waiver not needed: hotfix tonight)`);
});

test("the check pushes nothing, whatever it finds", t => {
  const f = fixture(t), before = f.refs();
  f.run();
  f.commit(f.root, "local fix");
  writeFileSync(join(f.root, "draft.html"), "x\n");
  f.run(); f.run(["--land"]); f.run(["--waive", "go"], { ASE_OWNER: "ke-lead" });
  assert.equal(f.refs(), before);
});

test("the rulebook's release step and the extras template show the check as the deploy's first step", () => {
  const station = /### 7\. His go\n([\s\S]*?)\n## /.exec(readFileSync("docs/kitchen.md", "utf8"))?.[1] ?? "";
  assert.match(station, /kit pr --release` first runs `kit release-check --land`/);
  assert.match(station, /`scripts\/agents\/kit release-check`/);
  const release = /## Release\n([\s\S]*?)\n## /.exec(readFileSync("docs/kitchen-extras-template.md", "utf8"))?.[1] ?? "";
  assert.match(release, /`scripts\/agents\/kit release-check &&` before the deploy/);
});

// TOOLS-325: a release that landed on main as copied commits left main outside dev's history; the next release conflicted.
test("a warning names main's commits outside dev's history, in both modes, and the check still passes", t => {
  const f = fixture(t), peer = f.peer();
  // A copy of a dev commit on main (a rebase merge) and a hotfix made straight on main, beside a real merge that is fine.
  f.gitAt(peer, "checkout", "-q", "dev"); f.commit(peer, "Dev change"); f.gitAt(peer, "push", "-q", "origin", "dev");
  const change = f.gitAt(peer, "rev-parse", "HEAD");
  f.gitAt(peer, "checkout", "-q", "main"); f.gitAt(peer, "cherry-pick", "-x", change); f.commit(peer, "Hotfix on main");
  f.gitAt(peer, "merge", "-q", "--no-ff", "-m", "Release merge", "origin/dev"); f.gitAt(peer, "push", "-q", "origin", "main");
  const copied = f.gitAt(peer, "rev-parse", "--short", "HEAD^1^"), hotfix = f.gitAt(peer, "rev-parse", "--short", "HEAD^1");
  const warning = `warning: origin/main has 2 commits outside dev's history (${copied} Dev change, ${hotfix} Hotfix on main): copied by a rebase or squash merge, or made straight on main; join them with kit pr --sync-main (where it cannot join them by itself, it names the merge to make by hand, then lands that merge)`;
  f.git("fetch", "-q", "origin"); f.git("reset", "-q", "--hard", "origin/main");
  let result = f.run();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.ok(result.stdout.split("\n").includes(warning), result.stdout);
  assert.match(lastLine(result.stdout), /^RESULT: ok release-check [a-f0-9]{7} is origin\/main, nothing unsaved$/);
  f.git("checkout", "-q", "-B", "release/cut", "origin/dev");
  result = f.run(["--land"]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.ok(result.stdout.split("\n").includes(warning), result.stdout);
  assert.match(lastLine(result.stdout), /^RESULT: ok release-check [a-f0-9]{7} is origin\/dev, nothing unsaved$/);
});

test("no warning when main's only commits outside dev are merges, or when land and release are one branch", t => {
  const f = fixture(t), peer = f.peer();
  f.gitAt(peer, "checkout", "-q", "dev"); f.commit(peer, "Dev change"); f.gitAt(peer, "push", "-q", "origin", "dev");
  f.gitAt(peer, "checkout", "-q", "main"); f.gitAt(peer, "merge", "-q", "--no-ff", "-m", "Release merge", "origin/dev"); f.gitAt(peer, "push", "-q", "origin", "main");
  f.git("fetch", "-q", "origin"); f.git("reset", "-q", "--hard", "origin/main");
  let result = f.run();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.doesNotMatch(result.stdout, /warning:/);
  const one = fixture(t, { land: "main", release: "main" });
  result = one.run();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.doesNotMatch(result.stdout, /warning:/);
});

test("no warning, and still a pass, when the other branch cannot be fetched", t => {
  const f = fixture(t);
  f.gitAt(f.origin, "branch", "-D", "dev");
  const result = f.run();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.doesNotMatch(result.stdout, /warning:/);
  assert.match(lastLine(result.stdout), /^RESULT: ok release-check [a-f0-9]{7} is origin\/main, nothing unsaved$/);
});

// The function kit pr --release calls in its own process: the outcome kit release-check prints, as fields.
test("releaseCheck returns the check's outcome as fields: a pass, a failure with its problems, a waiver, and the git it is given", t => {
  const f = fixture(t), owner = process.env.ASE_OWNER;
  t.after(() => { if (owner === undefined) delete process.env.ASE_OWNER; else process.env.ASE_OWNER = owner; });
  const short = f.short();
  assert.deepEqual(releaseCheck({ root: f.root, env: f.env }), { passed: true, summary: `${short} is origin/main, nothing unsaved`, problems: [], warnings: [] });
  // git is the program with arguments before git's own: kit pr passes its own git and the git settings a child gets.
  const long = f.git("rev-parse", "--short=12", "HEAD");
  assert.equal(releaseCheck({ root: f.root, env: f.env, git: ["git", "-c", "core.abbrev=12"] }).summary, `${long} is origin/main, nothing unsaved`);
  f.commit(f.root, "local fix"); writeFileSync(join(f.root, "draft.html"), "x\n");
  const failed = releaseCheck({ root: f.root, env: f.env, land: true });
  assert.equal(failed.passed, false);
  assert.deepEqual(failed.problems.map((item: { what: string }) => item.what), ["unsaved files (draft.html)", `HEAD ${f.short()} is 1 commit ahead of origin/dev`]);
  assert.equal(failed.failure, failed.problems.map((item: { what: string; advice: string }) => `${item.what}: ${item.advice}`).join("; "));
  process.env.ASE_OWNER = "ke-lead";
  const waived = releaseCheck({ root: f.root, env: f.env, waive: "hotfix tonight" });
  assert.equal(waived.passed, true);
  assert.equal(waived.summary, `waived by ke-lead (hotfix tonight): unsaved files (draft.html); HEAD ${f.short()} is 1 commit ahead of origin/main`);
  // A git that cannot run throws, as the command's own RESULT fail line says.
  assert.throws(() => releaseCheck({ root: f.root, env: f.env, git: join(f.dir, "no-git") }), /^Error: git status failed: /);
});

// A project whose origin is on GitHub: git reads the bare folder instead, and a stand-in gh gives `answer` (or fails) and
// writes down which commit it was asked about.
function onGitHub(t: TestContext, branches?: Record<string, string>) {
  const f = fixture(t, branches), bin = join(f.dir, "bin"), log = join(f.dir, "gh.log"), answer = join(f.dir, "answer.json");
  f.git("remote", "set-url", "origin", "https://github.com/acme/site.git");
  f.git("config", `url.${f.origin}.insteadOf`, "https://github.com/acme/site.git");
  writeFileSync(join(f.root, "scripts/agents/kit.json"), JSON.stringify({ project: "site", branches: branches ?? { land: "dev", release: "main" }, paths: { docs: ["^docs/"] } }));
  mkdirSync(bin);
  writeFileSync(join(bin, "gh"), `#!/bin/sh\nfor last; do :; done; echo "$GH_REPO $1 $2 $last" >> "${log}"\n[ -f "${answer}" ] || { echo "HTTP 502" >&2; exit 1; }\ncat "${answer}"\n`);
  chmodSync(join(bin, "gh"), 0o755);
  const push = (path: string) => {
    mkdirSync(join(f.root, path, ".."), { recursive: true }); writeFileSync(join(f.root, path), `${path}\n`);
    f.git("add", "."); f.git("commit", "-q", "-m", path); f.git("push", "-q", "origin", "HEAD:main");
    return f.git("rev-parse", "HEAD");
  };
  const say = (pulls: unknown) => writeFileSync(answer, JSON.stringify({ data: { repository: { object: { associatedPullRequests: { nodes: pulls } } } } }));
  const asked = () => { try { return readFileSync(log, "utf8").trim().split("\n").map(line => /^acme\/site api graphql oid=(\w+)$/.exec(line)?.[1] ?? line); } catch { return []; } };
  return { ...f, push, say, asked, check: (args: string[] = [], more: NodeJS.ProcessEnv = {}) => f.run(args, { PATH: `${bin}:${process.env.PATH}`, ...more }) };
}
const pull = (body: string | null, more = {}) => ({ number: 7, merged: true, baseRefName: "main", body, ...more });
const reviewed = pull("Words\n\n<!-- review-loop -->\nReviewed\n<!-- /review-loop -->\n");

test("a landing whose PR holds its review goes live, after one question to GitHub", t => {
  const f = onGitHub(t), sha = f.push("app.js");
  f.say([reviewed]);
  const result = f.check();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(lastLine(result.stdout), /^RESULT: ok release-check [a-f0-9]{7} is origin\/main, nothing unsaved$/);
  assert.deepEqual(f.asked(), [sha]);
});

test("a landing without a review is refused, and a lead's waiver names it", t => {
  const f = onGitHub(t); f.push("app.js");
  const cases: [unknown[], RegExp][] = [
    [[pull("Only words")], /PR #7 put [a-f0-9]{7} on main without a review: land what is missing on dev with kit pr, then kit pr --release/],
    [[pull(null)], /PR #7 put /],
    [[], /[a-f0-9]{7} is on main without a PR, so without a review: /],
    // A PR that never merged, or one into another branch, is not what put it on main.
    [[{ ...reviewed, merged: false }, { ...reviewed, baseRefName: "dev" }], /without a PR/],
  ];
  for (const [pulls, words] of cases) {
    f.say(pulls);
    const result = f.check();
    assert.equal(result.status, 1, result.stdout); assert.match(lastLine(result.stdout), words);
  }
  const waived = f.check(["--waive", "hotfix tonight"], { ASE_OWNER: "ke-lead" });
  assert.equal(waived.status, 0, waived.stdout);
  assert.match(lastLine(waived.stdout), /^RESULT: ok release-check waived by ke-lead \(hotfix tonight\): .*without a PR/);
});

test("where one branch is live, the advice names kit pr alone", t => {
  const f = onGitHub(t, { land: "main", release: "main" }); f.push("app.js"); f.say([]);
  assert.match(lastLine(f.check().stdout), /without a review: revert it with kit pr, then land it again through kit pr, which reviews it$/);
});

test("a review that never finished, or that saw another commit, does not count", t => {
  const f = onGitHub(t); f.push("app.js");
  const head = "a".repeat(40), other = "b".repeat(40);
  const block = (text: string) => pull(`Words\n\n<!-- review-loop -->\n${text}\n<!-- /review-loop -->\n`, { headRefOid: head });
  const cases: [string, RegExp | null][] = [
    ["Verdict: pending (the new head is not reviewed yet)", /PR #7 put [a-f0-9]{7} on main before its review passed: /],
    ["Verdict: pending (the new head abc1234 is being reviewed)", /before its review passed: /],
    ["Verdict: not approved (open findings at the new head abc1234; see the review comments)", /before its review passed: /],
    ["Review: Claude's review skipped (docs tier).", /PR #7 put [a-f0-9]{7} on main with only a docs check: /],
    [`Reviewed with review-loop: 1 round.\n\nReviewed head: ${other}`, /PR #7 put [a-f0-9]{7} on main with commits its review never saw: /],
    // GitHub's web editor saves a PR's text with Windows line endings.
    [`Reviewed with review-loop: 1 round.\r\n\r\nReviewed head: ${other}\r`, /with commits its review never saw: /],
    [`Reviewed with review-loop: 1 round.\n\nReviewed head: ${head}`, null],
  ];
  for (const [text, words] of cases) {
    f.say([block(text)]);
    const result = f.check();
    assert.equal(result.status, words ? 1 : 0, result.stdout);
    if (words) assert.match(lastLine(result.stdout), words);
  }
});

test("a landing that changes nothing is passed over, and one whose parent is missing is asked about", t => {
  const f = onGitHub(t), code = f.push("app.js");
  f.git("commit", "-q", "--allow-empty", "-m", "nothing");
  const tree = f.git("rev-parse", "HEAD^{tree}");
  f.git("reset", "-q", "--hard", f.git("commit-tree", tree, "-p", "HEAD", "-p", code, "-m", "merge of nothing"));
  f.git("push", "-q", "origin", "HEAD:main"); f.say([]);
  assert.equal(f.check().status, 1);
  assert.deepEqual(f.asked(), [code]);
  // The first commit of a history has no parent to compare with.
  const root = f.git("commit-tree", tree, "-m", "first");
  f.git("reset", "-q", "--hard", root); f.git("push", "-q", "-f", "origin", "HEAD:main");
  const result = f.check();
  assert.equal(result.status, 1);
  assert.match(lastLine(result.stdout), /is on main without a PR/);
  assert.equal(f.asked().at(-1), root);
});

test("docs-only landings are passed over, down to the newest one that is more", t => {
  const f = onGitHub(t), code = f.push("app.js"); f.push("docs/one.md"); f.push("docs/two.md");
  f.say([]);
  assert.equal(f.check().status, 1);
  assert.deepEqual(f.asked(), [code]);
});

test("GitHub not answering is refused with try again; --land and an origin elsewhere never ask", t => {
  const f = onGitHub(t); f.push("app.js");
  const failed = f.check();
  assert.equal(failed.status, 1);
  assert.match(lastLine(failed.stdout), /could not ask GitHub whether [a-f0-9]{7} was reviewed \(HTTP 502\): try again once GitHub answers$/);
  const before = f.asked().length;
  f.git("push", "-q", "origin", "HEAD:dev");
  assert.equal(f.check(["--land"]).status, 0);
  f.git("remote", "set-url", "origin", f.origin);
  assert.equal(f.check().status, 0);
  assert.equal(f.asked().length, before);
});

test("a slow or garbled GitHub says to try again; a machine without access is told to get it", t => {
  const f = onGitHub(t), gh = join(f.dir, "bin/gh"); f.push("app.js");
  const answers = (script: string) => { writeFileSync(gh, `#!/bin/sh\n${script}\n`); return lastLine(f.check([], { KIT_RELEASE_CHECK_TIMEOUT: "1" }).stdout); };
  const started = Date.now();
  assert.match(answers("exec sleep 5"), /\(no answer within 1 second\): try again once GitHub answers$/);
  assert.ok(Date.now() - started < 4500, `took ${Date.now() - started} ms`);
  assert.match(answers("echo oops"), /\(its answer could not be read\): try again once GitHub answers$/);
  assert.match(answers(`echo '{"data":{"repository":{"object":null}}}'`), /\(its answer could not be read\): try again once GitHub answers$/);
  for (const words of ["To get started with GitHub CLI, please run:  gh auth login", "gh: Bad credentials (HTTP 401)", "gh: Not Found (HTTP 404)",
    "gh: Could not resolve to a Repository with the name 'acme/site'.", "gh: Resource not accessible by personal access token"])
    assert.match(answers(`echo "${words}" >&2; exit 4`), /: give this machine GitHub access \(gh auth login or GH_TOKEN\), or a lead passes it with --waive$/);
  for (const words of ["gh: API rate limit exceeded (HTTP 403)", "error connecting to api.github.com", "something new"])
    assert.match(answers(`echo "${words}" >&2; exit 1`), /: try again once GitHub answers$/);
});

test("without the gh program, no token asks for access and an unreachable GitHub says to try again", t => {
  const f = onGitHub(t); f.push("app.js");
  // Port 9 on this machine: nothing listens, so the call fails at once.
  const rest = (token: string) => lastLine(f.check([], { KIT_GH: "rest", KIT_GH_API: "http://127.0.0.1:9", GH_TOKEN: token, GITHUB_TOKEN: "" }).stdout);
  assert.match(rest("x"), /could not ask GitHub .*: try again once GitHub answers$/);
  assert.match(rest(""), /no GitHub token on this machine.*: give this machine GitHub access \(gh auth login or GH_TOKEN\)/);
});

test("a merge commit whose PR's reviewed head is the merged branch's own tip goes live", t => {
  const f = onGitHub(t); f.push("app.js");
  const base = f.git("rev-parse", "HEAD"); f.push("more.js");
  const head = f.git("rev-parse", "HEAD"), merge = f.git("commit-tree", "HEAD^{tree}", "-p", base, "-p", head, "-m", "merge");
  f.git("reset", "-q", "--hard", merge); f.git("push", "-q", "-f", "origin", "HEAD:main");
  f.say([pull(`<!-- review-loop -->\nReviewed\n\nReviewed head: ${head}\n<!-- /review-loop -->`, { headRefOid: head })]);
  assert.equal(f.check().status, 0);
  assert.deepEqual(f.asked(), [merge]);
});

test("a commit cannot call code docs: the settings before it count, and changing them is never docs", t => {
  const f = onGitHub(t); f.push("app.js"); f.push("docs/one.md"); f.say([]);
  const settings = (docs: string[]) => writeFileSync(join(f.root, "scripts/agents/kit.json"), JSON.stringify({ project: "site", branches: { land: "dev", release: "main" }, paths: { docs } }));
  f.push("server.js"); settings([".*"]);
  const widened = f.push("docs/two.md");
  assert.equal(f.check().status, 1);
  assert.deepEqual(f.asked(), [widened]);
  // Settings from before the kit, or ones that cannot be read, make nothing docs.
  settings(["("]); f.push("docs/three.md"); settings(["^docs/"]);
  const repaired = f.push("docs/four.md");
  assert.equal(f.check().status, 1);
  assert.equal(f.asked().at(-1), repaired);
});

test("a landing that only changes the settings is code, also under a later docs landing", t => {
  const f = onGitHub(t); f.push("app.js"); f.say([]);
  writeFileSync(join(f.root, "scripts/agents/kit.json"), JSON.stringify({ project: "site", branches: { land: "dev", release: "main" }, paths: { docs: [".*"] } }));
  f.git("add", "-A"); f.git("commit", "-qm", "Settings");
  const settings = f.git("rev-parse", "HEAD").trim();
  f.push("docs/one.md");
  assert.equal(f.check().status, 1);
  assert.deepEqual(f.asked(), [settings]);
});

// A clone of origin with only its newest commit, as a CI checkout has it.
function shallow(f: ReturnType<typeof onGitHub>) {
  const clone = join(f.dir, "shallow");
  f.git("clone", "-q", "--depth=1", `file://${f.origin}`, clone);
  f.git("-C", clone, "remote", "set-url", "origin", "https://github.com/acme/site.git");
  f.git("-C", clone, "config", `url.file://${f.origin}.insteadOf`, "https://github.com/acme/site.git");
  return clone;
}

test("a shallow clone fetches the history it lacks, down to the landing that is more than docs", t => {
  const f = onGitHub(t), code = f.push("app.js");
  for (const name of ["one", "two", "three", "four", "five"]) f.push(`docs/${name}.md`);
  f.say([]);
  assert.match(lastLine(f.check([], { KIT_ROOT: shallow(f) }).stdout), /is on main without a PR/);
  assert.deepEqual(f.asked(), [code]);
});

test("a shallow clone whose origin does not send the history is refused, and GitHub is not asked", t => {
  const f = onGitHub(t); f.push("app.js"); f.push("docs/one.md"); f.push("docs/two.md"); f.say([reviewed]);
  const clone = shallow(f), real = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
  writeFileSync(join(f.dir, "bin/git"), `#!/bin/sh\ncase "$*" in *--deepen*) echo "no route" >&2; exit 128;; esac\nexec "${real}" "$@"\n`);
  chmodSync(join(f.dir, "bin/git"), 0o755);
  const refused = f.check([], { KIT_ROOT: clone });
  assert.equal(refused.status, 1);
  assert.match(lastLine(refused.stdout), /this clone does not hold the commit before [a-f0-9]{7}, and origin did not send it: fetch the full history \(git fetch --unshallow origin\)/);
  assert.deepEqual(f.asked(), []);
});

test("the block kit pr writes is the one the check reads: a review passes, a docs-only check does not", t => {
  const f = onGitHub(t), head = "a".repeat(40); f.push("app.js");
  const gate = () => { const made = reviewGate({ waives: [], risky: false, seen: new Set(), reviewedHeads: 0 }); made.newHead(); return made; };
  const clean = gate();
  clean.weigh({ second: false, findings: [], chain: [{ head: "head1", model: "claude-opus-5-5", marks: new Map(), declined: [], findings: [] }], rounds: () => 0 });
  f.say([pull(`Words\n\n${clean.verdict({ review: true, tier: "full", base: "dev", head }).block}\n`, { headRefOid: head })]);
  const passed = f.check();
  assert.equal(passed.status, 0, passed.stdout);
  const docs = gate();
  docs.secondLookModel("gpt-6.1-sol");
  docs.weigh({ second: true, findings: [], chain: [], rounds: () => 0 });
  f.say([pull(`Words\n\n${docs.verdict({ review: false, tier: "docs", base: "dev" }).block}\n`, { headRefOid: head })]);
  const refused = f.check();
  assert.equal(refused.status, 1);
  assert.match(lastLine(refused.stdout), /with only a docs check: /);
});

test("on GitHub Enterprise the question goes to origin's own host", t => {
  // tests/fixtures/gh-config lists ghe.example as a host gh knows.
  const f = onGitHub(t), log = join(f.dir, "args.log"); f.push("app.js"); f.say([reviewed]);
  f.git("remote", "set-url", "origin", "https://ghe.example/acme/site.git");
  f.git("config", `url.${f.origin}.insteadOf`, "https://ghe.example/acme/site.git");
  writeFileSync(join(f.dir, "bin/gh"), `#!/bin/sh\necho "$GH_HOST $*" >> "${log}"\ncat "${join(f.dir, "answer.json")}"\n`);
  const result = f.check();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const said = readFileSync(log, "utf8");
  assert.match(said, /^ghe\.example api graphql /);
  assert.match(said, / owner=acme /); assert.match(said, / name=site /);
});

test("without the gh program, the check's limit holds for the kit's own call too", async t => {
  const f = onGitHub(t); f.push("app.js");
  // Its own process: the check runs while this one waits.
  const script = `require("node:http").createServer((q, r) => { q.resume(); setTimeout(() => r.end(${JSON.stringify(JSON.stringify({ data: { repository: { object: { associatedPullRequests: { nodes: [reviewed] } } } } }))}), 1500); })
    .listen(0, "127.0.0.1", function () { console.log(this.address().port); });`;
  const server = spawn(process.execPath, ["-e", script], { stdio: ["ignore", "pipe", "inherit"] });
  t.after(() => { server.kill(); });
  const [port] = await once(server.stdout, "data");
  const rest = (seconds: string) => lastLine(f.check([], { KIT_GH: "rest", KIT_GH_API: `http://127.0.0.1:${String(port).trim()}`, GH_TOKEN: "x", KIT_RELEASE_CHECK_TIMEOUT: seconds }).stdout);
  assert.match(rest("10"), /^RESULT: ok release-check /);
  assert.match(rest("1"), /\(no answer within 1 second\): try again once GitHub answers$/);
});
