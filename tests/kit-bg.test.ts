import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import test, { type TestContext } from "node:test";
import { queueHost } from "./support/queue-host.ts";
import { kitEnv } from "./support/kit-env.ts";

const kit = resolve("kit");
const script = resolve("kit.d/bg");
function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "kit-bg-"));
  // The scope start has its own tests below, with a fake systemd-run; the rest run the plain way on any machine.
  const env: NodeJS.ProcessEnv = { ...kitEnv(), KIT_ROOT: root, KIT_WAIT_POLL_MS: "10", KIT_BG_SCOPE: "off" };
  const run = (...args: string[]) => spawnSync(kit, ["bg", ...args], { env, encoding: "utf8" });
  t.after(() => {
    const jobs = join(root, ".scratch/kit-jobs");
    if (existsSync(jobs)) for (const name of readdirSync(jobs).filter(name => !name.startsWith("."))) run("--stop", name);
    rmSync(root, { recursive: true, force: true });
  });
  return { root, env, run, directory: (name: string) => join(root, ".scratch/kit-jobs", name) };
}
async function until(condition: () => boolean) {
  const deadline = Date.now() + 5000;
  while (!condition()) {
    assert.ok(Date.now() < deadline, "condition timed out");
    await delay(10);
  }
}
function live(pid: number) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return !["Z", "X"].includes(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0]);
  } catch { return false; }
}
function ok(output: ReturnType<typeof spawnSync>) {
  assert.equal(output.status, 0, String(output.stderr) + String(output.stdout));
  assert.match(String(output.stdout).trimEnd().split("\n").at(-1)!, /^RESULT: ok bg /);
}
const held = 'const fs = require("fs"); const timer = setInterval(() => { if (fs.existsSync(process.argv[1])) { clearInterval(timer); process.exit(0); } }, 10);';

test("bg help, discovery, invalid usage and empty list", t => {
  const f = fixture(t);
  assert.equal(readFileSync(script, "utf8").split("\n")[1], "// kit: start, list or stop detached jobs by name");
  const help = f.run("--help");
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Usage: kit bg/);
  assert.doesNotMatch(help.stdout, /RESULT:/);
  assert.match(spawnSync(kit, ["--help"], { env: kitEnv(), encoding: "utf8" }).stdout, /bg\s+start, list or stop detached jobs by name/);
  ok(f.run("--list"));
  for (const args of [[], ["../escape", "--", "true"], ["Upper", "--", "true"], ["-bad", "--", "true"], ["ok", "--"], ["ok", "true"], ["--stop"], ["--list", "extra"], ["ok", "--cwd", "/missing/cwd", "--", "true"]]) {
    const output = f.run(...args);
    assert.equal(output.status, 1, output.stdout);
    assert.match(output.stdout, /RESULT: fail /);
  }
});

test("bg records metadata, isolates the process group, redirects stdin, and preserves argv and cwd", async t => {
  const f = fixture(t);
  const cwd = join(f.root, "cwd with 'quotes' and $dollar");
  mkdirSync(cwd);
  const ready = join(f.root, "ready");
  const release = join(f.root, "release");
  const argument = "spaces 'quotes' $dollar `tick`";
  const code = `const fs = require('fs'); console.log('stdout', process.argv[2]); console.error('stderr'); fs.writeFileSync(process.argv[1], JSON.stringify({pid:process.pid, cwd:process.cwd(), stdin:fs.readlinkSync('/proc/self/fd/0')})); const timer = setInterval(() => { if (fs.existsSync(process.argv[3])) clearInterval(timer); }, 10);`;
  const output = f.run("record-1", "--cwd", cwd, "--", process.execPath, "-e", code, ready, argument, release);
  ok(output);
  await until(() => existsSync(ready));
  const dir = f.directory("record-1");
  for (const name of ["pid", "pgid", "command", "cwd", "started", "log"]) assert.ok(existsSync(join(dir, name)), name);
  const pid = Number(readFileSync(join(dir, "pid"), "utf8"));
  assert.equal(readFileSync(join(dir, "pgid"), "utf8").trim(), String(pid));
  const fields = readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1].split(" ");
  assert.equal(fields[2], String(pid));
  assert.equal(fields[3], String(pid));
  const info: { pid: number; cwd: string; stdin: string } = JSON.parse(readFileSync(ready, "utf8"));
  assert.equal(info.cwd, cwd);
  assert.equal(info.stdin, "/dev/null");
  assert.equal(readlinkSync(`/proc/${info.pid}/fd/0`), "/dev/null");
  assert.equal(readFileSync(join(dir, "cwd"), "utf8"), `${cwd}\n`);
  assert.match(readFileSync(join(dir, "started"), "utf8"), /^\d{4}-\d\d-\d\dT.*Z\n$/);
  assert.match(readFileSync(join(dir, "command"), "utf8"), /spaces/);
  const log = readFileSync(join(dir, "log"), "utf8");
  assert.ok(log.includes(`stdout ${argument}`));
  assert.ok(log.includes("stderr"));
  assert.match(output.stdout, new RegExp(`RESULT: ok bg record-1 pid ${pid}\\n$`));
  const duplicate = f.run("record-1", "--", "false");
  assert.equal(duplicate.status, 1);
  assert.match(duplicate.stdout, /already running/);
  assert.equal(readFileSync(join(dir, "log"), "utf8"), log);
  writeFileSync(release, "");
  await until(() => existsSync(join(dir, "exit")) && !live(pid));
  assert.equal(readFileSync(join(dir, "exit"), "utf8"), "0\n");
  assert.match(readFileSync(join(dir, "ended"), "utf8"), /Z\n$/);
  writeFileSync(join(dir, "obsolete"), "old record");
  ok(f.run("record-1", "--", "true"));
  assert.equal(existsSync(join(dir, "obsolete")), false);
});

