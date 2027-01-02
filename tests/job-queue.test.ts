import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import { queueHost } from "./support/queue-host.ts";
import { kitEnv } from "./support/kit-env.ts";
// @ts-expect-error The process helper has no TypeScript declarations.
import { kitJobProcess } from "../kit-lib.mjs";
// @ts-expect-error The queue has no TypeScript declarations.
import { admission, describeJob, machineRoom, queueFor } from "../job-queue.mjs";

const roomy = { available: 20, some: 0, full: 0, load: 2, anon: 0 };
const normal = { id: "n", name: "tests", folder: "/n", project: "editor", need: 3, since: 1 };
const running = { ...normal, id: "r", folder: "/r", name: "build", running: true };
const held = (room = {}, other: object[] = [], job: object = normal) => admission(job, [...other, job], { ...roomy, ...room });

test("fit uses available memory after the peak, both pressures, load and slice anonymous memory", () => {
  assert.equal(held({ available: 11, load: 11.99, some: 0.99, anon: 6.99 }), null);
  assert.match(held({ available: 10.99 }), /8 GiB/);
  assert.match(held({ some: 1 }), /pressure/);
  assert.match(held({ load: 12 }), /load/);
  assert.match(held({ anon: 7 }), /10 GiB/);
  assert.match(held({ available: 13 }, [running]), /8 GiB/);
  assert.equal(held({ available: 11, anon: 3 }, [{ ...running, used: 3 }]), null);
  assert.match(held({ anon: 4 }, [running]), /10 GiB/);
  assert.match(held({ anon: 4 }, [{ ...running, used: 3, outside: 3 }]), /10 GiB/);
  assert.equal(held({ anon: 4 }, [{ ...running, used: 3, outside: 0 }]), null);
  assert.equal(held({}, [running]), null, "two small jobs can fit");
  for (const room of [{ available: 4.99 }, { full: 5.01 }]) {
    const newest = { ...running, name: "videos", since: 2, id: "v" };
    const reason = held(room, [newest, running]);
    assert.match(reason, /newest.*videos/);
    assert.match(reason, room.full ? /full memory pressure is high/ : /available memory is low/);
    assert.ok(newest.running);
  }
  assert.equal(held({ full: 5 }), null);
  for (const field of Object.keys(roomy)) assert.match(held({ [field]: NaN }), /measure/);
});

test("releases go first, freeze dev, and reserve the browser without blocking unrelated work", () => {
  const release = { ...normal, folder: "/release", name: "publish", release: true, land: "main" };
  const landing = { ...running, land: "dev" };
  const suite = { ...normal, browser: true };
  const active = { ...running, release: true, land: "main" };
  assert.match(held({}, [{ ...release, id: "p" }]), /release/);
  assert.equal(held({}, [{ ...release, id: "p", need: 6 }, { ...running, browser: true }]), null,
    "a release waiting for the browser leaves space for smaller work");
  const queued = { ...release, need: 6, id: "p", folder: "/p" };
  assert.match(held({ available: 15 }, [running, queued]), /release publish goes first/);
  assert.match(held({ available: 15 }, [running, queued], { ...normal, land: "dev" }), /release publish goes first/);
  assert.equal(held({}, [landing, queued], { ...normal, project: "elsewhere" }), null);
  const browserJob = { ...running, folder: "/browser", id: "browser", browser: true, need: 6 };
  assert.match(held({ available: 15 }, [browserJob, running, queued]), /release publish goes first/);
  const elsewhere = { ...normal, project: "elsewhere" };
  assert.equal(held({ available: 12, anon: 6 }, [{ ...browserJob, used: 6 }, queued], elsewhere), null);
  assert.equal(held({}, [{ ...running, folder: "/p" }, queued], elsewhere), null);
  assert.equal(held({}, [{ ...normal, folder: "/p", paused: true }, queued], elsewhere), null);
  assert.match(held({ available: 12, anon: 6 }, [{ ...browserJob, used: 6, outside: 6 }, queued], elsewhere), /release/);
  assert.match(held({ available: 12, anon: 6 }, [{ ...running, used: 6, claims: [{}] }, queued], elsewhere), /release/);
  // The new job fits now. After the browser returns 4 GiB, the release and job need 9 GiB.
  const leaving = { ...browserJob, need: 5, used: 4 };
  assert.match(held({ available: 12, anon: 4 }, [leaving, queued], elsewhere), /release publish goes first/);
  assert.equal(held({ available: 13, anon: 4 }, [leaving, queued], elsewhere), null);
  // Only the part used inside the slice comes off its total when the browser exits.
  for (const outside of [0, 2, 4]) {
    const jobs = [{ ...leaving, outside }, queued];
    assert.match(held({ available: 20, anon: 5 - outside }, jobs, elsewhere), /release publish goes first/);
    assert.equal(held({ available: 20, anon: 4.99 - outside }, jobs, elsewhere), null);
  }
  assert.match(held({}, [landing], release), /dev|landing/);
  assert.match(held({}, [active], suite), /release|browser/);
  assert.match(held({}, [active], { ...release, project: "elsewhere" }), /release|browser/);
  assert.equal(held({}, [{ ...active, checked: true }], { ...release, project: "elsewhere" }), null);
  assert.match(held({}, [active], { ...normal, land: "dev" }), /release/);
  assert.equal(held({}, [active]), null);
  assert.equal(held({}, [active], { ...normal, project: "elsewhere", land: "dev" }), null);
  assert.match(held({}, [landing], { ...normal, land: "dev" }), /landing/);
  assert.match(held({}, [{ ...running, folder: normal.folder }]), /folder/);
  assert.match(held({}, [{ ...running, browser: true }], suite), /browser/);
});

test("after two minutes smaller arrivals leave the oldest waiting job room to start", () => {
  const now = Date.now();
  const landing = { ...normal, id: "w", name: "landing", folder: "/w", land: "dev", need: 6, since: now - 180000 };
  const small = { ...normal, folder: "/new", since: now };
  const busy = { ...running, used: 3 };
  assert.equal(held({ anon: 3 }, [busy], small), null);
  assert.equal(held({ anon: 3 }, [busy, { ...landing, since: now }], small), null);
  assert.match(held({ anon: 3 }, [busy, landing], small), /landing/);
  assert.equal(held({}, [landing], small), null, "both can start together");
  assert.equal(held({ available: 13 }, [landing], small), null, "a job that cannot fit alone does not stop smaller work");
  assert.equal(held({ available: 11, anon: 2 }, [{ ...busy, need: 2, used: 2 }, landing], small), null);
  assert.match(held({ available: 11, anon: 3 }, [busy, landing], small), /landing/);
  assert.match(held({ load: 12 }, [landing], small), /load/);
  const larger = { ...landing, id: "h", name: "larger", folder: "/h", need: 9 };
  assert.match(held({ available: 13, anon: 3 }, [busy, larger, landing], small), /landing has waited/);
  assert.match(held({}, [landing], { ...small, land: "dev" }), /landing/);
  assert.match(held({}, [landing], { ...small, folder: landing.folder }), /landing/);
  assert.match(held({}, [{ ...landing, browser: true }], { ...small, browser: true }), /landing/);
  assert.equal(held({}, [landing], { ...small, release: true, land: "main", need: 6 }), null);
  assert.equal(held({}, [landing], { ...small, quiet: true, need: 6 }), null);
  assert.equal(held({}, [landing], { ...small, paused: true, need: 6 }), null);
  const later = { ...small, need: 6, since: landing.since };
  assert.equal(admission(landing, [landing, later], roomy), null, "two old jobs never wait for each other");
  assert.match(admission(later, [landing, later], roomy), /landing/);
});

test("a paused suite gets room before new jobs can spend it", () => {
  const paused = { ...normal, paused: true, need: 6 };
  const newcomer = { ...normal, folder: "/other", project: "other" };
  assert.match(held({ available: 14 }, [paused], newcomer), /tests/);
  assert.equal(held({ available: 17 }, [paused], newcomer), null);
  assert.equal(held({ available: 14 }, [paused], { ...newcomer, release: true, land: "main" }), null);
});

test("leave room for each paused suite after the landing it needs has finished", () => {
  const paused = { ...normal, paused: true, land: "dev", need: 6, used: 1 };
  const landing = { ...running, land: "dev", need: 6, used: 4 };
  const newcomer = { ...normal, name: "other", folder: "/other", project: "other", need: 2.9 };
  assert.equal(held({}, [paused], { ...newcomer, project: paused.project, land: "dev" }), "tests is waiting to land on dev first");
  const room = { available: 15, anon: 5 };
  // At 3 GiB the new job would hit 10 GiB now, even though it fits after the landing.
  assert.match(held(room, [paused, landing], { ...newcomer, need: 3 }), /10 GiB/);
  assert.equal(held(room, [paused, landing], newcomer), null);
  assert.equal(held(room, [paused, { ...landing, release: true, land: "main" }], newcomer), null);
  assert.match(held(room, [paused, { ...landing, project: "elsewhere" }], newcomer), /tests is waiting for room to continue/);
  assert.match(held(room, [paused, { ...landing, land: "other" }], newcomer), /tests is waiting for room to continue/);
  const small = { ...normal, paused: true, folder: "/small", name: "small" };
  assert.match(held({ available: 14 }, [small, paused], newcomer), /tests is waiting for room to continue/);
});

test("dry runs still need room for checks but never lock a branch or jump ahead", () => {
  const real = describeJob("real", ["kit", "pr", "--base", "dev"], {});
  for (const flags of [[], ["--release", "--base", "main"]]) {
    const plan = describeJob("plan", ["kit", "pr", "--dry-run", ...flags], {});
    assert.equal(plan.need, 6);
    assert.equal(plan.land, null);
    assert.equal(plan.release, false);
    assert.notEqual(plan.key, real.key);
    assert.equal(held({}, [{ ...plan, running: true, folder: "/plan", need: 3 }], real), null);
  }
});

test("a request for quiet drains existing work, holds new work and accepts one upgrade at a time", () => {
  const quiet = { ...normal, quiet: true, paused: true };
  const paused = { ...running, running: false, quiet: true, paused: true };
  assert.match(held({}, [running], quiet), /build/);
  assert.match(held({}, [paused]), /quiet/);
  assert.match(held({}, [{ ...running, quiet: true }]), /quiet/);
  assert.equal(admission(quiet, [quiet, paused], roomy), null);
  assert.match(admission(quiet, [paused, quiet], roomy), /quiet/);
});

