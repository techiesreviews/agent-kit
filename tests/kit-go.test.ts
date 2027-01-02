import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
// @ts-expect-error The queue has no TypeScript declarations.
import { queueFor } from "../job-queue.mjs";
import { queueHost } from "./support/queue-host.ts";
import { kitEnv } from "./support/kit-env.ts";
import { loadLimit } from "./support/machine-load.ts";

const kit = resolve("kit");
// A fake systemd-run: records its options, then runs the command after them (as --scope does, in place).
const fakeSystemdRun = `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$FAKE_SYSTEMD_LOG"
[[ \${FAKE_SYSTEMD_FAIL:-} != 1 ]] || exit 1
while (( $# )); do
  case $1 in --description|-p) shift 2 ;; --*) shift ;; *) break ;; esac
done
exec "$@"
`;
function fixture(t: TestContext, extra: NodeJS.ProcessEnv = {}) {
  const root = mkdtempSync(join(tmpdir(), "kit-go-"));
  const bin = join(root, ".bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "systemd-run"), fakeSystemdRun);
  chmodSync(join(bin, "systemd-run"), 0o755);
  const { KIT_BG_SCOPE: _scope, ...base } = kitEnv();
  const env = { ...base, KIT_ROOT: root, KIT_GO_WAIT_MS: "400", FAKE_SYSTEMD_LOG: join(root, "systemd.log"), PATH: `${bin}:${process.env.PATH}`, ...extra };
  const run = (...args: string[]) => spawnSync(kit, ["go", ...args], { cwd: root, env, encoding: "utf8" });
  t.after(() => {
    const jobs = join(root, ".scratch/kit-jobs");
    if (existsSync(jobs)) for (const name of readdirSync(jobs).filter(name => !name.startsWith("."))) spawnSync(kit, ["bg", "--stop", name], { env, encoding: "utf8" });
    rmSync(root, { recursive: true, force: true });
  });
  return { root, env, run };
}
const last = (output: ReturnType<typeof spawnSync>) => String(output.stdout).trimEnd().split("\n").at(-1)!;
// A job that prints a step, holds until a file appears, then prints its RESULT line and exits 3.
const job = (release: string) => [process.execPath, "-e",
  `console.log("slice: build ok"); const fs = require("fs"); const t = setInterval(() => { if (fs.existsSync(${JSON.stringify(release)})) { clearInterval(t); console.log("RESULT: fail job done"); process.exit(3); } }, 10);`];

test("go: starts the job in a scope, says RUNNING with exit 75 while it runs, and ends with its RESULT line and code", t => {
  const f = fixture(t);
  const release = join(f.root, "release");
  const started = f.run("slice-07", "--", ...job(release));
  assert.equal(started.status, 75, started.stdout + started.stderr);
  // On a busy machine the job may not have printed its step yet when the first wait ends: then it is "starting".
  assert.match(last(started), /^RUNNING: slice-07 \(\d+s, step (slice: build ok|starting)\)\. Run again: scripts\/agents\/kit go slice-07$/);
  let labelled = started;
  for (let i = 0; i < 40 && !last(labelled).includes("step slice:"); i++) labelled = f.run("slice-07");
  assert.match(last(labelled), /^RUNNING: slice-07 \(\d+s, step slice: build ok\)\. Run again: scripts\/agents\/kit go slice-07$/);
  const options = readFileSync(join(f.root, "systemd.log"), "utf8");
  assert.match(options, /--user --scope --quiet --collect --description kit bg slice-07 \(.*\) -p RuntimeMaxSec=21600 -p MemoryMax=\d+ -p MemorySwapMax=0 setsid nohup/);
  assert.ok(existsSync(join(f.root, ".scratch/kit-jobs/slice-07/go")), "the job is marked as a kit go job");
  // A second call with no command waits on the same job; asking to start it again does not start a second one.
  const again = f.run("slice-07", "--", ...job(release));
  assert.equal(again.status, 75, again.stdout);
  assert.match(again.stdout, /already running/);
  writeFileSync(release, "");
  let done = f.run("slice-07");
  for (let i = 0; i < 20 && done.status === 75; i++) done = f.run("slice-07");
  assert.equal(done.status, 3, done.stdout);
  assert.equal(last(done), "RESULT: fail job done");
  assert.match(done.stdout, /slice: build ok/);
  // The ended job keeps answering with its RESULT line and code.
  const after = f.run("slice-07");
  assert.equal(after.status, 3);
  assert.equal(last(after), "RESULT: fail job done");
});

test("go: a job with no RESULT line, --max, a missing job, bad usage and help", t => {
  const f = fixture(t);
  const quiet = f.run("quiet", "--max", "0", "--", "true");
  let done = quiet;
  for (let i = 0; i < 20 && done.status === 75; i++) done = f.run("quiet");
  assert.equal(done.status, 0, done.stdout);
  assert.match(last(done), /^RESULT: ok go quiet exit 0/);
  assert.doesNotMatch(readFileSync(join(f.root, "systemd.log"), "utf8"), /RuntimeMaxSec/);
  const failing = f.run("failing", "--", "false");
  done = failing;
  for (let i = 0; i < 20 && done.status === 75; i++) done = f.run("failing");
  assert.equal(done.status, 1);
  assert.match(last(done), /^RESULT: fail go failing exit 1 without a RESULT line/);
  const missing = f.run("nothing");
  assert.equal(missing.status, 1);
  assert.match(last(missing), /^RESULT: fail go nothing: no such job in .*\.scratch\/kit-jobs; start it with scripts\/agents\/kit go nothing -- <command>/);
  for (const args of [[], ["Bad"], ["x", "--max", "soon", "--", "true"], ["x", "--"], ["x", "--browser"]]) {
    const output = f.run(...args);
    assert.equal(output.status, 1, `${args}: ${output.stdout}`);
    assert.match(last(output), /^RESULT: fail go /);
  }
  const help = f.run("--help");
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Usage: kit go <job> \[--max D\] -- <command…>/);
  assert.match(help.stdout, /at most 9 minutes/);
});