test("bg stop holds the browser through shutdown and hands it to the waiting job", async t => {
  const f = fixture(t);
  const go = (name: string, program: string) => spawnSync(kit,
    ["go", name, "--browser", "--", process.execPath, "-e", program], {
      env: { ...f.env, KIT_GO_WAIT_MS: "100", ASE_OWNER: name }, encoding: "utf8",
    });
  const log = (name: string) => readFileSync(join(f.directory(name), "log"), "utf8");
  const closed = join(f.root, "closed");
  const first = go("photos", `
    // Both the group and the browser wrapper can send TERM. Keep the listener installed through shutdown.
    let closing = false;
    process.on("SIGTERM", () => {
      if (closing) return;
      closing = true;
      setTimeout(() => { require("fs").writeFileSync(${JSON.stringify(closed)}, "yes"); process.exit(); }, 600);
    });
    console.log("ready"); setInterval(() => {}, 1000);`);
  assert.equal(first.status, 75, first.stdout);
  await until(() => log("photos").includes("ready"));
  const second = go("next", `console.log(require("fs").existsSync(${JSON.stringify(closed)}) ? "handed over" : "overlap")`);
  assert.equal(second.status, 75, second.stdout);
  await until(() => log("next").includes("waiting for"));
  assert.match(f.run("--list").stdout, /^browser: photos since /m);
  ok(f.run("--stop", "photos"));
  await until(() => existsSync(join(f.directory("next"), "exit")));
  assert.match(log("next"), /handed over/);
  assert.doesNotMatch(f.run("--list").stdout, /^browser:/m);
  assert.equal(spawnSync("flock", ["-n", join(f.env.XDG_STATE_HOME!, "agent-kit/browser-run.lock"), "true"]).status, 0);
});

test("bg list distinguishes running, exit N, and died", async t => {
  const f = fixture(t);
  ok(f.run("running", "--", process.execPath, "-e", held, join(f.root, "release")));
  ok(f.run("finished", "--", "/bin/sh", "-c", "exit 3"));
  ok(f.run("died", "--", process.execPath, "-e", held, join(f.root, "release")));
  const dead = Number(readFileSync(join(f.directory("died"), "pid"), "utf8"));
  process.kill(-dead, "SIGKILL");
  await until(() => !live(dead) && existsSync(join(f.directory("finished"), "exit")));
  const output = f.run("--list");
  ok(output);
  for (const [name, state] of [["running", "running"], ["finished", "exit 3"], ["died", "died"]])
    assert.ok(output.stdout.includes(`${name}\t${state}\t`), output.stdout);
  assert.match(output.stdout, /\t\d+s\t.*\/log/);
});

test("bg stop escalates for a TERM-resistant descendant and preserves a sibling", async t => {
  const f = fixture(t);
  const sibling = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  t.after(() => sibling.kill("SIGKILL"));
  const ready = join(f.root, "descendant");
  const leaf = 'process.on("SIGTERM", () => {}); require("fs").writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1000);';
  const parent = `require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(leaf)}, process.argv[1]], {stdio:'ignore'}); setInterval(() => {}, 1000);`;
  ok(f.run("stop", "--", process.execPath, "-e", parent, ready));
  await until(() => existsSync(ready));
  const descendant = Number(readFileSync(ready, "utf8"));
  t.after(() => { if (live(descendant)) process.kill(descendant, "SIGKILL"); });
  const pid = Number(readFileSync(join(f.directory("stop"), "pid"), "utf8"));
  const output = f.run("--stop", "stop");
  ok(output);
  assert.match(output.stdout, /SIGTERM, SIGKILL/);
  await until(() => !live(pid) && !live(descendant));
  assert.ok(live(sibling.pid!));
  ok(f.run("--stop", "stop"));
});