test("measured jobs replace the defaults and a wrapped landing keeps its real destination", () => {
  const job = describeJob("builder", ["nice", "env", "scripts/agents/kit", "pr", "--release", "--base", "main"], {});
  assert.equal(job.release, true);
  assert.equal(job.land, "main");
  assert.equal(job.need, 6);
  assert.equal(describeJob("check", ["kit", "unit", "tests/a.test.ts"], {}).need, 3);
  assert.equal(describeJob("tests", ["npm", "test"], {}).need, 6);
  assert.equal(describeJob("shots", ["kit", "shots"], {}).browser, true);
  assert.equal(describeJob("build", ["kit", "build"], {}).need, 3);
  assert.equal(describeJob("suite", ["pnpm", "test"], { KIT_GO_BROWSER: "1" }).browser, true);
  assert.equal(describeJob("review", ["nice", "kit", "review", "--base", "origin/dev"], {}).need, 3);
  assert.equal(describeJob("run", ["kit", "pr", "--title", "A"], {}).key,
    describeJob("other", ["kit", "pr", "--title", "B"], {}).key);
});

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "kit-queue-"));
  const state = join(root, "agent-kit");
  mkdirSync(state);
  const cleanup = () => rmSync(root, { force: true, recursive: true });
  const beforeCleanup: (() => void)[] = [];
  t.after(() => { for (const stop of beforeCleanup) stop(); cleanup(); });
  const env = { ...kitEnv(), XDG_STATE_HOME: root, KIT_ROOT: root, KIT_MAIN_ROOT: root, ASE_OWNER: "desk" };
  const enable = () => writeFileSync(join(state, "queue.enabled"), "");
  return { root, state, env, enable, beforeCleanup };
}
const kit = resolve("kit");
async function until(check: () => boolean) {
  for (let i = 0; i < 250; i++) {
    if (check()) return;
    await delay(20);
  }
  assert.fail("the queue did not reach the expected state");
}

test("the host reads available pages and anonymous memory, not free pages or the file cache", t => {
  const f = fixture(t);
  writeFileSync(join(f.root, "meminfo"), "MemFree: 0 kB\nMemAvailable: 12582912 kB\n");
  mkdirSync(join(f.root, "pressure"));
  writeFileSync(join(f.root, "pressure/memory"), "some avg10=9 avg60=0.25 avg300=0\nfull avg10=2 avg60=0.01 avg300=0\n");
  writeFileSync(join(f.root, "loadavg"), "6.00 2.00 1.00 1/100 10\n");
  writeFileSync(join(f.state, "memory.stat"), "file 8000000000\nanon 2147483648\n");
  assert.deepEqual(machineRoom(f.root, f.state), { available: 12, some: 0.25, full: 0.01, load: 6, anon: 2 });
  rmSync(join(f.state, "memory.stat"));
  assert.throws(() => machineRoom(f.root, f.state), /memory.stat/);
  const idle = join(f.state, "app-kitjobs.slice");
  assert.equal(machineRoom(f.root, idle).anon, 0);
  assert.throws(() => machineRoom(f.root, join(idle, "missing")), /memory.stat/);
});

const linuxTest = process.platform === "linux" ? test : test.skip;
linuxTest("one machine lists waiting and running jobs, updates reasons, and reuses a live parent only", async t => {
  const f = fixture(t);
  f.enable();
  let room = { ...roomy };
  const queue = queueFor(f.env, () => room);
  const a = await queue.enter({ ...normal, name: "first" });
  const messages: string[] = [];
  const abort = new AbortController();
  t.after(() => abort.abort());
  const next = queue.enter({ ...normal, name: "next" }, { signal: abort.signal, log: (msg: string) => messages.push(msg) });
  await until(() => messages.length > 0);
  const list = spawnSync(kit, ["bg", "--list"], { cwd: f.root, env: f.env, encoding: "utf8" });
  assert.equal(list.status, 0, list.stdout + list.stderr);
  assert.match(list.stdout, /running.*first.*since/);
  assert.match(list.stdout, /waiting.*next.*since.*folder/);
  const nested = queueFor({ ...f.env, ...a.env }, () => room);
  assert.equal(nested.inherited(), true);
  room = { ...room, load: 15 };
  await a.release(4);
  assert.equal(nested.inherited(), false);
  await until(() => messages.some(line => line.includes("load")));
  room = { ...roomy };
  const b = await next;
  await b.release();
  assert.equal(queue.list().length, 0);
  const again = await queue.enter({ ...normal, name: "first" });
  assert.equal(queue.list()[0].need, 4);
  await again.release(2);
  const latest = await queue.enter({ ...normal, name: "first" });
  assert.equal(queue.list()[0].need, 2);
  await latest.release();
});

linuxTest("low memory identifies the newest job, even when a folder is busy, and leaves both running", async t => {
  const f = fixture(t);
  f.enable();
  let room = { ...roomy };
  const queue = queueFor(f.env, () => room);
  const a = await queue.enter(normal);
  const b = await queue.enter({ ...normal, name: "other", folder: "/other" });
  room.full = 5.1;
  assert.match(queue.status()[0], /newest.*other/);
  assert.match(held(room, queue.list()), /newest.*other/);
  assert.equal(queue.status().filter((line: string) => /queue: running/.test(line)).length, 2);
  await b.release();
  await a.release();
});

linuxTest("simultaneous jobs cannot both promise the same space or hold up a later handover", async t => {
  const f = fixture(t);
  f.enable();
  const queue = queueFor(f.env, () => ({ ...roomy, available: 12 }));
  const abort = new AbortController();
  t.after(() => abort.abort());
  const requests = ["alpha", "beta"].map(name => queue.enter({ ...normal, name, folder: name }, { signal: abort.signal, log() {} }));
  const first = await Promise.race(requests);
  await until(() => queue.list().length === 2);
  assert.equal(queue.list().filter((job: { running: boolean }) => job.running).length, 1);
  abort.abort();
  const results = await Promise.allSettled(requests);
  assert.equal(results.filter(result => result.status === "rejected").length, 1);
  assert.equal(queue.list().length, 1);
  await first.release();
  assert.equal(queue.list().length, 0);
});

linuxTest("a dead owner frees its reservation without a timeout, even if killed during handover", async t => {
  const f = fixture(t);
  f.enable();
  const script = `
    import { queueFor } from "./job-queue.mjs";
    const queue = queueFor(process.env, () => (${JSON.stringify(roomy)}));
    await queue.enter(${JSON.stringify(normal)});
    console.log("ready");
    setInterval(() => {}, 1000);`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], { env: f.env });
  t.after(() => { child.kill(); });
  await once(child.stdout, "data");
  const queue = queueFor(f.env, () => roomy);
  const next = queue.enter({ ...normal, name: "next" }, { log() {} });
  await until(() => queue.list().length === 2);
  child.kill("SIGKILL");
  await once(child, "exit");
  const job = await next;
  assert.equal(queue.list().length, 1);
  await job.release();
});

linuxTest("two timing requests let one job finish, then the next, without waiting on their own work", async t => {
  const f = fixture(t);
  f.enable();
  const queue = queueFor(f.env, () => roomy);
  const a = await queue.enter(normal);
  const b = await queue.enter({ ...normal, name: "other", folder: "/other" });
  const one = queueFor({ ...f.env, ...a.env }, () => roomy);
  const two = queueFor({ ...f.env, ...b.env }, () => roomy);
  const first = one.quiet();
  await until(() => queue.list().some((job: { paused: boolean }) => job.paused));
  const second = two.quiet();
  const resume = await first;
  assert.equal(queue.list().filter((job: { running: boolean }) => job.running).length, 1);
  await resume();
  await a.release();
  await (await second)();
  await b.release();
  assert.equal(queue.list().length, 0);
});

// A tiny fake host for CLI tests. Only the four load readings change. The queue and the processes are real.
function commandFixture(t: TestContext) {
  const f = fixture(t);
  f.enable();
  const env = { ...f.env, NODE_OPTIONS: queueHost(f.root), KIT_GO_WAIT_MS: "100" };
  const run = (...args: string[]) => spawnSync(kit, args, { cwd: f.root, env, encoding: "utf8", timeout: 10000 });
  const jobs = join(f.root, ".scratch/kit-jobs");
  f.beforeCleanup.push(() => { for (const job of ["first", "speed", "other"]) if (existsSync(join(jobs, job))) run("bg", "--stop", job); });
  return { ...f, env, run, jobs };
}

linuxTest("a quiet job waits, a nested command runs in place, and stop hands the queue to the next job", async t => {
  const f = commandFixture(t);
  const log = (name: string) => readFileSync(join(f.jobs, name, "log"), "utf8");
  const started = f.run("go", "first", "--", "bash", "-c", 'echo running; exec sleep 30');
  assert.equal(started.status, 75, started.stdout + started.stderr);
  await until(() => log("first").includes("running"));
  const speed = f.run("go", "speed", "--quiet", "--", "bash", "-c", 'echo measuring; exec sleep 30');
  assert.equal(speed.status, 75, speed.stdout + speed.stderr);
  await until(() => log("speed").includes("waiting"));
  assert.doesNotMatch(log("speed"), /measuring/);
  const status = f.run("bg", "--list");
  assert.match(status.stdout, /waiting.*speed.*since.*first/);
  assert.equal(f.run("bg", "--stop", "first").status, 0);
  await until(() => log("speed").includes("measuring"));
  assert.match(f.run("bg", "--list").stdout, /running.*speed.*quiet/);
  const commands = join(f.root, "commands");
  mkdirSync(commands);
  writeFileSync(join(commands, "build"), '#!/bin/sh\n# kit: build a project\necho "nested $KIT_QUEUE_JOB"\n', { mode: 0o755 });
  const other = f.run("go", "other", "--", "bash", "-c", `echo "outer $KIT_QUEUE_JOB"; KIT_COMMANDS_DIR="${commands}" "${kit}" build`);
  assert.equal(other.status, 75, other.stdout + other.stderr);
  await until(() => log("other").includes("waiting"));
  assert.doesNotMatch(log("other"), /outer /);
  assert.equal(f.run("bg", "--stop", "speed").status, 0);
  await until(() => existsSync(join(f.jobs, "other", "exit")));
  assert.match(log("other"), /outer (\S+)\nnested \1\n/);
  assert.doesNotMatch(f.run("bg", "--list").stdout, /^queue: (running|waiting)/m);
});