test("go: a job that fails after printing an ok RESULT line still fails", t => {
  const f = fixture(t);
  let done = f.run("liar", "--", process.execPath, "-e", 'console.log("RESULT: ok all good"); process.exit(143)');
  for (let i = 0; i < 20 && done.status === 75; i++) done = f.run("liar");
  assert.equal(done.status, 143, done.stdout);
  assert.match(done.stdout, /^job: RESULT: ok all good$/m);
  assert.equal(done.stdout.match(/^RESULT: /gm)!.length, 1);
  assert.match(last(done), /^RESULT: fail go liar exit 143 after its RESULT line said ok/);
});

test("go: a job its scope's time limit stops ends with exit 143 and a fail line", t => {
  const f = fixture(t);
  // This fake systemd-run honours RuntimeMaxSec: it sends TERM to the launched session once the limit passes.
  writeFileSync(join(f.root, ".bin/systemd-run"), `#!/usr/bin/env bash
limit=''
while (( $# )); do
  case $1 in -p) [[ $2 == RuntimeMaxSec=* ]] && limit=\${2#RuntimeMaxSec=}; shift 2 ;; --description) shift 2 ;; --*) shift ;; *) break ;; esac
done
[[ -z $limit ]] || ( sleep "$limit"; kill -TERM -- "-$$" ) > /dev/null 2>&1 &
exec "$@"
`);
  const release = join(f.root, "never");
  let done = f.run("limited", "--max", "1", "--", ...job(release));
  for (let i = 0; i < 30 && done.status === 75; i++) done = f.run("limited");
  assert.equal(done.status, 143, done.stdout);
  assert.match(last(done), /^RESULT: fail go limited exit 143: the time limit \(1s\) ended this job/);
});

test("go: a job that has ended starts afresh, marked again, when given its command", t => {
  const f = fixture(t);
  let done = f.run("again", "--", "true");
  for (let i = 0; i < 20 && done.status === 75; i++) done = f.run("again");
  assert.equal(done.status, 0, done.stdout);
  const first = readFileSync(join(f.root, ".scratch/kit-jobs/again/pid"), "utf8");
  const release = join(f.root, "release");
  const restarted = f.run("again", "--", ...job(release));
  assert.equal(restarted.status, 75, restarted.stdout);
  assert.notEqual(readFileSync(join(f.root, ".scratch/kit-jobs/again/pid"), "utf8"), first);
  assert.ok(existsSync(join(f.root, ".scratch/kit-jobs/again/go")));
  writeFileSync(release, "");
});