test("bg keeps a stopping group's identity through grace and an interrupted stop", async t => {
  const f = fixture(t);
  const sibling = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  t.after(() => sibling.kill("SIGKILL"));
  const ready = join(f.root, "descendant");
  const term = join(f.root, "term");
  const leaf = 'const fs = require("fs"); process.on("SIGTERM", () => fs.writeFileSync(process.argv[2], "term")); fs.writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1000);';
  const parent = `require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(leaf)}, ...process.argv.slice(1)], {stdio:'ignore'}); setInterval(() => {}, 1000);`;
  ok(f.run("stopping", "--", process.execPath, "-e", parent, ready, term));
  await until(() => existsSync(ready));
  const descendant = Number(readFileSync(ready, "utf8"));
  t.after(() => { if (live(descendant)) process.kill(descendant, "SIGKILL"); });
  const directory = f.directory("stopping");
  const identity = readFileSync(join(directory, "identity"), "utf8");
  // Pause the actual stop worker after TERM is observed, so the inspection
  // cannot race its 2s escalation deadline on a busy test machine.
  const stopper = spawn(process.execPath, [script, "--stop", "stopping"], { env: f.env, stdio: "ignore" });
  t.after(() => stopper.kill("SIGKILL"));
  const stopped = once(stopper, "exit");
  await until(() => existsSync(term));
  assert.ok(stopper.kill("SIGSTOP"));
  const waiting = spawnSync(kit, ["wait", "job", "stopping", "--timeout", "0.1s"], { env: f.env, encoding: "utf8" });
  assert.equal(waiting.status, 124, waiting.stderr + waiting.stdout);
  assert.match(waiting.stdout, /still running/);
  assert.match(f.run("--list").stdout, /stopping\trunning\t/);
  for (const record of ["ended", "exit"]) assert.equal(existsSync(join(directory, record)), false, record);
  const duplicate = f.run("stopping", "--", "false");
  assert.equal(duplicate.status, 1, duplicate.stdout);
  assert.match(duplicate.stdout, /busy|already running/);
  assert.equal(readFileSync(join(directory, "identity"), "utf8"), identity);
  stopper.kill("SIGKILL");
  await stopped;
  const lock = join(f.root, ".scratch/kit-jobs/.stopping.lock");
  await until(() => spawnSync("flock", ["--nonblock", lock, "true"]).status === 0);
  assert.ok(live(descendant));
  const replacement = f.run("stopping", "--", "false");
  assert.equal(replacement.status, 1, replacement.stdout);
  assert.match(replacement.stdout, /already running/);
  assert.equal(readFileSync(join(directory, "identity"), "utf8"), identity);
  const output = f.run("--stop", "stopping");
  ok(output);
  assert.match(output.stdout, /SIGTERM, SIGKILL/);
  await until(() => !live(descendant));
  assert.ok(live(sibling.pid!));
});

test("bg publishes terminal records only after the group finishes if its supervisor dies", async t => {
  const f = fixture(t);
  const ready = join(f.root, "command");
  const release = join(f.root, "release");
  const command = `require('fs').writeFileSync(process.argv[2], String(process.pid)); ${held}`;
  ok(f.run("completion", "--", process.execPath, "-e", command, release, ready));
  await until(() => existsSync(ready));
  const pid = Number(readFileSync(ready, "utf8"));
  t.after(() => { if (live(pid)) process.kill(pid, "SIGKILL"); });
  const directory = f.directory("completion");
  const pins: { members: { pid: number }[] } = JSON.parse(readFileSync(join(directory, "members"), "utf8"));
  const supervisor = pins.members[0].pid;
  process.kill(supervisor, "SIGKILL");
  await until(() => !live(supervisor));
  const waiting = spawnSync(kit, ["wait", "job", "completion", "--timeout", "0.1s"], { env: f.env, encoding: "utf8" });
  assert.equal(waiting.status, 124, waiting.stderr + waiting.stdout);
  for (const record of ["ended", "exit"]) assert.equal(existsSync(join(directory, record)), false, record);
  writeFileSync(release, "");
  const finished = spawnSync(kit, ["wait", "job", "completion", "--timeout", "5s"], { env: f.env, encoding: "utf8" });
  assert.equal(finished.status, 137, finished.stderr + finished.stdout);
  assert.equal(live(pid), false);
  assert.equal(readFileSync(join(directory, "exit"), "utf8"), "137\n");
  assert.match(readFileSync(join(directory, "ended"), "utf8"), /Z\n$/);
});

test("bg survives its launching shell exiting and a simulated restart", async t => {
  const f = fixture(t);
  const output = spawnSync("/bin/bash", ["-c", '"$1" bg survivor -- "$2" -e "$3" "$4"; exit $?', "parent", kit, process.execPath, held, join(f.root, "release")], { env: f.env, encoding: "utf8" });
  ok(output);
  const pid = Number(readFileSync(join(f.directory("survivor"), "pid"), "utf8"));
  assert.ok(live(pid));
  assert.match(f.run("--list").stdout, /survivor\trunning/);
  writeFileSync(join(f.root, "release"), "");
  const waited = spawnSync(kit, ["wait", "job", "survivor", "--timeout", "5s"], { env: f.env, encoding: "utf8" });
  assert.equal(waited.status, 0, waited.stdout + waited.stderr);
});

test("bg retains surviving descendants after only the wrapper is killed", async t => {
  const f = fixture(t);
  const sibling = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  t.after(() => sibling.kill("SIGKILL"));
  const ready = join(f.root, "descendant");
  const leaf = 'process.on("SIGTERM", () => {}); require("fs").writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1000);';
  // Let the command itself exit too: only its orphaned descendant remains as useful work.
  const parent = `const fs = require('fs'); fs.writeFileSync(process.argv[1] + '.parent', String(process.pid)); const child = require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(leaf)}, process.argv[1]], {stdio:'ignore'}); child.unref(); const timer = setInterval(() => { if (fs.existsSync(process.argv[1] + '.release')) clearInterval(timer); }, 10);`;
  ok(f.run("orphan", "--", process.execPath, "-e", parent, ready));
  await until(() => existsSync(ready));
  const descendant = Number(readFileSync(ready, "utf8"));
  const command = Number(readFileSync(`${ready}.parent`, "utf8"));
  t.after(() => { if (live(command)) process.kill(command, "SIGKILL"); });
  t.after(() => { if (live(descendant)) process.kill(descendant, "SIGKILL"); });
  const directory = f.directory("orphan");
  const pid = Number(readFileSync(join(directory, "pid"), "utf8"));
  process.kill(pid, "SIGKILL");
  await until(() => !live(pid));
  assert.ok(live(descendant));
  writeFileSync(`${ready}.release`, "");
  await until(() => !live(command));
  const duplicate = f.run("orphan", "--", "false");
  assert.equal(duplicate.status, 1, duplicate.stdout);
  assert.match(duplicate.stdout, /already running/);
  assert.equal(Number(readFileSync(join(directory, "pid"), "utf8")), pid);
  assert.match(f.run("--list").stdout, /orphan\trunning\t/);
  const waiting = spawnSync(kit, ["wait", "job", "orphan", "--timeout", "0.1s"], { env: f.env, encoding: "utf8" });
  assert.equal(waiting.status, 124, waiting.stderr + waiting.stdout);
  assert.match(waiting.stdout, /still running/);
  const stopped = f.run("--stop", "orphan");
  ok(stopped);
  assert.match(stopped.stdout, /SIGTERM, SIGKILL/);
  await until(() => !live(descendant));
  assert.ok(live(sibling.pid!));
  const ended = spawnSync(kit, ["wait", "job", "orphan", "--timeout", "1s"], { env: f.env, encoding: "utf8" });
  assert.equal(ended.status, 1, ended.stderr + ended.stdout);
  assert.match(ended.stdout, /died without exit status/);
  ok(f.run("orphan", "--", "true"));
});