linuxTest("a nested quiet request waits for the other job and hands its parent back after the measurement", async t => {
  const f = commandFixture(t);
  const queue = queueFor(f.env, () => roomy);
  const a = await queue.enter(normal);
  const b = await queue.enter({ ...normal, name: "other", folder: "/other" });
  Object.assign(f.env, a.env);
  const result = f.run("go", "speed", "--quiet", "--", "bash", "-c", 'echo "measured $KIT_QUEUE_JOB"');
  assert.equal(result.status, 75, result.stdout + result.stderr);
  const log = () => readFileSync(join(f.jobs, "speed", "log"), "utf8");
  await until(() => /waiting|measured/.test(log()));
  assert.match(log(), /waiting.*other/);
  assert.doesNotMatch(log(), /measured/);
  await b.release();
  await until(() => existsSync(join(f.jobs, "speed", "exit")));
  assert.ok(log().includes("measured " + a.env.KIT_QUEUE_JOB), log());
  assert.ok(!queue.list()[0].quiet);
  await a.release();
});

linuxTest("a direct build participates in the same machine queue as a job from a different folder", async t => {
  const f = commandFixture(t);
  const commands = join(f.root, "commands"), other = join(f.root, "other");
  for (const repo of [f.root, other]) {
    const init = spawnSync("git", ["init", "-q", repo], { env: f.env });
    assert.equal(init.status, 0);
  }
  mkdirSync(commands);

  writeFileSync(join(commands, "build"), '#!/bin/sh\n# kit: build the app\necho "RESULT: ok build $KIT_QUEUE_JOB"\n', { mode: 0o755 });
  writeFileSync(join(commands, "review"), '#!/bin/sh\n# kit: review the app\necho "RESULT: ok started"\n', { mode: 0o755 });
  const active = f.run("go", "speed", "--quiet", "--", "bash", "-c", "echo ready; exec sleep 30");
  assert.equal(active.status, 75, active.stdout + active.stderr);
  await until(() => readFileSync(join(f.jobs, "speed", "log"), "utf8").includes("ready"));
  const review = spawnSync(kit, ["review"], { cwd: other, env: { ...f.env, KIT_ROOT: other, KIT_COMMANDS_DIR: commands }, encoding: "utf8", timeout: 5000 });
  assert.equal(review.status, 1, review.stdout + review.stderr);
  assert.match(review.stdout.trim().split("\n").at(-1)!, /^RESULT: fail review deferred for GM: .*quiet.* evidence none$/);
  f.run("go", "first", "--", "env", `KIT_COMMANDS_DIR=${commands}`, kit, "review");
  await until(() => existsSync(join(f.jobs, "first", "exit")));
  assert.equal(readFileSync(join(f.jobs, "first", "exit"), "utf8").trim(), "1");
  const log = readFileSync(join(f.jobs, "first", "log"), "utf8");
  assert.match(log.trim().split("\n").at(-1)!, /^RESULT: fail review deferred for GM: .*quiet.* evidence none$/);
  const build = spawn(kit, ["build"], { cwd: other, env: { ...f.env, KIT_ROOT: other, KIT_COMMANDS_DIR: commands } });
  t.after(() => { build.kill(); });
  const exited = once(build, "exit");
  let out = "", err = "";
  build.stdout.on("data", chunk => { out += chunk; });
  build.stderr.on("data", chunk => { err += chunk; });
  await until(() => err.includes("waiting"));
  assert.match(f.run("bg", "--list").stdout, /waiting.*build.*quiet/);
  assert.equal(f.run("bg", "--stop", "speed").status, 0);
  assert.deepEqual(await exited, [0, null]);
  assert.match(out, /RESULT: ok build \S+/);
});

linuxTest("a script that calls kit pr waits for the destination without queuing behind its own job", async t => {
  const f = commandFixture(t);
  const commands = join(f.root, "commands");
  mkdirSync(commands);
  writeFileSync(join(commands, "pr"), '#!/bin/sh\n# kit: land a project\necho "RESULT: ok landing $KIT_QUEUE_JOB"\n', { mode: 0o755 });
  const queue = queueFor(f.env, () => roomy);
  const a = await queue.enter({ ...normal, project: f.root, land: "dev" });
  const result = f.run("go", "first", "--", "bash", "-c",
    `echo "outer $KIT_QUEUE_JOB"; KIT_COMMANDS_DIR="${commands}" "${kit}" pr --base dev`);
  assert.equal(result.status, 75, result.stdout + result.stderr);
  const log = () => readFileSync(join(f.jobs, "first", "log"), "utf8");
  await until(() => /waiting|ok landing/.test(log()));
  assert.match(log(), /waiting.*landing on dev/);
  await a.release();
  await until(() => existsSync(join(f.jobs, "first", "exit")));
  assert.match(log(), /outer (\S+)[\s\S]*RESULT: ok landing \1/);
  assert.equal(queue.list().length, 0);
});

linuxTest("a dry run inside a script leaves the branch free for a real landing", async t => {
  const f = commandFixture(t);
  const commands = join(f.root, "commands");
  mkdirSync(commands);
  writeFileSync(join(commands, "pr"), '#!/bin/sh\n# kit: check a project\ncat "$XDG_STATE_HOME/agent-kit/queue.json" > during\n', { mode: 0o755 });
  f.run("go", "first", "--", "bash", "-c", `KIT_COMMANDS_DIR="${commands}" "${kit}" pr --dry-run`);
  await until(() => existsSync(join(f.jobs, "first", "exit")));
  const { jobs } = JSON.parse(readFileSync(join(f.root, "during"), "utf8"));
  assert.equal(jobs[0].dryRun, true);
  assert.equal(jobs[0].land, null);
  assert.equal(jobs[0].need, 6);
  assert.equal(held({}, jobs, { ...normal, project: jobs[0].project, land: "dev" }), null);
});

linuxTest("killing the queue wrapper leaves a foreground command's reservation until the command exits", async t => {
  const f = commandFixture(t);
  const commands = join(f.root, "commands"), ids = join(f.root, "ids");
  mkdirSync(commands);
  writeFileSync(join(commands, "build"), '#!/bin/sh\n# kit: build a project\necho "$$ $PPID" > ids\nexec sleep 30\n', { mode: 0o755 });
  const build = spawn(kit, ["build"], { cwd: f.root, env: { ...f.env, KIT_COMMANDS_DIR: commands } });
  const exited = once(build, "exit");
  await until(() => existsSync(ids) && !!readFileSync(ids, "utf8").trim());
  const [work, parent] = readFileSync(ids, "utf8").trim().split(" ").map(Number);
  const queue = queueFor(f.env, () => roomy);
  try {
    await until(() => queue.list()[0]?.worker?.pid === work);
    assert.equal(queue.list()[0].pid, parent);
    assert.ok(queue.list()[0].used > 0, "a foreground command already occupies some memory");
    process.kill(parent, "SIGKILL");
    await until(() => { try { process.kill(parent, 0); return false; } catch { return true; } });
    assert.equal(queue.list().length, 1);
  } finally { process.kill(work); }
  await exited;
  await until(() => queue.list().length === 0);
});

linuxTest("an active release holds back a browser inside another job, then lets it run before the release exits", async t => {
  const f = fixture(t);
  f.enable();
  const queue = queueFor(f.env, () => roomy);
  const a = await queue.enter(normal);
  const b = await queue.enter({ ...normal, folder: "/release", name: "publish", release: true, land: "main" });
  const queued = queueFor({ ...f.env, ...a.env }, () => roomy);
  const release = queueFor({ ...f.env, ...b.env }, () => roomy);
  const abort = new AbortController();
  t.after(() => abort.abort());
  const waiting = queued.browser(abort.signal);
  await until(() => queue.status().some((line: string) => /waiting.*tests.*release/.test(line)));
  const resume = await release.quiet();
  await resume();
  await release.checked();
  const putDown = await waiting;
  assert.ok(queue.status().some((line: string) => /running.*tests.*browser/.test(line)));
  await putDown();
  await a.release();
  await b.release();
});

linuxTest("a release inside a script lets the current landing finish its browser checks first", async t => {
  const f = fixture(t);
  f.enable();
  const queue = queueFor(f.env, () => roomy);
  const a = await queue.enter({ ...normal, land: "dev" });
  const b = await queue.enter({ ...normal, folder: "/other", name: "script" });
  const current = queueFor({ ...f.env, ...a.env }, () => roomy);
  const script = queueFor({ ...f.env, ...b.env }, () => roomy);
  const abort = new AbortController();
  const next = script.landing({ ...normal, land: "main", release: true });
  await until(() => queue.status().some((line: string) => /waiting.*script.*landing/.test(line)));
  const step = current.browser(abort.signal);
  await until(() => queue.status().some((line: string) => /tests.*browser/.test(line)));
  const rows = queue.status();
  abort.abort();
  await step.then((release: () => Promise<void>) => release(), () => {});
  await a.release();
  await (await next)();
  await b.release();
  assert.ok(rows.some((line: string) => /running.*tests.*browser/.test(line)), rows.join("\n"));
});

linuxTest("a release waits for an existing browser and an interrupted request cannot block the next job", async t => {
  const f = fixture(t);
  f.enable();
  const queue = queueFor(f.env, () => roomy);
  const a = await queue.enter(normal);
  const parent = queueFor({ ...f.env, ...a.env }, () => roomy);
  const putDown = await parent.browser();
  await assert.rejects(parent.quiet(), /already holds the browser/);
  assert.equal(queue.list()[0].claims.length, 1);
  assert.ok(queue.list()[0].running);
  const abort = new AbortController();
  t.after(() => abort.abort());
  const release = queue.enter({ ...normal, folder: "/release", name: "publish", release: true, land: "main" }, { signal: abort.signal });
  await until(() => queue.status().some((line: string) => /waiting.*publish.*browser/.test(line)));
  abort.abort();
  await assert.rejects(release, /aborted/);
  await putDown();
  await a.release();
  assert.equal(queue.list().length, 0);
});