test("go: a job kit bg started is marked when kit go waits for it; a job's own exit 75 comes out as 1", t => {
  const f = fixture(t);
  const release = join(f.root, "release");
  assert.equal(spawnSync(kit, ["bg", "plain-bg", "--", ...job(release)], { cwd: f.root, env: f.env, encoding: "utf8" }).status, 0);
  assert.ok(!existsSync(join(f.root, ".scratch/kit-jobs/plain-bg/go")));
  assert.equal(f.run("plain-bg", "--", ...job(release)).status, 75);
  assert.ok(existsSync(join(f.root, ".scratch/kit-jobs/plain-bg/go")));
  writeFileSync(release, "");
  let done = f.run("tempfail", "--", process.execPath, "-e", "process.exit(75)");
  for (let i = 0; i < 20 && /^RUNNING: /.test(last(done)); i++) done = f.run("tempfail");
  assert.equal(done.status, 1, done.stdout);
  assert.match(last(done), /^RESULT: fail go tempfail exit 75 \(the job's own code; kit go gives 1 for it\)/);
});

test("go: a job that says fail but exits 0 ends kit go with exit 1", t => {
  const f = fixture(t);
  let done = f.run("says-fail", "--", process.execPath, "-e", 'console.log("RESULT: fail it broke")');
  for (let i = 0; i < 20 && done.status === 75; i++) done = f.run("says-fail");
  assert.equal(done.status, 1, done.stdout);
  assert.equal(last(done), "RESULT: fail it broke");
});

test("go: waited for from another folder, its Run again line keeps KIT_ROOT; a time limit after a failed step names the limit", t => {
  const f = fixture(t);
  const release = join(f.root, "release");
  assert.equal(f.run("far", "--", ...job(release)).status, 75);
  const elsewhere = mkdtempSync(join(tmpdir(), "kit-go-elsewhere-"));
  t.after(() => rmSync(elsewhere, { recursive: true, force: true }));
  const far = spawnSync(kit, ["go", "far"], { cwd: elsewhere, env: f.env, encoding: "utf8" });
  assert.equal(far.status, 75, far.stdout);
  assert.match(last(far), new RegExp(`Run again: KIT_ROOT=${f.root.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")} scripts/agents/kit go far$`));
  writeFileSync(release, "");
  writeFileSync(join(f.root, ".bin/systemd-run"), `#!/usr/bin/env bash
limit=''
while (( $# )); do
  case $1 in -p) [[ $2 == RuntimeMaxSec=* ]] && limit=\${2#RuntimeMaxSec=}; shift 2 ;; --description) shift 2 ;; --*) shift ;; *) break ;; esac
done
[[ -z $limit ]] || ( sleep "$limit"; kill -TERM -- "-$$" ) > /dev/null 2>&1 &
exec "$@"
`);
  // 1 s on a quiet machine; on a busy one the job's node takes longer than that to print its step, so the limit grows
  // with the load per core (at most 4 s).
  const limit = loadLimit(1000);
  const max = Math.ceil(limit.ms / 1000);
  let done = f.run("step-failed", "--max", String(max), "--", process.execPath, "-e", 'console.log("RESULT: fail step one"); setInterval(() => {}, 1000)');
  for (let i = 0; i < 30 && done.status === 75; i++) done = f.run("step-failed");
  assert.equal(done.status, 143, `${done.stdout}${limit.note}`);
  assert.match(done.stdout, /^job: RESULT: fail step one$/m, limit.note);
  assert.match(last(done), new RegExp(`^RESULT: fail go step-failed exit 143: the time limit \\(${max}s\\) ended this job`), limit.note);
});

test("go: without a user systemd the job starts the old way with a note", t => {
  const f = fixture(t, { FAKE_SYSTEMD_FAIL: "1" });
  const output = f.run("plain", "--", "true");
  assert.match(output.stdout, /note: no user systemd; this job ends with the session/);
  let done = output;
  for (let i = 0; i < 20 && done.status === 75; i++) done = f.run("plain");
  assert.equal(done.status, 0, done.stdout);
});

test("go: a call never waits past its limit, and the limit is capped at 9 minutes", t => {
  const f = fixture(t, { KIT_GO_WAIT_MS: "200" });
  const release = join(f.root, "release");
  const before = Date.now();
  const output = f.run("held", "--", ...job(release));
  assert.equal(output.status, 75);
  assert.ok(Date.now() - before < 5000, "returned soon after its 200ms limit");
  const capped = spawnSync(kit, ["go", "--help"], { env: { ...f.env, KIT_GO_WAIT_MS: "999999999" }, encoding: "utf8" });
  assert.match(capped.stdout, /waits 9m per call/);
  writeFileSync(release, "");
});

test("go: starts and ends a job under the file lock (Windows) without ever running flock", t => {
  const f = fixture(t, { KIT_BG_LOCK: "file" });
  // A flock that says busy and leaves a trace, first on PATH (the fixture's bin folder holds the fake systemd-run).
  const flock = join(f.root, ".bin/flock");
  writeFileSync(flock, `#!/bin/sh\necho used >> "${join(f.root, "flock-used")}"\nexit 1\n`);
  chmodSync(flock, 0o755);
  const release = join(f.root, "release");
  const started = f.run("win-job", "--", ...job(release));
  assert.equal(started.status, 75, started.stdout + started.stderr);
  assert.match(last(started), /^RUNNING: win-job /);
  writeFileSync(release, "");
  let done = f.run("win-job");
  for (let i = 0; i < 20 && done.status === 75; i++) done = f.run("win-job");
  assert.equal(done.status, 3, done.stdout);
  assert.equal(last(done), "RESULT: fail job done");
  let browser = f.run("unlocked", "--browser", "--", "true");
  for (let i = 0; i < 20 && browser.status === 75; i++) browser = f.run("unlocked");
  assert.equal(browser.status, 0, browser.stdout + browser.stderr);
  assert.match(browser.stdout, /WARNING: no browser lock/);
  assert.equal(existsSync(join(f.root, "flock-used")), false, "the file lock must not run flock");
  assert.deepEqual(readdirSync(join(f.root, ".scratch/kit-jobs")).filter(name => name.endsWith(".lock")), []);
});

test("go --browser reserves an explicit npm suite and bg --list reports its live owner", t => {
  const f = fixture(t, { ASE_OWNER: "photo-lead" });
  const ready = join(f.root, "ready"), release = join(f.root, "release");
  writeFileSync(join(f.root, ".bin/npm"), `#!/bin/bash
set -eu
[[ "$*" == "run test:e2e" ]]
if flock -n -s "$XDG_STATE_HOME/agent-kit/browser-run.lock" true; then exit 1; fi
touch "${ready}"
while [[ ! -e "${release}" ]]; do sleep .05; done
echo "RESULT: ok photos"
`, { mode: 0o755 });
  const list = () => spawnSync(kit, ["bg", "--list"], { env: f.env, cwd: f.root, encoding: "utf8" }).stdout;
  try {
    const job = f.run("photos", "--browser", "--", "npm", "run", "test:e2e");
    assert.equal(job.status, 75, job.stdout + job.stderr);
    for (let i = 0; i < 20 && !existsSync(ready); i++) assert.equal(f.run("photos").status, 75);
    assert.ok(existsSync(ready));
    assert.match(list(), /^browser: photo-lead since \d\d:\d\d/m);
  } finally { writeFileSync(release, "done"); }
  let done = f.run("photos");
  for (let i = 0; i < 20 && done.status === 75; i++) done = f.run("photos");
  assert.equal(done.status, 0, done.stdout + done.stderr);
  assert.doesNotMatch(done.stdout, /no browser lock/);
  writeFileSync(join(f.env.XDG_STATE_HOME!, "agent-kit/browser-run.lock"), "999999 photo-lead\n");
  assert.doesNotMatch(list(), /^browser: photo-lead/m);
  writeFileSync(join(f.root, ".bin/kit"), `#!/bin/bash
if flock -n -s "$XDG_STATE_HOME/agent-kit/browser-run.lock" true; then exit 1; fi
`, { mode: 0o755 });
  let custom = f.run("custom", "--browser", "--", join(f.root, ".bin/kit"), "custom");
  for (let i = 0; i < 20 && custom.status === 75; i++) custom = f.run("custom");
  assert.equal(custom.status, 0, custom.stdout + custom.stderr);
});

test("only the project's browser steps take the lock, even in a wrapped kit job", t => {
  const f = fixture(t, { KIT_GO_WAIT_MS: "5000" }), commands = join(f.root, "scripts/agents/project.d");
  mkdirSync(commands, { recursive: true });
  const settings = (browser: boolean) => writeFileSync(join(commands, "../kit.json"), JSON.stringify({
    project: "demo", branches: { land: "dev" }, commands: "scripts/agents/project.d", specs: { browser },
  }));
  settings(true);
  const probe = join(commands, "specs");
  writeFileSync(probe, `#!/bin/bash
if flock -n "$XDG_STATE_HOME/agent-kit/browser-run.lock" true; then echo free; else echo held; fi
echo "RESULT: ok probe"
`, { mode: 0o755 });
  const stages = join(commands, "custom");
  writeFileSync(stages, `#!/bin/bash
probe() {
  if flock -n "$XDG_STATE_HOME/agent-kit/browser-run.lock" true; then echo "$1 free"; else echo "$1 held"; fi
}
probe lint
"${kit}" specs || exit 1
probe review
probe build
echo "RESULT: ok custom"
`, { mode: 0o755 });
  const run = (...args: string[]) => {
    const result = spawnSync(kit, args, { cwd: f.root, env: f.env, encoding: "utf8", timeout: loadLimit(10000).ms });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return result.stdout + result.stderr;
  };
  mkdirSync(join(f.env.XDG_STATE_HOME!, "agent-kit"), { recursive: true });
  assert.match(run("specs"), /^held$/m);
  const mask = readFileSync("/proc/self/status", "utf8").match(/^Cpus_allowed_list:\s*(.+)$/m)![1];
  const wrapped = run("go", "wrapped", "--", "nice", "taskset", "-c", mask, "env", "python3", "-c",
    "import os,sys; os.execv(sys.argv[1], sys.argv[1:])", kit, "custom");
  assert.match(wrapped, /^lint free\nheld\n[\s\S]*review free\nbuild free$/m);
  assert.match(wrapped, /no browser lock/i);
  const custom = run("custom");
  assert.match(custom, /no browser lock/i);
  assert.match(custom, /^lint free\nheld\n[\s\S]*review free\nbuild free$/m);
  assert.match(run("go", "own", "--", "bash", probe), /^held$/m);
  const other = join(f.root, "specs");
  writeFileSync(other, readFileSync(probe), { mode: 0o755 });
  assert.match(run("go", "other", "--", other), /^free$/m);
  const shots = join(commands, "shots.sh");
  writeFileSync(shots, readFileSync(probe), { mode: 0o755 });
  assert.match(run("go", "shots", "--", shots), /^held$/m);
  assert.match(run("go", "nested", "--", "bash", "-c", `"${kit}" specs`), /^held$/m);
  assert.match(run("go", "list", "--", probe, "--list"), /^free$/m);
  assert.match(run("go", "shell", "--", stages), /^lint free\nheld\n[\s\S]*review free\nbuild free$/m);
  assert.match(run("go", "unknown", "--", "bash", "-c", 'echo "RESULT: ok browser-test"'), /no browser lock/i);
  assert.match(run("specs", "--list"), /^free$/m);
  // On Git Bash, the shell must still launch extensionless scripts itself. Windows has no flock.
  const windows = spawnSync(kit, ["specs"], { cwd: f.root, env: { ...f.env, OSTYPE: "msys" }, encoding: "utf8" });
  assert.match(windows.stdout, /^free$/m);
  settings(false);
  assert.match(run("go", "disabled", "--", "bash", probe), /^free$/m);
  assert.match(run("go", "mock", "--", kit, "specs"), /^free$/m);
  assert.match(run("specs"), /^free$/m);
});

test("a direct project specs job says who has held the browser lock since when", t => {
  const first = fixture(t), second = fixture(t);
  Object.assign(first.env, { ASE_OWNER: "busy-lead" });
  mkdirSync(join(second.root, "scripts/agents"), { recursive: true });
  writeFileSync(join(second.root, "scripts/agents/kit.json"), JSON.stringify({ commands: "own" }));
  mkdirSync(join(second.root, "own"));
  const specs = join(second.root, "own/specs.sh");
  writeFileSync(specs, '#!/bin/sh\necho "RESULT: ok own"\n', { mode: 0o755 });
  const own = join(first.root, "own"), ready = join(first.root, "ready"), release = join(first.root, "release");
  mkdirSync(own);
  mkdirSync(join(first.root, "scripts/agents"), { recursive: true });
  writeFileSync(join(first.root, "scripts/agents/kit.json"), JSON.stringify({ commands: "own" }));
  writeFileSync(join(own, "specs"), `#!/bin/bash
touch "${ready}"
while [[ ! -e "${release}" ]]; do sleep .05; done
echo "RESULT: ok specs"
`, { mode: 0o755 });
  const done = (f: typeof first) => {
    let output = f.run("probe");
    for (let i = 0; i < 20 && output.status === 75; i++) output = f.run("probe");
    assert.equal(output.status, 0, output.stdout + output.stderr);
  };
  try {
    assert.equal(first.run("probe", "--", kit, "specs").status, 75);
    for (let i = 0; i < 20 && !existsSync(ready); i++) assert.equal(first.run("probe").status, 75);
    assert.ok(existsSync(ready));
    const waiting = second.run("probe", "--", specs);
    assert.equal(waiting.status, 75, waiting.stdout + waiting.stderr);
    const log = join(second.root, ".scratch/kit-jobs/probe/log");
    for (let i = 0; i < 20 && !readFileSync(log, "utf8").includes("waiting for"); i++)
      assert.equal(second.run("probe").status, 75);
    assert.match(readFileSync(log, "utf8"), /waiting for busy-lead's browser run since \d\d:\d\d:\d\d/);
  } finally { writeFileSync(release, ""); }
  done(first);
  done(second);
});

test("go refuses quiet measurements without a queue or with a repeated flag", t => {
  const f = fixture(t);
  Object.assign(f.env, { XDG_STATE_HOME: f.root });
  assert.equal(queueFor(f.env), null);
  const disabled = f.run("speed", "--quiet", "--", "true");
  let build = f.run("build", "--", "true");
  for (let i = 0; i < 10 && build.status === 75; i++) build = f.run("build");
  assert.equal(build.status, 0, build.stdout + build.stderr);
  assert.equal(existsSync(join(f.root, "agent-kit/queue.json")), false);
  assert.equal(disabled.status, 1);
  assert.match(disabled.stdout, /queue.*disabled/i);
  const repeated = f.run("speed", "--quiet", "--quiet", "--", "true");
  assert.equal(repeated.status, 1);
  assert.match(repeated.stdout, /unexpected --quiet/);
});

test("go accepts quiet and browser in either order and waits for a browser run", { skip: process.platform !== "linux" }, t => {
  const f = fixture(t, { KIT_BG_SCOPE: "off" });
  Object.assign(f.env, { XDG_STATE_HOME: f.root, NODE_OPTIONS: queueHost(f.root) });
  mkdirSync(join(f.root, "agent-kit"));
  writeFileSync(join(f.root, "agent-kit/queue.enabled"), "");
  assert.equal(f.run("active", "--browser", "--", "sleep", "30").status, 75);
  for (const flags of [["--quiet", "--browser"], ["--browser", "--quiet"]]) {
    const result = f.run("speed", ...flags, "--", "true");
    assert.equal(result.status, 75, result.stdout + result.stderr);
    const list = spawnSync(kit, ["bg", "--list"], { cwd: f.root, env: f.env, encoding: "utf8" });
    assert.match(list.stdout, /queue: waiting .*speed.*quiet, browser.*active/);
    const stop = spawnSync(kit, ["bg", "--stop", "speed"], { cwd: f.root, env: f.env, encoding: "utf8" });
    assert.equal(stop.status, 0, stop.stdout + stop.stderr);
  }
});