for (const phase of ["reservation", "spawn"]) test(`bg recovers an interrupted ${phase} before pid publication under its lock`, async t => {
  const f = fixture(t);
  const ready = join(f.root, "reserved");
  const preload = join(f.root, "interrupt.mjs");
  writeFileSync(preload, `import fs from 'node:fs';
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
const open = fs.openSync;
fs.openSync = function(path, ...args) {
  const fd = open.call(this, path, ...args);
  if (process.env.KIT_TEST_PHASE === 'reservation' && String(path).endsWith('/reserved/log')) {
    fs.writeFileSync(process.env.KIT_TEST_READY, 'ready');
    process.kill(process.pid, 'SIGSTOP');
  }
  return fd;
};
const spawn = cp.spawn;
cp.spawn = function(command, ...args) {
  const child = spawn.call(this, command, ...args);
  if (process.env.KIT_TEST_PHASE === 'spawn' && command === 'setsid') {
    fs.writeFileSync(process.env.KIT_TEST_READY, String(child.pid));
    process.kill(process.pid, 'SIGSTOP');
  }
  return child;
};
syncBuiltinESMExports();
`);
  const ran = join(f.root, "must-not-run");
  const launcher = spawn(process.execPath, ["--import", pathToFileURL(preload).href, script, "reserved", "--", process.execPath, "-e", "require('fs').writeFileSync(process.argv[1], 'ran');", ran], {
    env: { ...f.env, KIT_TEST_READY: ready, KIT_TEST_PHASE: phase }, stdio: "ignore",
  });
  t.after(() => launcher.kill("SIGKILL"));
  const exited = once(launcher, "exit");
  await until(() => existsSync(ready));
  assert.equal(existsSync(join(f.directory("reserved"), "pid")), false);
  launcher.kill("SIGKILL");
  await exited;
  const lock = join(f.root, ".scratch/kit-jobs/.reserved.lock");
  await until(() => spawnSync("flock", ["--nonblock", lock, "true"]).status === 0);
  if (phase === "spawn") await until(() => !live(Number(readFileSync(ready, "utf8"))));
  assert.equal(existsSync(ran), false, "an unrecorded child must not run after its launcher dies");
  ok(f.run("reserved", "--", "true"));
});

test("bg concurrent starts reserve a name once", async t => {
  const f = fixture(t);
  const launch = () => new Promise<number | null>((resolve, reject) => {
    const child = spawn(kit, ["bg", "race", "--", process.execPath, "-e", held, join(f.root, "release")], { env: f.env, stdio: "ignore" });
    child.on("error", reject).on("close", resolve);
  });
  assert.deepEqual((await Promise.all([launch(), launch()])).sort(), [0, 1]);
});