linuxTest("a killed quiet request gives the live parent its place back", async t => {
  const f = fixture(t);
  f.enable();
  const queue = queueFor(f.env, () => roomy);
  const a = await queue.enter(normal);
  const b = await queue.enter({ ...normal, name: "other", folder: "/other" });
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import { queueFor } from "./job-queue.mjs";
    await queueFor(process.env, () => (${JSON.stringify(roomy)})).quiet();
    setInterval(() => {}, 1000);`], { env: { ...f.env, ...a.env } });
  t.after(() => { child.kill(); });
  await until(() => queue.list()[0].paused);
  const exit = once(child, "exit");
  child.kill("SIGKILL");
  await exit;
  const [parent] = queue.list();
  assert.ok(parent.running && !parent.paused && !parent.quiet, JSON.stringify(parent));
  await b.release();
  const c = await queue.enter({ ...normal, name: "next", folder: "/other" });
  await c.release();
  await a.release();
});

linuxTest("a nested measurement keeps other projects waiting when its wrapper dies first", async t => {
  const f = commandFixture(t);
  const queue = queueFor(f.env, () => roomy);
  const a = await queue.enter(normal);
  Object.assign(f.env, a.env);
  const finish = () => writeFileSync(join(f.root, "finish"), "");
  try {
    const result = f.run("go", "speed", "--quiet", "--", "bash", "-c",
      "touch ready; for i in {1..300}; do test -e finish && break; sleep 0.1; done");
    assert.equal(result.status, 75, result.stdout + result.stderr);
    await until(() => existsSync(join(f.root, "ready")));
    const wrapper = Number(readFileSync(join(f.jobs, "speed", "pid"), "utf8"));
    assert.ok(Number.isSafeInteger(wrapper) && wrapper > 1);
    assert.equal(queue.list()[0].request.pid, wrapper);
    process.kill(wrapper, "SIGKILL");
    await until(() => !kitJobProcess(wrapper));
    const next = queue.enter({ ...normal, name: "next", project: "other", folder: "/other" },
      { signal: AbortSignal.timeout(10000), log() {} });
    await until(() => {
      const [, other] = queue.list();
      return other && other.reason !== "checking room";
    });
    const waiting = queue.list()[1];
    finish();
    await (await next).release();
    assert.match(waiting.reason ?? "", /quiet/);
    assert.ok(!queue.list()[0].quiet);
  } finally { finish(); await a.release(); }
});

linuxTest("resuming a measurement preserves the original start and newest job", async t => {
  const f = fixture(t);
  f.enable();
  const queue = queueFor(f.env, () => roomy);
  const a = await queue.enter(normal);
  const initial = queue.list()[0].since;
  const nested = queueFor({ ...f.env, ...a.env }, () => roomy);
  const resume = await nested.quiet();
  await resume();
  assert.equal(queue.list()[0].since, initial);
  await a.release();
});

linuxTest("a nested go keeps its parent's single place alive when the parent exits first", async t => {
  const f = commandFixture(t);
  const queue = queueFor(f.env, () => roomy);
  const result = f.run("go", "first", "--", "bash", "-c",
    `echo "$KIT_QUEUE_JOB" > outer; "${kit}" go other -- bash -c 'echo "$KIT_QUEUE_JOB" > inner; exec sleep 30'`);
  assert.equal(result.status, 75, result.stdout + result.stderr);
  await until(() => existsSync(join(f.jobs, "first", "exit")) && existsSync(join(f.root, "inner")));
  assert.equal(readFileSync(join(f.root, "outer"), "utf8"), readFileSync(join(f.root, "inner"), "utf8"));
  assert.equal(queue.list().length, 1);
  assert.equal(f.run("go", "speed", "--", "true").status, 75);
  await until(() => readFileSync(join(f.jobs, "speed", "log"), "utf8").includes("using this folder"));
  assert.equal(f.run("bg", "--stop", "other").status, 0);
  await until(() => existsSync(join(f.jobs, "speed", "exit")));
  assert.equal(queue.list().length, 0);
});

linuxTest("a waiting release gets the browser before a running job can take it", async t => {
  const f = fixture(t);
  f.enable();
  const queue = queueFor(f.env, () => roomy);
  const a = await queue.enter(normal);
  const b = await queue.enter({ ...normal, name: "other", folder: "/b" });
  const first = queueFor({ ...f.env, ...a.env }, () => roomy);
  const other = queueFor({ ...f.env, ...b.env }, () => roomy);
  const putDown = await first.browser();
  const release = queue.enter({ ...normal, name: "publish", folder: "/r", release: true, land: "main" });
  await until(() => queue.list().some((j: { reason?: string }) => j.reason?.includes("reserved")));
  await putDown();
  const step = other.browser();
  await until(() => queue.status().some((line: string) => /other.*browser/.test(line)));
  const rows = queue.status();
  const ranEarly = rows.some((line: string) => /running.*other.*browser/.test(line));
  if (ranEarly) await (await step)();
  const published = await release;
  await published.release();
  if (!ranEarly) await (await step)();
  await b.release();
  await a.release();
  assert.ok(rows.some((line: string) => /waiting.*other.*release publish/.test(line)), rows.join("\n"));
});

linuxTest("waiting for admission does not consume a scoped job's two-second allowance", async t => {
  const f = commandFixture(t);
  if (spawnSync("systemd-run", ["--user", "--scope", "--quiet", "--collect", "--slice=app-kitjobs.slice",
    "-p", "MemoryMax=1G", "-p", "MemorySwapMax=0", "true"], { env: f.env }).status !== 0)
    return t.skip("needs user systemd with memory limits");
  Object.assign(f.env, { KIT_BG_SCOPE: undefined, KIT_BG_MEMORY_MAX: "1G" });
  const queue = queueFor(f.env, () => roomy);
  const a = await queue.enter({ ...normal, folder: f.root });
  const command = ["bash", "-c", "echo started; cat /proc/self/cgroup > group; cat /sys/fs/cgroup$(cut -d: -f3 group)/memory.max > cap; sleep 0.2; echo finished"];
  const result = f.run("go", "speed", "--max", "2", "--", ...command);
  assert.equal(result.status, 75, result.stdout + result.stderr);
  const log = () => readFileSync(join(f.jobs, "speed", "log"), "utf8");
  await until(() => log().includes("waiting"));
  await delay(3000);
  await a.release();
  await until(() => existsSync(join(f.jobs, "speed", "exit")));
  assert.match(log(), /started\nfinished/, log());
  assert.equal(readFileSync(join(f.jobs, "speed", "exit"), "utf8").trim(), "0");
  const group = readFileSync(join(f.root, "group"), "utf8");
  assert.match(group, /app-kitjobs[.]slice\/run-.*[.]scope/);
  assert.equal(Number(readFileSync(join(f.root, "cap"), "utf8")), 2 ** 30);
  const request = describeJob("speed", command, f.env);
  const peak = JSON.parse(readFileSync(join(f.state, "queue.json"), "utf8")).peaks[request.key];
  assert.ok(peak > 0, "the timed scope saved a memory peak");
  const repeat = await queue.enter(request);
  assert.equal(queue.list()[0].need, peak);
  await repeat.release();
  const events = join(f.root, "events");
  writeFileSync(events, "oom_kill 1\n");
  Object.assign(f.env, { KIT_BG_MEMORY_EVENTS: events });
  f.run("go", "first", "--max", "10", "--", "bash", "-c", "exit 137");
  await until(() => existsSync(join(f.jobs, "first", "exit")));
  assert.ok(existsSync(join(f.jobs, "first", "oom")));
  assert.match(readFileSync(join(f.jobs, "first", "log"), "utf8"), /memory cap stopped this job/);
  Object.assign(f.env, { KIT_BG_MEMORY_EVENTS: undefined });
  assert.equal(f.run("go", "other", "--max", "2", "--", "sleep", "30").status, 75);
  await until(() => existsSync(join(f.jobs, "other", "exit")));
  assert.equal(readFileSync(join(f.jobs, "other", "exit"), "utf8").trim(), "143");
  assert.match(readFileSync(join(f.jobs, "other", "log"), "utf8"), /time limit \(2s\) ended this job/);
});

linuxTest("stopping an unstarted job leaves a stop result without claiming it timed out", async t => {
  const f = commandFixture(t);
  const queue = queueFor(f.env, () => roomy);
  const place = await queue.enter({ ...normal, folder: f.root });
  assert.equal(f.run("go", "first", "--", "true").status, 75);
  await until(() => readFileSync(join(f.jobs, "first", "log"), "utf8").includes("waiting"));
  assert.equal(f.run("bg", "--stop", "first").status, 0);
  const stopped = f.run("go", "first");
  assert.equal(stopped.status, 143, stopped.stdout + stopped.stderr);
  assert.doesNotMatch(stopped.stdout, /time limit/);
  await place.release();
});

linuxTest("an existing browser step can finish while a quiet run and a later release both wait", async t => {
  const f = fixture(t);
  f.enable();
  const queue = queueFor(f.env, () => roomy);
  const a = await queue.enter(normal);
  const b = await queue.enter({ ...normal, name: "measure", folder: "/speed" });
  const active = queueFor({ ...f.env, ...a.env }, () => roomy);
  const timing = queueFor({ ...f.env, ...b.env }, () => roomy);
  const abort = new AbortController();
  const quiet = timing.quiet(abort.signal);
  await until(() => queue.list().some((job: { paused: boolean }) => job.paused));
  const pending = queue.enter({ ...normal, name: "release", folder: "/r", release: true, land: "main" }, { signal: abort.signal });
  await until(() => queue.list().length === 3);
  try {
    const done = await active.browser(AbortSignal.timeout(2000));
    await done();
  } finally {
    const settled = Promise.allSettled([pending, quiet]);
    abort.abort();
    await settled;
    await a.release();
    await b.release();
  }
});

linuxTest("missing readings stop the job after a bounded retry and free its place", async t => {
  const f = fixture(t);
  f.enable();
  let attempts = 0;
  const queue = queueFor(f.env, () => {
    if (++attempts <= 3) throw new Error("missing memory.stat");
    return roomy;
  });
  await assert.rejects(queue.enter(normal, { log() {} }), /cannot measure room: missing memory.stat/);
  assert.equal(queue.list().length, 0);
  const next = await queue.enter(normal);
  await next.release();
});

linuxTest("status still shows local jobs when the shared queue cannot be read", t => {
  const f = commandFixture(t);
  const where = { pid: process.pid, started: "1", need: 3 };
  const brokenJobs = [null, {}, { ...where, children: 5 }, { ...where, claims: [null] }, { ...where, need: -1 }];
  for (const broken of ["{", "{}", "null", '{"jobs":[]}', '{"jobs":[],"peaks":[]}', '{"jobs":[],"peaks":{"bad":-1}}',
    ...brokenJobs.map(job => JSON.stringify({ jobs: [job], peaks: {} }))]) {
    writeFileSync(join(f.state, "queue.json"), broken);
    const result = f.run("bg", "--list");
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /queue: cannot read.*damaged/);
    assert.match(result.stdout, /RESULT: ok bg list/);
  }
  const path = join(f.state, "queue.json");
  if (process.getuid?.() !== 0) {
    writeFileSync(path, JSON.stringify({ jobs: [], peaks: {} }));
    chmodSync(path, 0);
    try {
      const result = f.run("bg", "--list");
      assert.equal(result.status, 0, result.stdout + result.stderr);
      assert.match(result.stdout, /cannot read the shared queue \(no permission to read it\)/);
      assert.match(result.stdout, /RESULT: ok bg list/);
    } finally { chmodSync(path, 0o600); }
  }
  rmSync(path);
  mkdirSync(path);
  const result = f.run("bg", "--list");
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /cannot read the shared queue \(a folder is in place of the file\)/);
  assert.match(result.stdout, /RESULT: ok bg list/);
});

linuxTest("stopping a direct command while it waits frees its place and prints one result", async t => {
  const f = commandFixture(t);
  const queue = queueFor(f.env, () => roomy);
  const place = await queue.enter({ ...normal, folder: f.root });
  const commands = join(f.root, "commands");
  mkdirSync(commands);
  writeFileSync(join(commands, "build"), '#!/bin/sh\n# kit: build a project\nexit 42\n', { mode: 0o755 });
  const child = spawn(kit, ["build"], { cwd: f.root, env: { ...f.env, KIT_COMMANDS_DIR: commands } });
  t.after(() => { child.kill(); });
  const exited = once(child, "exit");
  let out = "", err = "";
  child.stdout.on("data", chunk => { out += chunk; });
  child.stderr.on("data", chunk => { err += chunk; });
  await until(() => err.includes("waiting"));
  child.kill("SIGTERM");
  assert.deepEqual(await exited, [143, null]);
  assert.equal(out.match(/^RESULT: /gm)?.length, 1, out);
  await place.release();
  await until(() => queue.list().length === 0);
});

linuxTest("a queued release with missing or low readings lets an existing browser step finish", async t => {
  const f = fixture(t);
  f.enable();
  const queue = queueFor(f.env, () => roomy);
  const a = await queue.enter(normal);
  const abort = new AbortController();
  const release = queueFor(f.env, () => ({ ...roomy, available: 3 }))
    .enter({ ...normal, name: "release", folder: "/r", release: true, land: "main" }, { signal: abort.signal, log() {} });
  try {
    await until(() => queue.list().some((job: { reason?: string }) => job.reason?.includes("memory is low")));
    for (const sample of [() => { throw new Error("no load reading"); }, () => ({ ...roomy, available: 3 }), () => ({ ...roomy, full: 6 })]) {
      const parent = queueFor({ ...f.env, ...a.env }, sample);
      const putDown = await parent.browser(AbortSignal.timeout(2000));
      await putDown();
    }
  } finally {
    abort.abort();
    await assert.rejects(release, /aborted/);
    await a.release();
  }
});

linuxTest("a dead browser waiter no longer makes its parent look idle", async t => {
  const f = fixture(t);
  f.enable();
  const queue = queueFor(f.env, () => roomy);
  const a = await queue.enter(normal);
  const release = await queue.enter({ ...normal, folder: "/r", name: "publish", release: true, land: "main" });
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import { queueFor } from "./job-queue.mjs";
    await queueFor(process.env, () => (${JSON.stringify(roomy)})).browser();`], { env: { ...f.env, ...a.env } });
  t.after(() => { child.kill(); });
  const exit = once(child, "exit");
  await until(() => queue.status().some((line: string) => /waiting.*tests.*release/.test(line)));
  child.kill("SIGKILL");
  await exit;
  assert.equal(queue.list()[0].browserWait, null);
  assert.match(queue.status()[0], /running.*tests/);
  await release.release();
  await a.release();
});

