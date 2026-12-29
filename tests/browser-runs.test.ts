import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { failedSpecs, flakyFiles, isTiming, listedSpecs, nothingSelected, timingList, wholeReport } from "../browser-runs.mjs";
// @ts-expect-error The script is plain JavaScript without declarations.
import { kitMachineLock } from "../kit-lib.mjs";
// @ts-expect-error The script is plain JavaScript without declarations.
import { withBrowserRequests } from "../browser-requests.mjs";

function state(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "kit-browser-runs-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const { KIT_BROWSER_HOLDER, KIT_BROWSER_SOCKET, ...env } = process.env;
  return { directory, env: { ...env, XDG_STATE_HOME: directory }, lock: join(directory, "agent-kit/browser-run.lock") };
}

test("the specs command's output is read: its --list selection, and each failed file with its first failed test", () => {
  assert.deepEqual(listedSpecs([
    "builder run: 2 specs (named, changed or importing a changed file)",
    "tests/native-save/a.spec.ts [default] — changed; imports src/x.ts [import 1]",
    "tests/native-preview/b.spec.ts [default, preview] — named spec",
    "RESULT: ok specs 2 selected (list only)",
  ].join("\n")), ["tests/native-save/a.spec.ts", "tests/native-preview/b.spec.ts"]);
  assert.deepEqual(listedSpecs("RESULT: ok specs none affected\n"), []);
  for (const text of ["RESULT: ok specs none affected\n", "RESULT: ok specs 0 selected (list only)\n"]) assert.equal(nothingSelected(text), true, text);
  for (const text of ["RESULT: ok specs 2 selected (list only)\n", "RESULT: ok specs done\n", ""]) assert.equal(nothingSelected(text), false, text);
  assert.deepEqual(failedSpecs([
    "log: .scratch/kit-specs/run-1/0-default.log",
    "✓ tests/native-save/a.spec.ts (4 passed)",
    "✗ tests/native-save/native-edit-latency.spec.ts: typing stays fast — next keystroke 81 ms against 100",
    "✗ tests/native-save/c.spec.ts: opens the menu",
    "RESULT: fail specs 2 of 3 failed: native-edit-latency.spec.ts, c.spec.ts",
  ].join("\n")), [
    { file: "tests/native-save/native-edit-latency.spec.ts", test: "typing stays fast" },
    { file: "tests/native-save/c.spec.ts", test: "opens the menu" },
  ]);
});

test("timing files come from the settings, by path, file name or name without .spec", () => {
  assert.deepEqual(timingList({}), []);
  assert.deepEqual(timingList({ timing: ["native-edit-latency", "tests/native-save/native-boot-memory.spec.ts"] }),
    ["native-edit-latency", "tests/native-save/native-boot-memory.spec.ts"]);
  for (const bad of ["native-edit-latency", [""], [3], {}]) assert.throws(() => timingList({ timing: bad }), /"timing" in scripts\/agents\/kit\.json must be a list of spec files/);
  const timing = ["native-edit-latency", "native-boot-memory.spec.ts", "tests/native-save/exact.spec.ts"];
  for (const file of ["tests/native-save/native-edit-latency.spec.ts", "tests/native-save/native-boot-memory.spec.ts", "tests/native-save/exact.spec.ts"])
    assert.equal(isTiming(file, timing), true, file);
  for (const file of ["tests/native-save/native-edit-latency-more.spec.ts", "tests/other/exact.spec.ts", "tests/native-save/native-edit.spec.ts"])
    assert.equal(isTiming(file, timing), false, file);
});

test("files flaky three or more times in seven days are named, this project's only, most first", () => {
  const now = Date.parse("2026-10-31T12:00:00Z"), day = 86_400_000;
  const line = (file: string, ago: number, project = "editor") => JSON.stringify({ time: new Date(now - ago).toISOString(), project, file, test: "t", load: 12.5 });
  const text = [
    ...[0, 1, 2, 3].map(n => line("tests/a.spec.ts", n * day)),
    ...[0, 1, 2].map(n => line("tests/b.spec.ts", n * day)),
    line("tests/c.spec.ts", 0), line("tests/c.spec.ts", day),
    line("tests/old.spec.ts", 0), line("tests/old.spec.ts", 8 * day), line("tests/old.spec.ts", 9 * day),
    // A line dated in the future (a clock set wrong) counts for nothing.
    line("tests/c.spec.ts", -day),
    ...[0, 1, 2].map(n => line("tests/other.spec.ts", n * day, "other")),
    "not json", "",
  ].join("\n");
  assert.deepEqual(flakyFiles(text, { project: "editor", now }), [{ file: "tests/a.spec.ts", count: 4 }, { file: "tests/b.spec.ts", count: 3 }]);
  assert.deepEqual(flakyFiles("", { project: "editor", now }), []);
});