// A flock that always says busy and leaves a trace: a start under the file lock must never run it.
function fakeFlock(f: ReturnType<typeof fixture>) {
  const bin = join(f.root, ".fake-bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "flock"), `#!/bin/sh\necho used >> "${join(f.root, "flock-used")}"\nexit 1\n`);
  chmodSync(join(bin, "flock"), 0o755);
  return { used: join(f.root, "flock-used"), env: { ...f.env, KIT_BG_LOCK: "file", PATH: `${bin}:${process.env.PATH}` } };
}
const locks = (f: ReturnType<typeof fixture>) => readdirSync(join(f.root, ".scratch/kit-jobs")).filter(name => name.endsWith(".lock"));

test("bg starts and stops a job under the file lock (Windows) with no flock, and flock stays the lock on Linux", t => {
  const f = fixture(t);
  const flock = fakeFlock(f);
  const run = (...args: string[]) => spawnSync(kit, ["bg", ...args], { env: flock.env, encoding: "utf8" });
  const release = join(f.root, "release");
  const started = run("win", "--", process.execPath, "-e", held, release);
  assert.equal(started.status, 0, started.stderr + started.stdout);
  assert.match(started.stdout, /RESULT: ok bg win pid \d+/);
  assert.equal(existsSync(flock.used), false, "the file lock must not run flock");
  assert.deepEqual(locks(f), [], "nothing is left held between runs");
  const again = run("win", "--", process.execPath, "-e", held, release);
  assert.equal(again.status, 1);
  assert.match(again.stdout, /bg win already running/);
  const stopped = run("--stop", "win");
  assert.equal(stopped.status, 0, stopped.stderr + stopped.stdout);
  assert.match(stopped.stdout, /RESULT: ok bg stop win/);
  assert.deepEqual(locks(f), []);
  // The default on Linux is unchanged: the same fake, as flock, makes a start fail as busy.
  const busy = spawnSync(kit, ["bg", "other", "--", "true"], { env: { ...flock.env, KIT_BG_LOCK: "" }, encoding: "utf8" });
  assert.equal(busy.status, 1);
  assert.match(busy.stdout, /bg other is busy/);
  assert.ok(existsSync(flock.used));
});

test("bg takes over the file lock a killed launcher left, and refuses one a live launcher holds", t => {
  const f = fixture(t);
  const flock = fakeFlock(f);
  const run = (...args: string[]) => spawnSync(kit, ["bg", ...args], { env: flock.env, encoding: "utf8" });
  mkdirSync(join(f.root, ".scratch/kit-jobs"), { recursive: true });
  const lock = join(f.root, ".scratch/kit-jobs/.dead.lock");
  const gone = spawnSync(process.execPath, ["-e", ""]).pid;
  writeFileSync(lock, `${gone} left-behind\n`);
  const stopped = run("--stop", "dead");
  // The lock was taken over (not busy); with no job of that name the stop fails on the missing records instead.
  assert.doesNotMatch(stopped.stdout, /is busy/);
  assert.equal(stopped.status, 1);
  assert.match(stopped.stdout, /RESULT: fail missing or invalid job records/);
  assert.deepEqual(locks(f), []);
  writeFileSync(lock, `${process.pid} held-now\n`);
  const refused = run("dead", "--", "true");
  assert.equal(refused.status, 1);
  assert.match(refused.stdout, /bg dead is busy; retry after its current operation/);
  assert.equal(readFileSync(lock, "utf8"), `${process.pid} held-now\n`);
});

test("bg concurrent starts reserve a name once under the file lock", async t => {
  const f = fixture(t);
  const env = { ...f.env, KIT_BG_LOCK: "file" };
  const launch = () => new Promise<number | null>((resolve, reject) => {
    const child = spawn(kit, ["bg", "race", "--", process.execPath, "-e", held, join(f.root, "release")], { env, stdio: "ignore" });
    child.on("error", reject).on("close", resolve);
  });
  assert.deepEqual((await Promise.all([launch(), launch()])).sort(), [0, 1]);
});

for (const kind of ["--wrapper", "--command"]) test(`bg ${kind} cancels a launch handoff interrupted by TERM`, async t => {
  const f = fixture(t);
  const ready = join(f.root, "ready");
  const term = join(f.root, "term");
  const ran = join(f.root, "must-not-run");
  const preload = join(f.root, "handoff.mjs");
  writeFileSync(preload, `
import process from "node:process";
import fs from "node:fs";
const on = process.on;
process.on = function (name, listener) {
  const result = on.call(this, name, listener);
  if (name === "SIGTERM") {
    on.call(this, name, () => fs.writeFileSync(${JSON.stringify(term)}, ""));
    fs.writeFileSync(${JSON.stringify(ready)}, "");
  }
  return result;
};
`);
  const wrapper = spawn(process.execPath, ["--import", pathToFileURL(preload).href, script, kind, f.directory("cancelled"), f.root,
    process.execPath, "-e", "require('fs').writeFileSync(process.argv[1], 'ran');", ran], { env: f.env, stdio: ["ignore", "ignore", "ignore", "pipe"] });
  t.after(() => wrapper.kill("SIGKILL"));
  const exited = once(wrapper, "exit");
  await until(() => existsSync(ready));
  assert.ok(wrapper.kill("SIGTERM"));
  await until(() => existsSync(term));
  const gate = wrapper.stdio[3];
  assert.ok(gate && "end" in gate);
  gate.end("launch\n");
  assert.deepEqual(await exited, [143, null]);
  assert.equal(existsSync(ran), false);
  assert.equal(existsSync(f.directory("cancelled")), false);
});

test("bg stop refuses invalid process identities without signalling another group", async t => {
  const f = fixture(t);
  ok(f.run("identity", "--", process.execPath, "-e", held, join(f.root, "release")));
  const dir = f.directory("identity");
  const file = join(dir, "identity");
  const original = readFileSync(file, "utf8");
  const fields = original.trim().split(" ");
  fields[21] = "0"; // Linux starttime, preserving valid pgid/session records.
  writeFileSync(file, fields.join(" "));
  try {
    assert.match(f.run("--stop", "identity").stdout, /not running/);
    assert.ok(live(Number(readFileSync(join(dir, "pid"), "utf8"))));
  } finally { writeFileSync(file, original); }
});

// A fake systemd-run: records its options, then runs the command after them in place, as --scope does.
function fakeSystemd(t: TestContext, fail: boolean | "memory" = false) {
  const f = fixture(t);
  const bin = join(f.root, ".bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "systemd-run"), `#!/usr/bin/env bash
printf '%s\\n' "$*" >> ${JSON.stringify(join(f.root, "systemd.log"))}
${fail === true ? "exit 1" : fail === "memory" ? '[[ " $* " == *" -p MemoryMax="* ]] && exit 1' : ""}
while (( $# )); do case $1 in --description|-p) shift 2 ;; --*) shift ;; *) break ;; esac; done
exec "$@"
`);
  chmodSync(join(bin, "systemd-run"), 0o755);
  const { KIT_BG_SCOPE: _off, ...env } = f.env;
  Object.assign(f.env, { ...env, PATH: `${bin}:${process.env.PATH}` });
  delete f.env.KIT_BG_SCOPE;
  return { ...f, log: () => readFileSync(join(f.root, "systemd.log"), "utf8") };
}

test("bg starts its launcher in a user systemd scope with a description and the time limit", async t => {
  const f = fakeSystemd(t);
  const done = join(f.root, "done");
  ok(f.run("scoped", "--", process.execPath, "-e", `require("fs").writeFileSync(${JSON.stringify(done)}, "")`));
  await until(() => existsSync(done));
  const line = f.log().split("\n").find(entry => entry.includes("setsid"))!;
  assert.match(line, new RegExp(`^--user --scope --quiet --collect --description kit bg scoped \\(${f.root.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}\\) -p RuntimeMaxSec=21600 -p MemoryMax=15032385536 -p MemorySwapMax=0 setsid nohup `));
  ok(f.run("hours", "--max", "2h", "--", "true"));
  assert.match(f.log(), /RuntimeMaxSec=7200 -p MemoryMax=\d+ -p MemorySwapMax=0 setsid/);
  ok(f.run("forever", "--max", "0", "--", "true"));
  assert.match(f.log().trimEnd().split("\n").at(-1)!, /--description kit bg forever \(.*\) -p MemoryMax=\d+ -p MemorySwapMax=0 setsid nohup /);
  const bad = f.run("bad", "--max", "soon", "--", "true");
  assert.equal(bad.status, 1);
  assert.match(bad.stdout, /RESULT: fail invalid --max: soon/);
});

test("bg caps each job's memory: KIT_BG_MEMORY_MAX sets the cap, 0 or off drops it, a bad value starts nothing", async t => {
  const f = fakeSystemd(t);
  f.env.KIT_BG_MEMORY_MAX = "512M";
  ok(f.run("small", "--", "true"));
  assert.match(f.log().trimEnd().split("\n").at(-1)!, / -p MemoryMax=536870912 -p MemorySwapMax=0 setsid nohup /);
  f.env.KIT_BG_MEMORY_MAX = "off";
  ok(f.run("uncapped", "--", "true"));
  assert.doesNotMatch(f.log().trimEnd().split("\n").at(-1)!, /Memory/);
  f.env.KIT_BG_MEMORY_MAX = "lots";
  const bad = f.run("bad-memory", "--", "true");
  assert.equal(bad.status, 1);
  assert.match(bad.stdout, /RESULT: fail invalid KIT_BG_MEMORY_MAX: lots/);
  assert.equal(existsSync(join(f.root, ".scratch", "kit-jobs", "bad-memory", "command")), false);
  // A bare number is bytes, as in systemd; suffixes ignore case; spaces around the value are dropped.
  for (const [value, max] of [["1073741824", "1073741824"], ["512m", "536870912"], [" 2G ", "2147483648"]]) {
    f.env.KIT_BG_MEMORY_MAX = value;
    ok(f.run("sized", "--", "true"));
    assert.match(f.log().trimEnd().split("\n").at(-1)!, new RegExp(` -p MemoryMax=${max} -p MemorySwapMax=0 setsid nohup `), value);
  }
  f.env.KIT_BG_MEMORY_MAX = "";
  ok(f.run("empty", "--", "true"));
  assert.match(f.log().trimEnd().split("\n").at(-1)!, / -p MemoryMax=15032385536 /);
  for (const value of ["1", "99999999999999999999G"]) {
    f.env.KIT_BG_MEMORY_MAX = value;
    assert.match(f.run("silly", "--", "true").stdout, /RESULT: fail invalid KIT_BG_MEMORY_MAX: \d+G? \(use /, value);
  }
  f.env.KIT_BG_MEMORY_MAX = "0K";
  ok(f.run("zero", "--", "true"));
  assert.doesNotMatch(f.log().trimEnd().split("\n").at(-1)!, /Memory/);
  // A bad value over a finished job of the same name keeps that job's record and log.
  await until(() => existsSync(join(f.directory("small"), "exit")));
  f.env.KIT_BG_MEMORY_MAX = "lots";
  assert.equal(f.run("small", "--", "true").status, 1);
  assert.ok(existsSync(join(f.directory("small"), "command")) && existsSync(join(f.directory("small"), "log")));
  // It fails where no scope would apply it too, so a typo never goes unseen.
  f.env.KIT_BG_SCOPE = "off";
  assert.match(f.run("unscoped", "--", "true").stdout, /RESULT: fail invalid KIT_BG_MEMORY_MAX: lots/);
});

test("bg's log says when the memory cap stopped a job, and only then", async t => {
  const f = fakeSystemd(t);
  const events = join(f.root, "memory.events");
  f.env.KIT_BG_MEMORY_EVENTS = events;
  for (const [name, kills, command, stopped] of [["within", 0, "false", false], ["over", 1, "false", true], ["survived", 1, "true", false]] as const) {
    writeFileSync(events, `oom 0\noom_kill ${kills}\n`);
    ok(f.run(name, "--", command));
    await until(() => existsSync(join(f.directory(name), "exit")));
    const log = readFileSync(join(f.directory(name), "log"), "utf8");
    assert.equal(/^kit bg: the memory cap stopped this job; .*KIT_BG_MEMORY_MAX/m.test(log), stopped, log);
  }
});

test("bg starts the scope without the cap, and says so, when systemd refuses the memory options", async t => {
  const f = fakeSystemd(t, "memory");
  const output = f.run("refused", "--", "true");
  ok(output);
  assert.match(output.stdout, /^note: systemd refused the memory cap; this job has none$/m);
  const line = f.log().trimEnd().split("\n").at(-1)!;
  assert.match(line, / -p RuntimeMaxSec=21600 setsid nohup /);
  assert.doesNotMatch(line, /Memory/);
  assert.ok(existsSync(join(f.directory("refused"), "scope")));
});

test("bg without a user systemd starts the old way and says the job ends with the session", async t => {
  const f = fakeSystemd(t, true);
  const done = join(f.root, "done");
  const output = f.run("plain", "--", process.execPath, "-e", `require("fs").writeFileSync(${JSON.stringify(done)}, "")`);
  ok(output);
  assert.match(output.stdout, /^note: no user systemd; this job ends with the session\. It has no memory cap$/m);
  await until(() => existsSync(done));
  assert.doesNotMatch(f.log(), /setsid/);
});

test("bg names the time limit only when its scope set one, never for a job stopped by hand", async t => {
  const f = fixture(t);
  const held = join(f.root, "never");
  ok(f.run("by-hand", "--max", "1", "--", process.execPath, "-e", `const fs = require("fs"); setInterval(() => { if (fs.existsSync(${JSON.stringify(held)})) process.exit(0); }, 10);`));
  await delay(1200);
  ok(f.run("--stop", "by-hand"));
  await until(() => existsSync(join(f.directory("by-hand"), "exit")));
  assert.doesNotMatch(readFileSync(join(f.directory("by-hand"), "log"), "utf8"), /time limit/);
});

test("a wrapper that misses the launch deadline cannot start work later", async t => {
  const f = fixture(t);
  const ran = join(f.root, "late-work");
  const bin = join(f.root, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "setsid"), '#!/bin/sh\nsleep 5.5\nexec /usr/bin/setsid "$@"\n', { mode: 0o755 });
  f.env.PATH = bin + ":" + f.env.PATH;
  const result = f.run("late", "--", "touch", ran);
  assert.match(result.stdout, /wrapper failed to start/);
  const launch = JSON.parse(readFileSync(join(f.directory("late"), "launch"), "utf8"));
  await until(() => !live(launch.pid));
  assert.equal(existsSync(ran), false);
});

function queueFixture(t: TestContext) {
  const f = fixture(t);
  Object.assign(f.env, { XDG_STATE_HOME: f.root, NODE_OPTIONS: queueHost(f.root) });
  mkdirSync(join(f.root, "agent-kit"));
  writeFileSync(join(f.root, "agent-kit/queue.enabled"), "");
  return f;
}

test("bg still lists jobs when the queue cannot read pressure", { skip: process.platform !== "linux" }, t => {
  const f = queueFixture(t);
  writeFileSync(join(f.root, "room.mjs"), `
    const previous = fs.readFileSync;
    fs.readFileSync = function(path, ...args) {
      if (path === "/proc/pressure/memory") throw new Error("no pressure reading");
      return previous(path, ...args);
    };
    syncBuiltinESMExports();
  `, { flag: "a" });
  const result = f.run("--list");
  ok(result);
  assert.match(result.stdout, /queue: cannot measure room: no pressure reading/);
});

test("bg --cwd keeps Kit's project and reserves the destination for other commands", { skip: process.platform !== "linux" }, async t => {
  const f = queueFixture(t);
  const target = mkdtempSync(join(tmpdir(), "kit-bg-project-"));
  t.after(() => rmSync(target, { recursive: true, force: true }));
  mkdirSync(join(target, "scripts/agents"), { recursive: true });
  writeFileSync(join(target, "scripts/agents/kit.json"), JSON.stringify({ project: "destination", branches: { land: "preview" } }));
  mkdirSync(join(f.root, "scripts/agents"), { recursive: true });
  writeFileSync(join(f.root, "scripts/agents/kit.json"), JSON.stringify({ project: "caller", branches: { land: "dev" } }));
  const pr = join(target, "pr");
  writeFileSync(pr, '#!/bin/sh\n# kit: check a project\ncat "$XDG_STATE_HOME/agent-kit/queue.json" > during\n', { mode: 0o755 });
  ok(f.run("plan", "--cwd", target, "--", "env", `KIT_COMMANDS_DIR=${target}`, kit, "pr"));
  await until(() => existsSync(join(f.directory("plan"), "exit")));
  const { jobs } = JSON.parse(readFileSync(join(target, "during"), "utf8"));
  assert.equal(jobs[0].folder, f.root);
  assert.equal(jobs[0].project, "caller");
  assert.equal(jobs[0].land, "dev");
  for (const name of ["enabled", "disabled"]) {
    if (name === "disabled") rmSync(join(f.root, "agent-kit/queue.enabled"));
    ok(f.run(name, "--cwd", target, "--", "sh", "-c",
      'echo "$KIT_ROOT" > root; cat "$XDG_STATE_HOME/agent-kit/queue.json" > during'));
    await until(() => existsSync(join(f.directory(name), "exit")));
    assert.equal(readFileSync(join(target, "root"), "utf8").trim(), f.root);
    if (name === "enabled") {
      const [job] = JSON.parse(readFileSync(join(target, "during"), "utf8")).jobs;
      assert.equal(job.folder, target);
      assert.equal(job.project, "destination");
    }
  }
});

test("stopping a background job also stops a nested foreground group that ignores TERM", { skip: process.platform !== "linux" }, async t => {
  const f = queueFixture(t);
  const commands = join(f.root, "commands");
  mkdirSync(commands);
  writeFileSync(join(commands, "unit"), `#!/bin/bash
# kit: run a suite
trap "" TERM
echo $$ > ready
for i in {1..100}; do test -e finish && break; sleep .1; done
`, { mode: 0o755 });
  ok(f.run("first", "--cwd", f.root, "--", "bash", "-c", `KIT_COMMANDS_DIR="${commands}" "${kit}" unit`));
  try {
    await until(() => existsSync(join(f.root, "ready")));
    const pid = Number(readFileSync(join(f.root, "ready"), "utf8"));
    assert.ok(live(pid));
    const stopped = f.run("--stop", "first");
    assert.equal(stopped.status, 0, stopped.stdout + stopped.stderr);
    await until(() => !live(pid));
  } finally { writeFileSync(join(f.root, "finish"), ""); }
});

test("bg --cwd shares estimates across Git folders without Kit settings", { skip: process.platform !== "linux" }, async t => {
  const f = queueFixture(t);
  const project = mkdtempSync(join(tmpdir(), "kit-bg-common-"));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  const target = join(project, "checkout");
  const init = spawnSync("git", ["init", "-q", "--separate-git-dir", join(project, ".git"), target], { env: f.env });
  assert.equal(init.status, 0);
  ok(f.run("check", "--cwd", target, "--", "sh", "-c", 'cat "$XDG_STATE_HOME/agent-kit/queue.json" > during'));
  await until(() => existsSync(join(f.directory("check"), "exit")));
  const [job] = JSON.parse(readFileSync(join(target, "during"), "utf8")).jobs;
  assert.equal(job.folder, target);
  assert.equal(job.project, project);
});

for (const killSupervisor of [true, false]) test(`Stop reaches a nested worker with a ${killSupervisor ? "dead" : "live"} queue supervisor`, { skip: process.platform !== "linux" }, async t => {
  const f = queueFixture(t);
  const commands = join(f.root, "commands");
  mkdirSync(commands);
  writeFileSync(join(commands, "build"), `#!/bin/bash
# kit: build a project
trap "" TERM
echo "$$ $PPID" > ready
for i in {1..150}; do test -e finish && break; sleep .1; done
`, { mode: 0o755 });
  ok(f.run("first", "--cwd", f.root, "--", "env", `KIT_COMMANDS_DIR=${commands}`, kit, "build"));
  try {
    const ready = join(f.root, "ready");
    await until(() => existsSync(ready) && !!readFileSync(ready, "utf8").trim());
    const [pid, supervisor] = readFileSync(ready, "utf8").trim().split(" ").map(Number);
    const [job] = JSON.parse(readFileSync(join(f.root, "agent-kit/queue.json"), "utf8")).jobs;
    assert.equal(job.children[0].pid, supervisor);
    assert.ok(supervisor > 1);
    if (killSupervisor) {
      process.kill(supervisor, "SIGKILL");
      await until(() => !live(supervisor));
    }
    ok(f.run("other", "--cwd", f.root, "--", "touch", "ran"));
    await until(() => readFileSync(join(f.directory("other"), "log"), "utf8").includes("using this folder"));
    const wrapper = Number(readFileSync(join(f.directory("first"), "pid"), "utf8"));
    assert.ok(wrapper > 1 && job.pid === wrapper);
    process.kill(wrapper, "SIGKILL");
    await until(() => !live(wrapper));
    const stopped = f.run("--stop", "first");
    ok(stopped);
    assert.match(stopped.stdout, /wrapper ended.*stopped the remaining work/);
    assert.ok(stopped.stdout.includes(String(pid)), stopped.stdout);
    if (!killSupervisor) {
      assert.ok(stopped.stdout.includes(String(wrapper)), stopped.stdout);
      await until(() => !live(supervisor));
    }
    assert.doesNotMatch(stopped.stdout, /stopped pid/);
    await until(() => !live(pid) && existsSync(join(f.root, "ran")));
  } finally { writeFileSync(join(f.root, "finish"), ""); }
});

test("bg keeps the exit record if the shared queue breaks during a job", { skip: process.platform !== "linux" }, async t => {
  const f = queueFixture(t);
  ok(f.run("broken", "--cwd", f.root, "--", "sh", "-c", 'echo "{" > "$XDG_STATE_HOME/agent-kit/queue.json"; exit 7'));
  await until(() => existsSync(join(f.directory("broken"), "exit")));
  assert.equal(readFileSync(join(f.directory("broken"), "exit"), "utf8").trim(), "7");
  const log = readFileSync(join(f.directory("broken"), "log"), "utf8");
  assert.match(log, /could not read the shared queue.*did not wait for nested commands/);
  assert.match(log, /could not update the shared queue/);
});

test("a missing browser reservation names the queue", { skip: process.platform !== "linux" }, t => {
  const f = queueFixture(t);
  const result = spawnSync(process.execPath, [resolve("browser-command.mjs"), "true"],
    { env: { ...f.env, KIT_QUEUE_JOB: "missing" }, encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /lost its job in the queue/);
  assert.doesNotMatch(result.stderr, /flock permissions/);
});