linuxTest("a saved peak survives the handoff from kit go to kit unit", async t => {
  const f = commandFixture(t);
  const commands = join(f.root, "commands");
  mkdirSync(commands);
  writeFileSync(join(commands, "unit"), '#!/bin/sh\n# kit: run tests\ncat "$XDG_STATE_HOME/agent-kit/queue.json" > during\n', { mode: 0o755 });
  const queue = queueFor(f.env, () => roomy);
  const command = ["env", `KIT_COMMANDS_DIR=${commands}`, kit, "unit"];
  const request = describeJob("first", command, f.env);
  await (await queue.enter(request)).release(1);
  f.run("go", "first", "--", ...command);
  await until(() => existsSync(join(f.jobs, "first", "exit")));
  const { jobs } = JSON.parse(readFileSync(join(f.root, "during"), "utf8"));
  assert.equal(jobs[0].need, 1);
  assert.equal(jobs[0].request, undefined);
  for (const kind of ["shots", "specs"]) {
    const wrapped = describeJob("first", [kit, kind, "suite"], f.env);
    const direct = describeJob(kind, ["node", resolve("browser-command.mjs"), "file", "suite"], f.env, kind);
    assert.equal(wrapped.key, direct.key);
  }
});

linuxTest("a full suite inside a shell needs room for 6 GiB before it starts", async t => {
  const f = commandFixture(t);
  const commands = join(f.root, "commands");
  mkdirSync(commands);
  writeFileSync(join(commands, "unit"), '#!/bin/sh\n# kit: run tests\ncat "$XDG_STATE_HOME/agent-kit/queue.json" > during\n', { mode: 0o755 });
  const queue = queueFor(f.env, () => roomy);
  const other = await queue.enter({ ...normal, name: "big", folder: "/other", need: 6 });
  const result = f.run("go", "first", "--", "bash", "-c", `KIT_COMMANDS_DIR="${commands}" "${kit}" unit`);
  assert.equal(result.status, 75, result.stdout + result.stderr);
  const during = join(f.root, "during");
  const log = () => readFileSync(join(f.jobs, "first", "log"), "utf8");
  await until(() => existsSync(during) || log().includes("10 GiB"));
  await other.release();
  assert.match(log(), /10 GiB/);
  await until(() => existsSync(join(f.jobs, "first", "exit")));
  const { jobs } = JSON.parse(readFileSync(during, "utf8"));
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].need, 6);
  assert.equal(queue.list().length, 0);
});

linuxTest("a quiet nested job waits for its sibling to finish", async t => {
  const f = commandFixture(t);
  const queue = queueFor(f.env, () => roomy);
  const a = await queue.enter({ ...normal, folder: f.root });
  Object.assign(f.env, a.env);
  const log = (name: string) => readFileSync(join(f.jobs, name, "log"), "utf8");
  assert.equal(f.run("go", "first", "--", "bash", "-c", "echo ready; exec sleep 30").status, 75);
  await until(() => log("first").includes("ready"));
  f.run("go", "speed", "--quiet", "--", "bash", "-c", "echo measured");
  await until(() => /waiting|measured/.test(log("speed")));
  assert.doesNotMatch(log("speed"), /measured/);
  assert.equal(f.run("bg", "--stop", "first").status, 0);
  await until(() => existsSync(join(f.jobs, "speed", "exit")));
  assert.match(log("speed"), /measured/);
  await a.release();
  assert.equal(queue.list().length, 0);
});

linuxTest("foreground cancellation keeps the folder until a surviving grandchild exits", async t => {
  const f = commandFixture(t);
  const commands = join(f.root, "commands");
  mkdirSync(commands);
  writeFileSync(join(commands, "build"), `#!/bin/bash
# kit: build a project
trap 'exit 143' TERM
bash -c 'trap "echo stopping > stopping" TERM; echo $$ > grandchild; for i in {1..150}; do [[ -f finish ]] && exit; sleep .1; done' &
wait
`, { mode: 0o755 });
  const build = spawn(kit, ["build"], { cwd: f.root, env: { ...f.env, KIT_COMMANDS_DIR: commands } });
  const exited = once(build, "exit");
  const queue = queueFor(f.env, () => roomy);
  try {
    await until(() => existsSync(join(f.root, "grandchild")) && queue.list()[0]?.worker);
    build.kill("SIGTERM");
    await until(() => existsSync(join(f.root, "stopping")) || !queue.list().length);
    assert.equal(queue.list().length, 1);
    assert.equal(f.run("go", "other", "--", "true").status, 75);
    await until(() => readFileSync(join(f.jobs, "other", "log"), "utf8").includes("using this folder"));
    assert.ok(existsSync(join(f.root, "stopping")));
  } finally { writeFileSync(join(f.root, "finish"), ""); build.kill("SIGTERM"); }
  assert.deepEqual(await exited, [143, null]);
  await until(() => existsSync(join(f.jobs, "other", "exit")));
  assert.equal(queue.list().length, 0);
});

linuxTest("saved memory estimates keep recent runs and never forget a job over the limit", async t => {
  const f = fixture(t);
  f.enable();
  const path = join(f.state, "queue.json");
  const peaks = Object.fromEntries(Array.from({ length: 1024 }, (_, i) => ["job" + i, 1]));
  writeFileSync(path, JSON.stringify({ jobs: [], anonymous: true, peaks: { blocked: 10, ...peaks } }));
  const queue = queueFor(f.env, () => roomy);
  await (await queue.enter({ ...normal, key: "job0" })).release(2);
  await (await queue.enter({ ...normal, key: "new" })).release(3);
  const saved = JSON.parse(readFileSync(path, "utf8")).peaks;
  assert.equal(Object.keys(saved).length, 1025);
  assert.equal(saved.blocked, 10);
  assert.equal(saved.job0, 2);
  assert.equal(saved.job1, undefined);
  assert.equal(saved.new, 3);
  const again = await queue.enter({ ...normal, key: "job1" });
  assert.equal(queue.list()[0].need, normal.need);
  await again.release();
});