test("a failed run counts as whole only when it reported every file it ran", () => {
  const run = ["✓ tests/a.spec.ts (4 passed)", "✗ tests/b.spec.ts: opens — timed out", "RESULT: fail specs 1 of 2 failed: b.spec.ts"].join("\n");
  assert.equal(wholeReport(run, ["tests/a.spec.ts", "tests/b.spec.ts"]), true);
  assert.equal(wholeReport(run, ["tests/a.spec.ts", "tests/b.spec.ts", "tests/c.spec.ts"]), false);
  assert.equal(wholeReport(run), true);
  // A crash part way: one file named, the count says more failed than were named.
  assert.equal(wholeReport("✗ tests/b.spec.ts: opens\nRESULT: fail specs 2 of 2 failed: a.spec.ts, b.spec.ts\n"), false);
  assert.equal(wholeReport("✗ tests/b.spec.ts: opens\nRESULT: fail child failure\n"), false);
  // A ✗ line failedSpecs cannot read would leave that failure unblamed: not whole, even when every file was seen.
  const odd = "✗ tests/x.spec.ts (crashed)\n✗ tests/y.spec.ts: t — e\nRESULT: fail specs 2 of 2 failed\n";
  assert.deepEqual(failedSpecs(odd).map(file => file.file), ["tests/y.spec.ts"]);
  assert.equal(wholeReport(odd, ["tests/x.spec.ts", "tests/y.spec.ts"]), false);
  assert.equal(wholeReport(odd), false);
});

// A lock holder made the way kitMachineLock holds one: flock with the file saying "<pid> <owner>".
async function holder(t: TestContext, lock: string, owner: string, seconds = "30") {
  mkdirSync(join(lock, ".."), { recursive: true });
  const child = spawn("flock", ["-o", "-x", lock, "sleep", seconds]);
  t.after(() => { child.kill(); });
  for (let i = 0; i < 100 && spawnSync("flock", ["-n", lock, "true"]).status === 0; i++) await delay(20);
  writeFileSync(lock, `${child.pid} ${owner}\n`);
  return child;
}
const held = (lock: string) => spawnSync("flock", ["-n", lock, "true"]).status !== 0;

test("a browser command refuses an inherited flock but accepts an open unlocked descriptor", { skip: process.platform !== "linux" }, t => {
  const s = state(t);
  mkdirSync(join(s.lock, ".."), { recursive: true });
  const command = [process.execPath, "browser-command.mjs", "echo", "started"];
  const run = (...args: string[]) => spawnSync("timeout", ["-k", "1", "3", ...args, ...command], { env: s.env, encoding: "utf8" });
  const locked = run("flock", s.lock);
  assert.equal(locked.status, 1, locked.stdout + locked.stderr);
  assert.match(locked.stderr, /parent.*browser lock.*without flock/i);
  assert.equal(locked.stdout, "");
  const open = run("bash", "-c", 'exec 9>>"$0"; "$@"', s.lock);
  assert.equal(open.status, 0, open.stdout + open.stderr);
  assert.equal(open.stdout, "started\n");
});

test("a killed browser client hands the lock to the next check and a cancelled wait leaves no holder", async t => {
  const s = state(t);
  const waits: string[] = [];
  const take = (signal?: AbortSignal) => kitMachineLock("browser-run", { owner: "lead", env: s.env, signal,
    onWait: (who: string) => waits.push(who) });
  await withBrowserRequests(take, async (route: NodeJS.ProcessEnv) => {
    const env = { ...s.env, ...route };
    const client = spawn(process.execPath, ["--input-type=module", "-e",
      'import {kitMachineLock} from "./kit-lib.mjs"; await kitMachineLock("browser-run"); console.log("ready")'], { env });
    t.after(() => { client.kill(); });
    await new Promise<void>((ready, reject) => {
      client.stdout.once("data", () => ready());
      client.once("exit", () => reject(new Error("the client failed to take the slot")));
    });
    assert.ok(held(s.lock));
    const next = kitMachineLock("browser-run", { env });
    for (let i = 0; i < 100 && !waits.length; i++) await delay(20);
    assert.deepEqual(waits, ["lead"]);
    client.kill("SIGKILL");
    const slot = await next;
    assert.ok(held(s.lock));
    await slot.release();
    assert.equal(held(s.lock), false);
  });
  const first = await take();
  try {
    let cancelled;
    await withBrowserRequests(take, async (route: NodeJS.ProcessEnv) => {
      cancelled = assert.rejects(kitMachineLock("browser-run", { env: { ...s.env, ...route } }));
      for (let i = 0; i < 100 && waits.length < 2; i++) await delay(20);
      assert.equal(waits.length, 2);
    });
    await cancelled;
    assert.ok(held(s.lock));
  } finally { await first.release(); }
  assert.equal(held(s.lock), false);
});