linuxTest("an old cache-heavy peak cannot leave a job waiting forever", async t => {
  const f = fixture(t);
  f.enable();
  writeFileSync(join(f.state, "queue.json"), JSON.stringify({ jobs: [], peaks: { tests: 11 } }));
  const queue = queueFor(f.env, () => roomy);
  const place = await queue.enter(normal, { signal: AbortSignal.timeout(2000) });
  assert.equal(queue.list()[0].need, normal.need);
  await place.release(11);
  await assert.rejects(queue.enter(normal, { signal: AbortSignal.timeout(2000) }), /tests .*editor.*10 GiB.*peaks[.]tests in .*queue.json/);
  assert.equal(queue.list().length, 0);
  const path = join(f.state, "queue.json");
  const saved = JSON.parse(readFileSync(path, "utf8"));
  assert.equal(saved.peaks.tests, 11);
  delete saved.peaks.tests;
  writeFileSync(path, JSON.stringify(saved));
  const retry = await queue.enter(normal, { signal: AbortSignal.timeout(2000) });
  assert.equal(queue.list()[0].need, normal.need);
  await retry.release();
});

linuxTest("a damaged queue stops a direct command with a recovery message", t => {
  const f = commandFixture(t);
  writeFileSync(join(f.state, "queue.json"), "{");
  const result = f.run("unit");
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /RESULT: fail .*queue[.]json.*repair/i);
});

linuxTest("nested foreground cancellation keeps the larger place and holds a sibling until grandchildren exit", async t => {
  const f = commandFixture(t);
  const commands = join(f.root, "commands");
  mkdirSync(commands);
  writeFileSync(join(commands, "unit"), `#!/bin/bash
# kit: run a suite
trap 'exit 143' TERM
bash -c 'trap "echo stopping > stopping" TERM; touch ready; for i in {1..150}; do [[ -f finish ]] && exit; sleep .1; done' &
wait
`, { mode: 0o755 });
  const queue = queueFor(f.env, () => roomy);
  const parent = await queue.enter(normal);
  Object.assign(f.env, parent.env);
  const build = spawn(kit, ["unit"], { cwd: f.root, env: { ...f.env, KIT_COMMANDS_DIR: commands } });
  const exited = once(build, "exit");
  try {
    await until(() => existsSync(join(f.root, "ready")));
    build.kill("SIGTERM");
    await until(() => existsSync(join(f.root, "stopping")) || queue.list()[0].need === 3);
    f.run("go", "other", "--", "touch", "ran");
    const log = () => readFileSync(join(f.jobs, "other", "log"), "utf8");
    await until(() => log().includes("waiting") || existsSync(join(f.root, "ran")));
    assert.equal(queue.list()[0].need, 6);
    assert.ok(existsSync(join(f.root, "stopping")));
    assert.match(log(), /waiting for another nested job/);
    assert.ok(!existsSync(join(f.root, "ran")));
  } finally { writeFileSync(join(f.root, "finish"), ""); build.kill("SIGTERM"); await parent.release(); }
  assert.deepEqual(await exited, [143, null]);
  await until(() => existsSync(join(f.root, "ran")));
});

linuxTest("a nested scope using 5 GiB counts once while it asks for quiet", async t => {
  const f = commandFixture(t);
  const probe = join(f.root, "room.mjs");
  writeFileSync(probe, `
    const previous = fs.readFileSync;
    fs.readFileSync = function(path, ...args) {
      if (path === "/proc/self/cgroup") return "0::/user.slice/user-${process.getuid()}.slice/user@${process.getuid()}.service/app.slice/app-kitjobs.slice/run-nested.scope";
      if (/\\/(run-nested.scope|app-kitjobs.slice)\\/memory.stat$/.test(path)) return "anon ${5 * 2 ** 30}";
      return previous(path, ...args);
    };
    syncBuiltinESMExports();
  `, { flag: "a" });
  const queue = queueFor(f.env, () => roomy);
  const parent = await queue.enter({ ...normal, need: 6 });
  Object.assign(f.env, parent.env);
  const action = `
    import { queueFor } from "${resolve("job-queue.mjs")}";
    const queue = queueFor();
    const resume = await queue.quiet(AbortSignal.timeout(2000));
    console.log("quiet at", queue.list()[0].used);
    await resume();`;
  f.run("go", "first", "--", process.execPath, "--input-type=module", "-e", action);
  await until(() => existsSync(join(f.jobs, "first", "exit")));
  const log = readFileSync(join(f.jobs, "first", "log"), "utf8");
  assert.match(log, /quiet at 5\b/);
  await parent.release();
});

linuxTest("a killed foreground wrapper cannot start work before it saves the worker", async t => {
  const f = commandFixture(t);
  const commands = join(f.root, "commands");
  mkdirSync(commands);
  writeFileSync(join(commands, "build"), "#!/bin/sh\n# kit: build a project\ntouch ran; exec sleep 4\n", { mode: 0o755 });
  const lock = join(f.root, "take-lock");
  // The third lock saves the new group, after entering the queue and checking room.
  writeFileSync(lock, `#!/bin/sh
echo take >> count
if [ "$(wc -l < count)" = 3 ]; then
  exec flock -x "$4" sh -c 'touch locked; for i in $(seq 1 50); do test -e finish && break; sleep .1; done'
fi
exec flock "$@"
`, { mode: 0o755 });
  const build = spawn(kit, ["build"], { cwd: f.root, env: { ...f.env, KIT_COMMANDS_DIR: commands, KIT_FLOCK: lock } });
  const queue = queueFor(f.env, () => roomy);
  try {
    await until(() => existsSync(join(f.root, "locked")));
    const [job] = queue.list();
    assert.ok(Number.isSafeInteger(job.pid) && job.pid > 1);
    assert.equal(job.worker, undefined);
    process.kill(job.pid, "SIGKILL");
    await until(() => !queue.list().length);
    writeFileSync(join(f.root, "finish"), "");
    const next = await queue.enter({ ...normal, folder: f.root }, { signal: AbortSignal.timeout(2000) });
    assert.ok(!existsSync(join(f.root, "ran")));
    await next.release();
  } finally { writeFileSync(join(f.root, "finish"), ""); build.kill("SIGTERM"); }
});

test("a paused landing waits its turn behind a release unless the release needs its folder", () => {
  const landing = { ...normal, paused: true, land: "dev" };
  const release = { ...normal, folder: "/publish", name: "publish", release: true, land: "main" };
  assert.match(held({}, [release], landing), /release publish goes first/);
  assert.equal(held({}, [{ ...release, folder: landing.folder }], landing), null);
  assert.equal(held({}, [release], { ...landing, project: "other" }), null);
});

linuxTest("a short landing cannot lower the estimate for a later full or nested landing", async t => {
  const f = fixture(t);
  f.enable();
  const queue = queueFor(f.env, () => roomy);
  const request = describeJob("land", ["kit", "pr"], f.env);
  await (await queue.enter(request)).release(7);
  await (await queue.enter(request)).release(0.5);
  const place = await queue.enter(request);
  assert.equal(queue.list()[0].need, 7);
  await place.release();
  const script = await queue.enter(normal);
  const nested = queueFor({ ...f.env, ...script.env }, () => roomy);
  const done = await nested.landing(request);
  assert.equal(queue.list()[0].need, 7);
  await done();
  await script.release();
});

linuxTest("a standalone review retries missing readings and defers if they stay missing", async t => {
  const f = fixture(t);
  f.enable();
  for (const failures of [1, 3]) {
    let count = 0;
    const queue = queueFor(f.env, () => {
      if (++count <= failures) throw new Error("missing reading");
      return roomy;
    });
    const result = queue.enter({ ...normal, review: true }, { log() {} });
    if (failures === 1) await (await result).release();
    else await assert.rejects(result, /review deferred for GM.*missing reading.*evidence none/);
    assert.equal(count, failures === 1 ? 2 : 3);
    assert.equal(queue.list().length, 0);
  }
});

test("paused memory outside the Kit slice still counts while a conflicting landing runs", () => {
  const waiting = { ...normal, paused: true, land: "dev", used: 4, need: 6, outside: 4 };
  const landing = { ...running, land: "dev", need: 3, used: 3 };
  const other = { ...normal, name: "other", project: "other", folder: "/other" };
  assert.match(held({ anon: 3 }, [waiting, landing], other), /10 GiB/);
  assert.equal(held({ anon: 3 }, [waiting, landing], { ...other, need: 2.9 }), null);
  assert.equal(held({ anon: 3 }, [waiting], { ...other, need: 0.9 }), null);
});

linuxTest("a nested background job waits for another folder and keeps it until the command exits", async t => {
  const f = commandFixture(t);
  const target = mkdtempSync(join(tmpdir(), "kit-queue-target-"));
  t.after(() => rmSync(target, { recursive: true, force: true }));
  const queue = queueFor(f.env, () => roomy);
  const parent = await queue.enter({ ...normal, folder: f.root });
  const busy = await queue.enter({ ...normal, folder: target, name: "busy" });
  Object.assign(f.env, parent.env);
  const result = f.run("bg", "first", "--cwd", target, "--", "sh", "-c", "touch ready; exec sleep 30");
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const log = () => readFileSync(join(f.jobs, "first", "log"), "utf8");
  await until(() => log().includes("waiting") || existsSync(join(target, "ready")));
  assert.match(log(), /waiting.*busy.*folder/);
  assert.ok(!existsSync(join(target, "ready")));
  assert.match(queue.status()[0], /waiting.*busy.*folder/);
  // A second script asking for the first one's folder would leave both waiting forever.
  Object.assign(f.env, busy.env);
  const owner = queueFor(f.env, () => roomy);
  await assert.rejects(owner.quiet(AbortSignal.timeout(1500)), /quiet.*folder/);
  assert.equal(f.run("bg", "other", "--cwd", f.root, "--", "true").status, 0);
  await until(() => existsSync(join(f.jobs, "other", "exit")));
  assert.match(readFileSync(join(f.jobs, "other", "log"), "utf8"), /would wait for each other's folders/);
  await busy.release();
  await until(() => existsSync(join(target, "ready")));
  await parent.release();
  const next = queue.enter({ ...normal, folder: target, name: "next" }, { log() {}, signal: AbortSignal.timeout(10000) });
  await until(() => queue.list().some((j: { name: string; reason: string }) => j.name === "next" && j.reason !== "checking room"));
  const reason = queue.list().find((j: { name: string }) => j.name === "next").reason;
  assert.equal(f.run("bg", "--stop", "first").status, 0);
  await (await next).release();
  assert.match(reason, /folder/);
});

linuxTest("a queued release behind a paused folder lets another job finish its browser step", async t => {
  const f = fixture(t);
  f.enable();
  const queue = queueFor(f.env, () => roomy);
  const a = await queue.enter(normal);
  const b = await queue.enter({ ...normal, name: "other", folder: "/other", need: 6 });
  const script = queueFor({ ...f.env, ...a.env }, () => roomy);
  const browser = queueFor({ ...f.env, ...b.env }, () => roomy);
  const abort = new AbortController();
  const paused = script.landing({ ...normal, land: "dev", need: 6 }, abort.signal);
  await until(() => queue.list()[0].paused);
  const release = queue.enter({ ...normal, name: "publish", release: true, land: "main" }, { signal: abort.signal, log() {} });
  try {
    await until(() => queue.list()[2]?.reason?.includes("folder"));
    const done = await browser.browser(AbortSignal.timeout(2000));
    await done();
  } finally {
    const stopped = Promise.allSettled([paused, release]);
    abort.abort();
    await stopped;
    await b.release();
    await a.release();
  }
});

linuxTest("a landing's own estimate covers checks with an old over-limit peak", async t => {
  const f = fixture(t);
  f.enable();
  const queue = queueFor(f.env, () => roomy);
  const request = describeJob("u", ["kit", "unit"], f.env);
  await (await queue.enter(request)).release(11);
  for (const flags of [{ land: "dev" }, { dryRun: true }]) {
    const a = await queue.enter({ ...normal, ...flags, need: 6 });
    const nested = queueFor({ ...f.env, ...a.env }, () => roomy);
    await nested.reserve(request);
    const resume = await nested.reserve({ ...request, quiet: true });
    assert.ok(queue.list()[0].quiet);
    await resume();
    await a.release();
  }
});

linuxTest("a missing flock stops queued commands", t => {
  const f = commandFixture(t);
  Object.assign(f.env, { KIT_FLOCK: join(f.root, "absent") });
  const result = f.run("unit");
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /^RESULT: fail .*needs flock/m);
});

linuxTest("a nested browser keeps its claim and lock when its wrapper dies", async t => {
  const f = commandFixture(t);
  const queue = queueFor(f.env, () => roomy);
  const parent = await queue.enter({ ...normal, need: 6, folder: f.root });
  Object.assign(f.env, parent.env);
  const command = 'echo "$PPID" > wrapper; for i in {1..150}; do test -e finish && break; sleep .1; done';
  f.run("go", "first", "--browser", "--", "bash", "-c", command);
  const available = () => spawnSync("flock", ["-n", join(f.state, "browser-run.lock"), "true"]).status === 0;
  try {
    await until(() => existsSync(join(f.root, "wrapper")) && !!readFileSync(join(f.root, "wrapper"), "utf8").trim());
    const pid = Number(readFileSync(join(f.root, "wrapper"), "utf8"));
    assert.ok(pid > 1 && queue.list()[0].claims[0].pid === pid);
    assert.ok(!available());
    process.kill(pid, "SIGKILL");
    await until(() => !kitJobProcess(pid));
    const other = queue.enter({ ...normal, browser: true, name: "other", folder: "/other" }, { log() {}, signal: AbortSignal.timeout(10000) });
    await until(() => queue.list().some((j: { name: string; reason: string }) => j.name === "other" && j.reason !== "checking room"));
    const reason = queue.list()[1].reason;
    const locked = !available();
    writeFileSync(join(f.root, "finish"), "");
    await (await other).release();
    assert.match(reason ?? "", /browser/);
    assert.ok(locked);
    await until(available);
  } finally { writeFileSync(join(f.root, "finish"), ""); await parent.release(); }
});

linuxTest("a nested job saves a late peak after the parent has finished", async t => {
  const f = commandFixture(t);
  writeFileSync(join(f.root, "room.mjs"), `
    const previous = fs.readFileSync;
    fs.readFileSync = function(path, ...args) {
      if (path === "/proc/self/cgroup") return "0::/user.slice/user-${process.getuid()}.slice/user@${process.getuid()}.service/app.slice/app-kitjobs.slice/run-" + (process.env.INNER ? "child" : "parent") + ".scope";
      if (String(path).endsWith("run-parent.scope/memory.stat")) return "anon " + (fs.existsSync("late") ? 0 : 1073741824);
      if (String(path).endsWith("run-child.scope/memory.stat")) return "anon " + (fs.existsSync("late") ? 5368709120 : 0);
      return previous(path, ...args);
    };
    syncBuiltinESMExports();
  `, { flag: "a" });
  const command = ["bash", "-c", `INNER=1 "${kit}" go other -- bash -c 'for i in {1..100}; do test -e late && break; sleep .1; done; sleep .4'; exit 0`];
  f.run("go", "first", "--", ...command);
  await until(() => existsSync(join(f.jobs, "first", "exit")));
  writeFileSync(join(f.root, "late"), "");
  await until(() => existsSync(join(f.jobs, "other", "exit")));
  const queue = queueFor(f.env, () => roomy);
  const place = await queue.enter(describeJob("first", command, f.env));
  assert.equal(queue.list()[0].need, 5);
  await place.release();
});

linuxTest("a nested list command in its own scope needs no heavy job reservation", async t => {
  const f = commandFixture(t);
  writeFileSync(join(f.root, "room.mjs"), `
    const previous = fs.readFileSync;
    fs.readFileSync = function(path, ...args) {
      if (path === "/proc/self/cgroup") return "0::/user.slice/user-${process.getuid()}.slice/user@${process.getuid()}.service/app.slice/app-kitjobs.slice/run-list.scope";
      if (String(path).endsWith("run-list.scope/memory.stat")) return "anon 1024";
      return previous(path, ...args);
    };
    syncBuiltinESMExports();
  `, { flag: "a" });
  const commands = join(f.root, "commands");
  mkdirSync(commands);
  writeFileSync(join(commands, "unit"), '#!/bin/sh\n# kit: list tests\necho "RESULT: ok listed"\n', { mode: 0o755 });
  f.run("go", "first", "--", "bash", "-c",
    `KIT_GO_WAIT_MS=5000 "${kit}" go other -- env KIT_COMMANDS_DIR="${commands}" "${kit}" unit --list`);
  await until(() => existsSync(join(f.jobs, "first", "exit")));
  const log = readFileSync(join(f.jobs, "other", "log"), "utf8");
  assert.doesNotMatch(log, /lost its place/);
  assert.match(log, /RESULT: ok listed/);
  assert.equal(readFileSync(join(f.jobs, "other", "exit"), "utf8").trim(), "0");
  assert.equal(queueFor(f.env, () => roomy).list().length, 0);
});

linuxTest("nested specs keep both browser locks until the last surviving test exits", async t => {
  const f = commandFixture(t);
  const commands = join(f.root, "commands");
  mkdirSync(commands);
  writeFileSync(join(commands, "specs"), `#!/bin/bash
# kit: run the browser tests
trap 'exit 143' TERM
bash -c 'trap "touch stopping" TERM; touch ready; for i in {1..150}; do test -e finish && exit; sleep .1; done' &
wait
`, { mode: 0o755 });
  const queue = queueFor(f.env, () => roomy);
  const parent = await queue.enter({ ...normal, need: 6, folder: f.root });
  const specs = spawn(kit, ["specs"], { cwd: f.root, env: { ...f.env, ...parent.env, KIT_COMMANDS_DIR: commands } });
  const exited = once(specs, "exit");
  let messages = "";
  specs.stderr.on("data", chunk => { messages += chunk; });
  try {
    await until(() => existsSync(join(f.root, "ready")));
    specs.kill("SIGTERM");
    await until(() => existsSync(join(f.root, "stopping")));
    await until(() => messages.includes("waiting for the remaining tests to exit before releasing the browser"));
    const next = queue.enter({ ...normal, folder: "/other", browser: true, name: "next" }, { log() {}, signal: AbortSignal.timeout(10000) });
    await until(() => queue.list().some((j: { name: string; reason: string }) => j.name === "next" && j.reason !== "checking room"));
    const reason = queue.list()[1].reason;
    const lock = join(f.state, "browser-run.lock");
    const blocked = spawnSync("flock", ["-n", lock, "true"]).status;
    writeFileSync(join(f.root, "finish"), "");
    await (await next).release();
    assert.match(reason ?? "", /browser/);
    assert.equal(blocked, 1);
    assert.equal(spawnSync("flock", ["-n", lock, "true"]).status, 0);
  } finally { writeFileSync(join(f.root, "finish"), ""); specs.kill("SIGTERM"); await exited; await parent.release(); }
});

linuxTest("a foreground command explains why it waits for a leftover process and protects the folder", async t => {
  const f = commandFixture(t);
  const commands = join(f.root, "commands");
  mkdirSync(commands);
  writeFileSync(join(commands, "build"), `#!/bin/bash
# kit: build a project
(for i in {1..100}; do test -e finish && exit; sleep .1; done) >/dev/null 2>&1 &
echo "RESULT: ok build"
`, { mode: 0o755 });
  const build = spawn(kit, ["build"], { cwd: f.root, env: { ...f.env, KIT_COMMANDS_DIR: commands } });
  const exited = once(build, "exit");
  let messages = "", output = "";
  build.stderr.on("data", chunk => { messages += chunk; });
  build.stdout.on("data", chunk => { output += chunk; });
  try {
    await until(() => messages.includes("waiting for the remaining processes of build"));
    assert.equal(build.exitCode, null);
    assert.equal(f.run("go", "other", "--", "true").status, 75);
    await until(() => readFileSync(join(f.jobs, "other", "log"), "utf8").includes("using this folder"));
  } finally { writeFileSync(join(f.root, "finish"), ""); }
  assert.deepEqual(await exited, [0, null]);
  assert.match(output, /RESULT: ok build/);
  await until(() => existsSync(join(f.jobs, "other", "exit")));
  assert.equal(queueFor(f.env, () => roomy).list().length, 0);
});