test("a missing parent stops a browser command with an explanation", t => {
  const s = state(t);
  const result = spawnSync(process.execPath, ["browser-command.mjs", "true"], {
    env: { ...s.env, KIT_BROWSER_SOCKET: join(s.directory, "gone") }, encoding: "utf8",
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /browser step did not start/);
  assert.doesNotMatch(result.stderr, /ENOENT/);
});

test("a browser command stops when the check that owns its lock ends", async t => {
  const s = state(t);
  let exit: Promise<number | null> | undefined;
  await withBrowserRequests(() => kitMachineLock("browser-run", { env: s.env }), async (route: NodeJS.ProcessEnv) => {
    const child = spawn(process.execPath, ["browser-command.mjs", process.execPath, "-e",
      'console.log("ready"); setTimeout(() => {}, 4000)'], { env: { ...s.env, ...route } });
    t.after(() => { child.kill(); });
    exit = new Promise(done => child.once("exit", done));
    await new Promise<void>((ready, reject) => {
      child.stdout.once("data", () => ready());
      child.once("exit", () => reject(new Error("the browser command never started")));
    });
    assert.ok(held(s.lock));
  });
  assert.equal(await exit, 1);
  assert.equal(held(s.lock), false);
});

test("a machine lock makes the second taker wait, saying whose run it waits for, until the first lets go", async t => {
  const s = state(t), waits: string[] = [];
  const first = await kitMachineLock("browser-run", { owner: "ke-60", env: s.env });
  assert.equal(readFileSync(s.lock, "utf8"), `${process.pid} ke-60\n`);
  assert.equal(held(s.lock), true);
  let taken = false;
  const second = kitMachineLock("browser-run", { owner: "ke-88", env: s.env, onWait: (owner: string) => waits.push(owner) })
    .then((lock: { release: () => void }) => { taken = true; return lock; });
  await delay(300);
  assert.equal(taken, false);
  assert.deepEqual(waits, ["ke-60"]);
  first.release();
  const lock = await second;
  assert.deepEqual(waits, ["ke-60"]);
  assert.equal(readFileSync(s.lock, "utf8"), `${process.pid} ke-88\n`);
  // A second release of the first lock leaves the new owner's alone.
  first.release();
  assert.equal(readFileSync(s.lock, "utf8"), `${process.pid} ke-88\n`);
  await lock.release();
  assert.equal(readFileSync(s.lock, "utf8"), "");
  assert.equal(held(s.lock), false);
});

test("a machine lock is free the moment its holder ends, however it ends; a file left behind holds nothing", async t => {
  const s = state(t), waits: string[] = [];
  const child = await holder(t, s.lock, "ke-60");
  const taking = kitMachineLock("browser-run", { owner: "ke-88", env: s.env, onWait: (who: string) => waits.push(who) });
  await delay(200);
  child.kill("SIGKILL");
  // A release resolves once its flock has ended, so the lock is free straight after.
  await (await taking).release();
  assert.equal(held(s.lock), false);
  assert.deepEqual(waits, ["ke-60"]);
  // The killed holder's line is still in the file, but nothing holds the lock.
  writeFileSync(s.lock, "1 ghost\n");
  await (await kitMachineLock("browser-run", { owner: "ke-88", env: s.env, onWait: (who: string) => waits.push(who) })).release();
  assert.deepEqual(waits, ["ke-60"]);
});

test("a stale browser holder cannot let a child run unlocked after a crash", async t => {
  const s = state(t);
  mkdirSync(join(s.lock, ".."), { recursive: true });
  for (const pid of ["99999999", String(process.pid)]) {
    writeFileSync(s.lock, `${pid} crashed\n`);
    const lock = await kitMachineLock("browser-run", { env: { ...s.env, KIT_BROWSER_HOLDER: pid } });
    try { assert.ok(held(s.lock), "a stale file is no proof of a live lock"); }
    finally { await lock.release(); }
  }
});