linuxTest("an existing browser step can finish if a quiet release no longer fits", async t => {
  const f = fixture(t);
  f.enable();
  let room = roomy;
  const queue = queueFor(f.env, () => room);
  const a = await queue.enter(normal);
  const b = await queue.enter({ ...normal, folder: "/r", name: "publish", release: true, land: "main", need: 6 });
  const active = queueFor({ ...f.env, ...a.env }, () => room);
  const release = queueFor({ ...f.env, ...b.env }, () => room);
  room = { ...roomy, available: 16 };
  const quiet = release.quiet(AbortSignal.timeout(6000));
  try {
    await until(() => queue.list()[1].paused);
    const done = await active.browser(AbortSignal.timeout(2000));
    await done();
  } finally {
    await a.release();
    await (await quiet)();
    await b.release();
  }
});

linuxTest("a foreground PR keeps quiet while timing tests survive its worker", async t => {
  const f = commandFixture(t);
  const commands = join(f.root, "commands");
  mkdirSync(commands);
  writeFileSync(join(commands, "pr"), `#!/usr/bin/env node
// kit: check a project
import { queueFor } from "${resolve("job-queue.mjs")}";
import { spawn } from "node:child_process";
await queueFor().quiet();
spawn("bash", ["-c", "echo $PPID > ready; for i in {1..100}; do test -e finish && break; sleep .1; done"]);
setInterval(() => {}, 1000);
`, { mode: 0o755 });
  const pr = spawn(kit, ["pr"], { cwd: f.root, env: { ...f.env, KIT_COMMANDS_DIR: commands } });
  const exit = once(pr, "exit");
  const queue = queueFor(f.env, () => roomy);
  try {
    const ready = join(f.root, "ready");
    await until(() => existsSync(ready) && !!readFileSync(ready, "utf8").trim());
    const pid = Number(readFileSync(ready, "utf8"));
    assert.ok(pid > 1 && pid === queue.list()[0].worker.pid);
    process.kill(pid, "SIGKILL");
    await until(() => !kitJobProcess(pid));
    const other = queue.enter({ ...normal, folder: "/other", project: "other", name: "next" }, { log() {}, signal: AbortSignal.timeout(10000) });
    await until(() => queue.list().some((j: { name: string; reason: string }) => j.name === "next" && j.reason !== "checking room"));
    const reason = queue.list()[1].reason;
    writeFileSync(join(f.root, "finish"), "");
    await (await other).release();
    assert.match(reason ?? "", /quiet/);
  } finally { writeFileSync(join(f.root, "finish"), ""); pr.kill("SIGTERM"); await exit; }
});

linuxTest("a shell wrapping a PR shares the highest measured peak with direct landings", async t => {
  const f = commandFixture(t);
  const commands = join(f.root, "commands");
  mkdirSync(commands);
  writeFileSync(join(commands, "pr"), '#!/bin/sh\n# kit: check a project\nsleep .3\necho "RESULT: ok landing"\n', { mode: 0o755 });
  writeFileSync(join(f.root, "room.mjs"), `
    const previous = fs.readFileSync;
    fs.readFileSync = function(path, ...args) {
      if (path === "/proc/self/cgroup") return "0::/user.slice/user-${process.getuid()}.slice/user@${process.getuid()}.service/app.slice/app-kitjobs.slice/run-wrapper.scope";
      if (String(path).endsWith("run-wrapper.scope/memory.stat")) return "anon " + fs.readFileSync("peak", "utf8");
      return previous(path, ...args);
    };
    syncBuiltinESMExports();
  `, { flag: "a" });
  const shell = ["bash", "-c", `KIT_COMMANDS_DIR="${commands}" "${kit}" pr`];
  for (const [name, peak] of [["first", 8], ["other", 0.5]] as const) {
    writeFileSync(join(f.root, "peak"), String(peak * 2 ** 30));
    f.run("go", name, "--", ...shell);
    await until(() => existsSync(join(f.jobs, name, "exit")));
    assert.equal(readFileSync(join(f.jobs, name, "exit"), "utf8").trim(), "0");
  }
  const queue = queueFor(f.env, () => roomy);
  for (const command of [[kit, "pr"], shell]) {
    const place = await queue.enter(describeJob("repeat", command, f.env));
    assert.equal(queue.list()[0].need, 8);
    await place.release();
  }
});

linuxTest("a foreground command keeps its result when the queue breaks during the run", t => {
  const f = commandFixture(t);
  const commands = join(f.root, "commands");
  mkdirSync(commands);
  writeFileSync(join(commands, "build"), '#!/bin/sh\n# kit: build a project\necho "{" > "$XDG_STATE_HOME/agent-kit/queue.json"\necho "RESULT: ok build"\n', { mode: 0o755 });
  Object.assign(f.env, { KIT_COMMANDS_DIR: commands });
  const result = f.run("build");
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(result.stdout.trim(), "RESULT: ok build");
  assert.match(result.stderr, /could not update the shared queue/);
  assert.doesNotMatch(result.stderr, /\n\s+at /);
});

linuxTest("a review defers for a shortage or folder conflict while help stays available", async t => {
  const f = commandFixture(t);
  const low = queueFor(f.env, () => ({ ...roomy, available: 9 }));
  await assert.rejects(low.enter({ ...normal, review: true }), /review deferred for GM.*8 GiB.*evidence none/);
  assert.equal(low.list().length, 0);
  const queue = queueFor(f.env, () => roomy);
  const place = await queue.enter({ ...normal, folder: f.root });
  await assert.rejects(queue.enter({ ...normal, folder: f.root, review: true }), /review deferred for GM.*folder.*retry when the queue has room.*evidence none/);
  for (const command of ["pr", "unit"]) {
    const result = f.run(command, "--help");
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /Usage: kit/);
    assert.doesNotMatch(result.stderr, /waiting because/);
  }
  await place.release();
  assert.equal(queue.list().length, 0);
});

for (const mode of ["socket", "holder", "siblings"] as const)
linuxTest(`read-only PR checks hand over the browser after the suite exits (${mode})`, async t => {
  const f = commandFixture(t);
  const writable = join(f.root, "work");
  mkdirSync(writable);
  const sandbox = ["--ro-bind", "/", "/", "--dev-bind", "/dev", "/dev", "--bind", writable, writable];
  if (spawnSync("bwrap", [...sandbox, "true"], { env: f.env }).status !== 0) return t.skip("needs bubblewrap");
  // @ts-expect-error The browser request helper has no TypeScript declarations.
  const { withBrowserRequests } = await import("../browser-requests.mjs");
  // @ts-expect-error The lock helper has no TypeScript declarations.
  const { kitMachineLock } = await import("../kit-lib.mjs");
  const queue = queueFor(f.env, () => roomy);
  const place = await queue.enter({ ...normal, folder: f.root, need: 6, land: "dev" });
  const env = { ...f.env, ...place.env };
  const finish = () => writeFileSync(join(writable, "finish"), "");
  let requests = 0;
  const take = (signal?: AbortSignal) => {
    requests++;
    return kitMachineLock("browser-run", { env, signal });
  };
  const suite = `
    if ( : >> "$XDG_STATE_HOME/agent-kit/queue.json" ) 2>/dev/null; then exit 1; fi
    (touch ready; for i in {1..100}; do test -e finish && break; sleep .1; done; echo first >> order) >/dev/null 2>&1 &
    kill -KILL $$
  `;
  // Both siblings share the check's process group. Only the first one's tests
  // should delay the second request. Neither step can write to the queue.
  const siblings = `
    "$1" "$2" bash -c "$3" &
    first=$!
    for i in {1..200}; do test -e ready && break; sleep .02; done
    "$1" "$2" bash -c 'if ( : >> "$XDG_STATE_HOME/agent-kit/queue.json" ) 2>/dev/null; then exit 1; fi; echo second >> order'
    wait "$first"
  `;
  const run = async (extra: NodeJS.ProcessEnv, release?: () => Promise<void>) => {
    const command = [process.execPath, resolve("browser-command.mjs")];
    const args = mode === "siblings" ? ["bash", "-c", siblings, "check", ...command, suite] : [...command, "bash", "-c", suite];
    const check = spawn("bwrap", [...sandbox, ...args], { cwd: writable, env: { ...env, ...extra }, detached: true });
    const exited = once(check, "exit").then(async () => { await release?.(); });
    try {
      await until(() => existsSync(join(writable, "ready")));
      if (mode === "siblings") {
        await until(() => requests === 2);
        finish();
        await until(() => check.exitCode !== null);
        assert.equal(readFileSync(join(writable, "order"), "utf8"), "first\nsecond\n");
      } else {
        await delay(250);
        const other = queue.enter({ ...normal, name: "next", browser: true, folder: "/other" }, { log() {}, signal: AbortSignal.timeout(10000) });
        await until(() => queue.list().some((j: { name: string; reason: string }) => j.name === "next" && j.reason !== "checking room"));
        const reason = queue.list()[1].reason;
        const blocked = spawnSync("flock", ["-n", join(f.state, "browser-run.lock"), "true"]).status;
        finish();
        await (await other).release();
        assert.match(reason ?? "", /browser/);
        assert.equal(blocked, 1);
      }
    } finally {
      finish();
      if (check.exitCode === null && check.signalCode === null) {
        try { process.kill(-check.pid!, "SIGKILL"); } catch { /* The check just exited. */ }
      }
      await exited;
    }
  };
  try {
    if (mode === "holder") {
      const slot = await take();
      await run(slot.env, () => slot.release());
    } else await withBrowserRequests(take, run);
    assert.equal(queue.list()[0].claims.length, 0);
    assert.equal(spawnSync("flock", ["-n", join(f.state, "browser-run.lock"), "true"]).status, 0);
  } finally { await place.release(); }
});
