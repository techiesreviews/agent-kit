import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { accessSync, chmodSync, constants, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
// @ts-expect-error The kit's helpers are plain JavaScript without declarations.
import { gitCommonDir } from "../git-safety.mjs";
// @ts-expect-error The kit's helpers are plain JavaScript without declarations.
import { bwrapWorks, checkLock, outerLock, resetBwrapProbe } from "../key-guard.mjs";
import { kitEnv } from "./support/kit-env.ts";
import { kitFiles } from "./support/kit-files.ts";

const update = resolve("kit.d/update");

function temp(t: { after: (fn: () => void) => void }) {
  const directory = mkdtempSync(join(tmpdir(), "kit-update-"));
  // Machine copies are read-only.
  t.after(() => { spawnSync("chmod", ["-R", "u+w", directory]); rmSync(directory, { recursive: true, force: true }); });
  return directory;
}

// A local bare kit repo whose main holds a copy of this kit; HOME and the XDG folders are temporary,
// so nothing reaches the real ~/.local or ~/.cache.
function kitRepo(t: { after: (fn: () => void) => void }) {
  const directory = temp(t);
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: directory, XDG_DATA_HOME: join(directory, "data"),
    XDG_CACHE_HOME: join(directory, "cache"), XDG_STATE_HOME: join(directory, "state"), XDG_CONFIG_HOME: join(directory, "config"),
    GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", KIT_REPO: `file://${join(directory, "kit.git")}` };
  for (const name of ["KIT_ROOT", "KIT_MAIN_ROOT", "KIT_LIB", "KIT_LIB_MJS", "KIT_HOME", "KIT_HOME_DEFAULT", "KIT_COMMANDS_DIR"]) delete env[name];
  const git = (root: string, ...args: string[]) => {
    const result = spawnSync("git", ["-C", root, ...args], { env, encoding: "utf8", timeout: 10_000 });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const work = join(directory, "kit-work");
  cpSync(resolve("."), work, { recursive: true, filter: kitFiles });
  git(directory, "init", "-q", "--bare", "--initial-branch=main", "kit.git");
  git(work, "init", "-q", "--initial-branch=main");
  git(work, "remote", "add", "origin", join(directory, "kit.git"));
  const publish = (marker: string) => {
    writeFileSync(join(work, "marker"), marker);
    git(work, "add", "-A");
    git(work, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", marker);
    git(work, "push", "-q", "origin", "main");
    return git(work, "rev-parse", "HEAD");
  };
  const data = join(directory, "data/agent-kit");
  const run = (args: string[] = [], extra: NodeJS.ProcessEnv = {}) =>
    spawnSync(update, args, { env: { ...env, ...extra }, encoding: "utf8", timeout: 30_000 });
  const link = (name: string) => readlinkSync(join(data, name));
  return { directory, env, data, git, publish, run, link };
}

const short = (sha: string) => sha.slice(0, 7);

test("kit update unpacks main into a read-only folder named by its commit and swaps current", (t) => {
  const k = kitRepo(t);
  const one = k.publish("one");
  const first = k.run();
  assert.equal(first.status, 0, first.stdout + first.stderr);
  assert.equal(first.stdout, `unpacked ${short(one)} into ${k.data}/${one}\ncurrent ${short(one)} (was none)\nRESULT: ok update ${short(one)} (was none)\n`);
  assert.equal(k.link("current"), one);
  assert.equal(readFileSync(join(k.data, one, "marker"), "utf8"), "one");
  assert.equal(statSync(join(k.data, one, "kit")).mode & 0o222, 0);
  assert.equal(statSync(join(k.data, one, "kit")).mode & 0o111, 0o111);
  assert.match(readFileSync(join(k.data, "updated"), "utf8"), /^\d+\n$/);
  // The fetch is shallow and the link swap leaves no temporary names behind.
  assert.equal(k.git(join(k.data, "repo.git"), "rev-parse", "--is-shallow-repository"), "true");
  const again = k.run();
  assert.equal(again.stdout, `RESULT: ok update already on ${short(one)}\n`);
  const two = k.publish("two");
  const second = k.run();
  assert.equal(second.status, 0, second.stdout + second.stderr);
  assert.ok(second.stdout.endsWith(`RESULT: ok update ${short(two)} (was ${short(one)})\n`), second.stdout);
  assert.equal(k.link("current"), two);
  assert.equal(k.link("previous"), one);
  assert.deepEqual(readdirSync(k.data).sort(), [".lock", one, two, "current", "previous", "repo.git", "updated"].sort());
});

test("kit update --previous goes back one, and kit update stays there until main moves on", (t) => {
  const k = kitRepo(t);
  const none = k.run(["--previous"]);
  assert.equal(none.status, 1);
  assert.equal(none.stdout, "RESULT: fail update no previous kit to go back to\n");
  const one = k.publish("one");
  k.run();
  const two = k.publish("two");
  k.run();
  const back = k.run(["--previous"]);
  assert.equal(back.status, 0, back.stdout + back.stderr);
  assert.equal(back.stdout, `current ${short(one)} (was ${short(two)})\nRESULT: ok update --previous ${short(one)} (was ${short(two)})\n`);
  assert.equal(k.link("current"), one);
  assert.equal(k.link("previous"), two);
  const held = k.run();
  assert.equal(held.status, 0, held.stdout + held.stderr);
  assert.equal(held.stdout, `RESULT: ok update held on ${short(one)}: main is still ${short(two)}, which kit update --previous stepped back from\n`);
  assert.equal(k.link("current"), one);
  // A revert in the kit repo is a new commit: kit update takes it.
  const three = k.publish("three");
  const forward = k.run();
  assert.ok(forward.stdout.endsWith(`RESULT: ok update ${short(three)} (was ${short(one)})\n`), forward.stdout);
  assert.equal(k.link("current"), three);
  assert.equal(existsSync(join(k.data, "held")), false);
});

test("kit update removes folders retired over a day ago, never the current or previous kit", (t) => {
  const k = kitRepo(t);
  const shas = ["one", "two", "three"].map((marker) => { const sha = k.publish(marker); k.run(); return sha; });
  const old = new Date(Date.now() - 2 * 86400_000);
  for (const sha of shas) utimesSync(join(k.data, sha), old, old);
  mkdirSync(join(k.data, ".unpack.stale"));
  utimesSync(join(k.data, ".unpack.stale"), old, old);
  const result = k.run();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(existsSync(join(k.data, shas[0])), false);
  assert.equal(existsSync(join(k.data, ".unpack.stale")), false);
  assert.ok(existsSync(join(k.data, shas[1], "kit")));
  assert.ok(existsSync(join(k.data, shas[2], "kit")));
});

test("a kit stepped back from by --previous gets a day before it goes, like any retired kit", (t) => {
  const k = kitRepo(t);
  const [one, two] = ["one", "two"].map((marker) => { const sha = k.publish(marker); k.run(); return sha; });
  const old = new Date(Date.now() - 2 * 86400_000);
  for (const sha of [one, two]) utimesSync(join(k.data, sha), old, old);
  assert.equal(k.run(["--previous"]).status, 0);
  const three = k.publish("three");
  const forward = k.run();
  assert.equal(forward.status, 0, forward.stdout + forward.stderr);
  assert.equal(k.link("current"), three);
  assert.equal(k.link("previous"), one);
  // Two was current minutes ago: a long command may still run on it.
  assert.ok(existsSync(join(k.data, two, "kit")));
});

test("overlapping kit updates take turns: one new folder and consistent links", async (t) => {
  const k = kitRepo(t);
  const one = k.publish("one");
  const start = () => new Promise<{ status: number | null; stdout: string }>((done) => {
    const child = spawn(update, [], { env: k.env });
    let stdout = "";
    child.stdout.on("data", (chunk: Buffer) => { stdout += chunk; });
    child.on("close", (status) => done({ status, stdout }));
  });
  const results = await Promise.all([start(), start()]);
  assert.deepEqual(results.map((result) => result.status), [0, 0], results.map((result) => result.stdout).join(""));
  const last = results.map((result) => result.stdout.trimEnd().split("\n").at(-1)).sort();
  assert.deepEqual(last, [`RESULT: ok update ${short(one)} (was none)`, `RESULT: ok update already on ${short(one)}`].sort());
  assert.deepEqual(readdirSync(k.data).filter((name) => /^[0-9a-f]{40}$|^\.unpack\.|^\.(current|previous)\./.test(name)), [one]);
  assert.equal(k.link("current"), one);
  assert.equal(existsSync(join(k.data, "previous")), false);
});

test("a failed update leaves the update time alone, so a stale copy keeps warning", (t) => {
  const k = kitRepo(t);
  const one = k.publish("one");
  k.run();
  const old = `${Math.floor(Date.now() / 1000) - 2 * 86400}\n`;
  writeFileSync(join(k.data, "updated"), old);
  const empty = join(k.directory, "empty");
  mkdirSync(empty);
  k.git(empty, "init", "-q", "--initial-branch=main");
  writeFileSync(join(empty, "README.md"), "not a kit\n");
  k.git(empty, "add", "-A");
  k.git(empty, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "x");
  for (const repo of [`file://${empty}`, `file://${join(k.directory, "nowhere.git")}`]) {
    assert.equal(k.run([], { KIT_REPO: repo }).status, 1);
    assert.equal(readFileSync(join(k.data, "updated"), "utf8"), old);
  }
  assert.equal(k.link("current"), one);
  const version = spawnSync(join(k.data, one, "kit.d/version"), [], { env: { ...k.env, KIT_HOME: join(k.data, one) }, encoding: "utf8" });
  assert.match(version.stdout, /^warning kit not updated for 2 days; run scripts\/agents\/kit update$/m);
});

test("kit update fills a removed or broken current folder again, even when main has not moved", (t) => {
  const k = kitRepo(t);
  const one = k.publish("one");
  k.run();
  spawnSync("chmod", ["-R", "u+w", join(k.data, one)]);
  rmSync(join(k.data, one), { recursive: true, force: true });
  const removed = k.run();
  assert.equal(removed.status, 0, removed.stdout + removed.stderr);
  assert.equal(removed.stdout, `unpacked ${short(one)} into ${k.data}/${one}\nRESULT: ok update refilled ${short(one)}\n`);
  assert.equal(statSync(join(k.data, one, "kit")).mode & 0o111, 0o111);
  assert.equal(k.link("current"), one);
  assert.equal(existsSync(join(k.data, "previous")), false);
  // A folder that lost its front door counts as broken too.
  spawnSync("chmod", ["-R", "u+w", join(k.data, one)]);
  rmSync(join(k.data, one, "kit"));
  assert.equal(k.run().stdout.trimEnd().split("\n").at(-1), `RESULT: ok update refilled ${short(one)}`);
  assert.ok(existsSync(join(k.data, one, "kit")));
});

// Publishes one and two, updates to each, then steps back to one.
function steppedBack(t: { after: (fn: () => void) => void }) {
  const k = kitRepo(t);
  const [one, two] = ["one", "two"].map((marker) => { const sha = k.publish(marker); k.run(); return sha; });
  assert.equal(k.run(["--previous"]).status, 0);
  return { k, one, two };
}

// A PATH whose tar unpacks and then drops kit-lib.sh (the update calls tar -x -C <folder>).
function tarWithoutKitLib(k: { directory: string; env: NodeJS.ProcessEnv }) {
  const bin = join(k.directory, "tar-bin");
  mkdirSync(bin);
  const tar = spawnSync("sh", ["-c", "command -v tar"], { encoding: "utf8" }).stdout.trim();
  writeFileSync(join(bin, "tar"), `#!/bin/sh\n${tar} "$@" && rm -f -- "$3/kit-lib.sh"\n`, { mode: 0o755 });
  return `${bin}:${k.env.PATH}`;
}

test("kit update keeps a broken current folder when its fresh unpack is not a whole kit", (t) => {
  const k = kitRepo(t);
  const one = k.publish("one");
  k.run();
  spawnSync("chmod", ["-R", "u+w", join(k.data, one)]);
  rmSync(join(k.data, one, "kit-lib.sh"));
  const updated = readFileSync(join(k.data, "updated"), "utf8");
  const refill = k.run([], { PATH: tarWithoutKitLib(k) });
  assert.equal(refill.status, 1, refill.stdout + refill.stderr);
  assert.equal(refill.stdout, `RESULT: fail update main ${short(one)} has no kit front door and kit-lib.sh at its top\n`);
  assert.equal(readFileSync(join(k.data, one, "marker"), "utf8"), "one");
  assert.equal(k.link("current"), one);
  assert.equal(readFileSync(join(k.data, "updated"), "utf8"), updated);
  assert.deepEqual(readdirSync(k.data).filter((name) => name.startsWith(".unpack.")), []);
});

test("a second kit update --previous with the current folder gone changes nothing; kit update refills it", (t) => {
  const { k, one, two } = steppedBack(t);
  spawnSync("chmod", ["-R", "u+w", join(k.data, one)]);
  rmSync(join(k.data, one), { recursive: true, force: true });
  const again = k.run(["--previous"]);
  assert.equal(again.status, 0, again.stdout + again.stderr);
  assert.equal(again.stdout, `RESULT: ok update already back on ${short(one)}\n`);
  assert.equal(k.link("current"), one);
  assert.equal(k.link("previous"), two);
  assert.equal(readFileSync(join(k.data, "held"), "utf8"), `${two}\n`);
  assert.equal(k.run().stdout.trimEnd().split("\n").at(-1), `RESULT: ok update refilled ${short(one)}`);
  assert.ok(existsSync(join(k.data, one, "kit-lib.sh")));
  assert.equal(readFileSync(join(k.data, "held"), "utf8"), `${two}\n`);
});

test("a held kit update fills a removed current folder again instead of going back to main", (t) => {
  const { k, one, two } = steppedBack(t);
  spawnSync("chmod", ["-R", "u+w", join(k.data, one)]);
  rmSync(join(k.data, one), { recursive: true, force: true });
  const refill = k.run();
  assert.equal(refill.status, 0, refill.stdout + refill.stderr);
  assert.equal(refill.stdout, `unpacked ${short(one)} into ${k.data}/${one}\nRESULT: ok update refilled ${short(one)}\n`);
  assert.equal(k.link("current"), one);
  assert.equal(k.link("previous"), two);
  assert.equal(readFileSync(join(k.data, "held"), "utf8"), `${two}\n`);
  assert.equal(readFileSync(join(k.data, one, "marker"), "utf8"), "one");
});

test("a held kit update whose kit is gone from repo.git fails and moves nothing", (t) => {
  const { k, one, two } = steppedBack(t);
  spawnSync("chmod", ["-R", "u+w", join(k.data, one)]);
  rmSync(join(k.data, one), { recursive: true, force: true });
  // A fresh shallow fetch holds only main (two).
  rmSync(join(k.data, "repo.git"), { recursive: true, force: true });
  const updated = readFileSync(join(k.data, "updated"), "utf8");
  const refill = k.run();
  assert.equal(refill.status, 1, refill.stdout + refill.stderr);
  assert.equal(refill.stdout, `RESULT: fail update cannot refill held ${short(one)}\n`);
  assert.equal(k.link("current"), one);
  assert.equal(k.link("previous"), two);
  assert.equal(readFileSync(join(k.data, "held"), "utf8"), `${two}\n`);
  assert.equal(readFileSync(join(k.data, "updated"), "utf8"), updated);
  assert.deepEqual(readdirSync(k.data).filter((name) => name.startsWith(".unpack.")), []);
});

test("a held kit update replaces a broken current folder with a whole read-only copy of the held kit", (t) => {
  const { k, one, two } = steppedBack(t);
  spawnSync("chmod", ["-R", "u+w", join(k.data, one)]);
  rmSync(join(k.data, one, "kit-lib.sh"));
  const refill = k.run();
  assert.equal(refill.status, 0, refill.stdout + refill.stderr);
  assert.equal(refill.stdout, `unpacked ${short(one)} into ${k.data}/${one}\nRESULT: ok update refilled ${short(one)}\n`);
  assert.equal(statSync(join(k.data, one, "kit-lib.sh")).mode & 0o222, 0);
  assert.equal(k.link("current"), one);
  assert.equal(readFileSync(join(k.data, "held"), "utf8"), `${two}\n`);
});

test("a held kit update that cannot unpack leaves the broken current folder and every link alone", (t) => {
  const { k, one, two } = steppedBack(t);
  spawnSync("chmod", ["-R", "u+w", join(k.data, one)]);
  rmSync(join(k.data, one, "kit-lib.sh"));
  rmSync(join(k.data, "repo.git"), { recursive: true, force: true });
  const updated = readFileSync(join(k.data, "updated"), "utf8");
  const refill = k.run();
  assert.equal(refill.status, 1, refill.stdout + refill.stderr);
  assert.equal(refill.stdout, `RESULT: fail update cannot refill held ${short(one)}\n`);
  assert.equal(readFileSync(join(k.data, one, "marker"), "utf8"), "one");
  assert.ok(existsSync(join(k.data, one, "kit")));
  assert.equal(k.link("current"), one);
  assert.equal(k.link("previous"), two);
  assert.equal(readFileSync(join(k.data, "held"), "utf8"), `${two}\n`);
  assert.equal(readFileSync(join(k.data, "updated"), "utf8"), updated);
  assert.deepEqual(readdirSync(k.data).filter((name) => name.startsWith(".unpack.")), []);
});

test("a held kit update whose unpack has no kit-lib.sh fails and leaves the broken folder and every link alone", (t) => {
  const { k, one, two } = steppedBack(t);
  spawnSync("chmod", ["-R", "u+w", join(k.data, one)]);
  rmSync(join(k.data, one, "kit-lib.sh"));
  const updated = readFileSync(join(k.data, "updated"), "utf8");
  const refill = k.run([], { PATH: tarWithoutKitLib(k) });
  assert.equal(refill.status, 1, refill.stdout + refill.stderr);
  assert.equal(refill.stdout, `RESULT: fail update held ${short(one)} has no kit front door and kit-lib.sh at its top\n`);
  assert.equal(readFileSync(join(k.data, one, "marker"), "utf8"), "one");
  assert.equal(existsSync(join(k.data, one, "kit-lib.sh")), false);
  assert.equal(k.link("current"), one);
  assert.equal(k.link("previous"), two);
  assert.equal(readFileSync(join(k.data, "held"), "utf8"), `${two}\n`);
  assert.equal(readFileSync(join(k.data, "updated"), "utf8"), updated);
  assert.deepEqual(readdirSync(k.data).filter((name) => name.startsWith(".unpack.")), []);
});

test("kit update --previous treats a previous link that names no folder as no previous kit", (t) => {
  const k = kitRepo(t);
  const two = ["one", "two"].map((marker) => { const sha = k.publish(marker); k.run(); return sha; })[1];
  writeFileSync(join(k.data, "plain"), "not a kit\n");
  for (const target of ["0".repeat(40), "plain"]) {
    rmSync(join(k.data, "previous"));
    symlinkSync(target, join(k.data, "previous"));
    const back = k.run(["--previous"]);
    assert.equal(back.status, 1, back.stdout + back.stderr);
    assert.equal(back.stdout, "RESULT: fail update no previous kit to go back to\n");
    assert.equal(k.link("current"), two);
  }
});

test("kit update --previous refuses a previous folder that is not a whole kit", (t) => {
  const k = kitRepo(t);
  const [one, two] = ["one", "two"].map((marker) => { const sha = k.publish(marker); k.run(); return sha; });
  spawnSync("chmod", ["-R", "u+w", join(k.data, one)]);
  rmSync(join(k.data, one, "kit-lib.sh"));
  const back = k.run(["--previous"]);
  assert.equal(back.status, 1, back.stdout + back.stderr);
  assert.equal(back.stdout, `RESULT: fail update previous kit ${short(one)} is incomplete\n`);
  assert.equal(k.link("current"), two);
  assert.equal(k.link("previous"), one);
  assert.equal(existsSync(join(k.data, "held")), false);
});

test("a second kit update --previous stays on the old kit", (t) => {
  const { k, one, two } = steppedBack(t);
  const again = k.run(["--previous"]);
  assert.equal(again.status, 0, again.stdout + again.stderr);
  assert.equal(again.stdout, `RESULT: ok update already back on ${short(one)}\n`);
  assert.equal(k.link("current"), one);
  assert.equal(k.link("previous"), two);
  assert.equal(readFileSync(join(k.data, "held"), "utf8"), `${two}\n`);
});

test("after --previous, kit version dates the old kit by the last update and warns past a day", (t) => {
  const { k, one } = steppedBack(t);
  const version = () => spawnSync(join(k.data, one, "kit.d/version"), [], { env: { ...k.env, KIT_HOME: join(k.data, one) }, encoding: "utf8" }).stdout;
  // --previous is not an update: the age still counts from the update that unpacked two.
  writeFileSync(join(k.data, "updated"), `${Math.floor(Date.now() / 1000) - 2 * 86400}\n`);
  assert.match(version(), new RegExp(`^commit ${short(one)}\nkit machine copy, updated 2 days ago\n`));
  assert.match(version(), /^warning kit not updated for 2 days; run scripts\/agents\/kit update$/m);
  // A held kit update leaves current on one and counts as an update.
  assert.equal(k.run().status, 0);
  assert.match(version(), new RegExp(`^commit ${short(one)}\nkit machine copy, updated 0 minutes ago\n`));
  assert.doesNotMatch(version(), /^warning /m);
});

// A PATH holding every command on the test's PATH except one.
function pathWithout(k: { directory: string; env: NodeJS.ProcessEnv }, left: string) {
  const bin = join(k.directory, `without-${left}`);
  mkdirSync(bin);
  const linked = new Set<string>();
  for (const directory of (k.env.PATH ?? "").split(":")) {
    if (!directory || !existsSync(directory)) continue;
    for (const name of readdirSync(directory)) {
      // The first folder on PATH wins, as in a shell.
      if (name !== left && !linked.has(name)) { linked.add(name); symlinkSync(join(directory, name), join(bin, name)); }
    }
  }
  return bin;
}

test("kit update says when flock is missing and still updates", (t) => {
  const k = kitRepo(t);
  const one = k.publish("one");
  const result = k.run([], { PATH: pathWithout(k, "flock") });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stderr, /^kit update: no flock; updates are not serialised$/m);
  assert.equal(k.link("current"), one);
});

test("kit update --previous with only a previous kit goes back without holding an empty commit", (t) => {
  const k = kitRepo(t);
  const [one, two] = ["one", "two"].map((marker) => { const sha = k.publish(marker); k.run(); return sha; });
  rmSync(join(k.data, "current"));
  const back = k.run(["--previous"]);
  assert.equal(back.status, 0, back.stdout + back.stderr);
  assert.equal(back.stdout, `current ${short(one)} (was none)\nRESULT: ok update --previous ${short(one)} (was none)\n`);
  assert.equal(k.link("current"), one);
  assert.equal(existsSync(join(k.data, "held")), false);
  // Nothing is held, so the next update moves straight to main.
  assert.ok(k.run().stdout.endsWith(`RESULT: ok update ${short(two)} (was ${short(one)})\n`));
});

test("kit version dates only the current machine copy; an older folder says it is not current", (t) => {
  const k = kitRepo(t);
  const [one, two] = ["one", "two"].map((marker) => { const sha = k.publish(marker); k.run(); return sha; });
  const version = (sha: string) => spawnSync(join(k.data, sha, "kit.d/version"), [], { env: { ...k.env, KIT_HOME: join(k.data, sha) }, encoding: "utf8" }).stdout;
  assert.match(version(two), new RegExp(`^commit ${short(two)}\nkit machine copy, updated 0 minutes ago\n`));
  assert.match(version(one), new RegExp(`^commit ${short(one)}\nkit machine copy, not current \\(current is ${short(two)}\\)\n`));
  assert.doesNotMatch(version(one), /^warning /m);
});

test("kit update fails plainly on an unreachable repo, a main without a kit, and an unknown argument", (t) => {
  const k = kitRepo(t);
  const missing = k.run([], { KIT_REPO: `file://${join(k.directory, "nowhere.git")}` });
  assert.equal(missing.status, 1);
  assert.ok(missing.stdout.endsWith(`RESULT: fail update cannot fetch main from file://${join(k.directory, "nowhere.git")}\n`), missing.stdout);
  assert.equal(existsSync(join(k.data, "current")), false);
  const token = "ke63-fake-token-0000";
  const secret = k.run([], { KIT_REPO: `https://ke63:${token}@127.0.0.1:1/agent-kit.git` });
  assert.equal(secret.status, 1);
  assert.ok(secret.stdout.endsWith("RESULT: fail update cannot fetch main from https://127.0.0.1:1/agent-kit.git\n"), secret.stdout);
  assert.equal(`${secret.stdout}${secret.stderr}`.includes(token), false, secret.stdout + secret.stderr);
  const empty = join(k.directory, "empty");
  mkdirSync(empty);
  k.git(empty, "init", "-q", "--initial-branch=main");
  writeFileSync(join(empty, "README.md"), "not a kit\n");
  k.git(empty, "add", "-A");
  k.git(empty, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "x");
  const notKit = k.run([], { KIT_REPO: `file://${empty}` });
  assert.equal(notKit.status, 1);
  assert.match(notKit.stdout, /^RESULT: fail update main [0-9a-f]{7} has no kit front door and kit-lib\.sh at its top\n$/);
  assert.deepEqual(readdirSync(k.data).filter((name) => /^[0-9a-f]{40}$|^\.unpack\./.test(name)), []);
  const unknown = k.run(["--sideways"]);
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /^Usage: kit update \[--previous \| --install-timer \| --remove-timer\]\n/);
  assert.equal(unknown.stdout, "RESULT: fail update unknown argument --sideways\n");
  const help = k.run(["--help"]);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /^Usage: kit update \[--previous \| --install-timer \| --remove-timer\]\n/);
});

// A fake systemctl that writes each call to a log, keeps whether the timer is enabled and running in two files,
// and fails the calls named in KIT_TEST_SYSTEMCTL_FAIL (KIT_TEST_SYSTEMCTL_HALF: enable --now enables, then fails
// to start); the real one never runs, so nothing reaches the real ~/.config/systemd.
function fakeSystemctl(k: { directory: string; env: NodeJS.ProcessEnv }) {
  const bin = join(k.directory, "systemctl-bin");
  const log = join(k.directory, "systemctl.log");
  const enabled = join(k.directory, "systemctl.enabled");
  const active = join(k.directory, "systemctl.active");
  mkdirSync(bin);
  writeFileSync(join(bin, "systemctl"), `#!/bin/sh
printf '%s\\n' "$*" >> "${log}"
case "$*" in *"\${KIT_TEST_SYSTEMCTL_FAIL:-none}"*) exit 1 ;; esac
case "$*" in
  *is-enabled*) [ -e "${enabled}" ] ;;
  *is-active*) [ -e "${active}" ] ;;
  *"enable --now"*) : > "${enabled}"; [ -z "\${KIT_TEST_SYSTEMCTL_HALF:-}" ] || exit 1; : > "${active}" ;;
  *"disable --now"*) rm -f "${enabled}" "${active}" ;;
  *show*) if [ -e "${active}" ]; then echo active; else echo inactive; fi ;;
  *stop*) rm -f "${active}" ;;
esac
`, { mode: 0o755 });
  const calls = () => existsSync(log) ? readFileSync(log, "utf8").trimEnd().split("\n") : [];
  return { PATH: `${bin}:${k.env.PATH}`, calls, enabled: () => existsSync(enabled), active: () => existsSync(active) };
}

// systemd's folder under the temporary HOME, not the test's XDG_CONFIG_HOME.
const units = (k: { directory: string }) => join(k.directory, ".config/systemd/user");
const startCalls = ["--user is-enabled --quiet agent-kit-update.timer", "--user daemon-reload", "--user enable --now agent-kit-update.timer"];
const restartCalls = ["--user is-enabled --quiet agent-kit-update.timer", "--user is-active --quiet agent-kit-update.timer", ...startCalls.slice(1)];
const installed = "RESULT: ok update timer installed: kit update runs every 15 minutes\n";
const already = "RESULT: ok update timer already installed: kit update runs every 15 minutes\n";

function tmpReadOnly() {
  try { accessSync("/tmp", constants.W_OK); return false; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "EROFS"; }
}

function readOnlyTmpFailure(verify: { status: number | null; stdout: string; stderr: string }, readOnly = tmpReadOnly()) {
  return typeof verify.status === "number" && verify.status !== 0 && readOnly && !verify.stdout.trim()
    && /^Failed to set ?up working directory: Read-only file system\s*$/.test(verify.stderr);
}

// Both unit files verified by systemd's own reader, where it is installed (it checks ExecStart exists too).
// systemd-analyze verify hardcodes /tmp/systemd-analyze-XXXXXX (ignoring TMPDIR), so inside a read-only
// sandbox such as kit pr's write fence it cannot create its working directory; skip only that failure there.
function verifyUnits(t: { diagnostic: (message: string) => void }, k: { directory: string; env: NodeJS.ProcessEnv }) {
  if (spawnSync("sh", ["-c", "command -v systemd-analyze"]).status !== 0) { t.diagnostic("no systemd-analyze: unit files not verified by systemd"); return; }
  const files = ["timer", "service"].map((kind) => join(units(k), `agent-kit-update.${kind}`));
  // Force English strerror(EROFS) text so the read-only /tmp check stays locale-independent.
  const env = { ...k.env, LC_MESSAGES: "C" };
  delete env.LC_ALL;
  delete env.LANGUAGE;
  const verify = spawnSync("systemd-analyze", ["verify", ...files], { env, encoding: "utf8", timeout: 30_000 });
  if (readOnlyTmpFailure(verify)) {
    t.diagnostic("read-only /tmp: unit files not verified by systemd-analyze");
    return;
  }
  assert.equal(verify.status, 0, verify.stdout + verify.stderr);
}

test("kit update --install-timer writes both unit files, starts the timer and is safe to run again", (t) => {
  const k = kitRepo(t);
  const systemctl = fakeSystemctl(k);
  k.publish("one");
  k.run();
  const timer = join(units(k), "agent-kit-update.timer");
  const service = join(units(k), "agent-kit-update.service");
  const install = k.run(["--install-timer"], { PATH: systemctl.PATH });
  assert.equal(install.status, 0, install.stdout + install.stderr);
  assert.equal(install.stdout, `wrote ${timer}\nwrote ${service}\n${installed}`);
  assert.deepEqual(systemctl.calls(), startCalls);
  assert.equal(existsSync(join(k.directory, "config")), false);
  // The timer goes in as the kit holds it: every quarter hour, catching up a run missed while off, from login.
  assert.equal(readFileSync(timer, "utf8"), readFileSync("systemd/agent-kit-update.timer", "utf8"));
  assert.match(readFileSync(timer, "utf8"), /^\[Timer\]\n(?:#.*\n)*OnCalendar=\*:0\/15\nPersistent=true\n\n\[Install\]\nWantedBy=timers\.target\n$/m);
  const written = readFileSync(service, "utf8");
  // The service's plain PATH starts with the folder of the front door's Node (KIT_NODE, set when the tests run through
  // kit unit), or of the one update finds itself when run on its own.
  const node = k.env.KIT_NODE
    || spawnSync("bash", ["-c", "source kit-lib.sh && kit_node_find"], { env: k.env, encoding: "utf8" }).stdout.trim();
  assert.ok(node, "the test machine has a Node 24 or newer");
  const folder = spawnSync("bash", ["-c", 'source kit-lib.sh && kit_node_folder "$1"', "folder", node],
    { env: { ...k.env, PATH: systemctl.PATH }, encoding: "utf8" }).stdout.trim();
  assert.ok(folder, "a folder for the service's PATH");
  assert.equal(written, readFileSync("systemd/agent-kit-update.service", "utf8")
    .replace("@DATA_HOME@", join(k.directory, "data")).replace("@KIT_REPO@", k.env.KIT_REPO!)
    .replace("@KIT@", join(k.data, "current/kit")).replace("@PATH@", `${folder}:/usr/local/bin:/usr/bin:/bin`));
  assert.match(written, /^Type=oneshot$/m);
  assert.doesNotMatch(written, /@[A-Z_]+@/);
  verifyUnits(t, k);
  const again = k.run(["--install-timer"], { PATH: systemctl.PATH });
  assert.equal(again.status, 0, again.stdout + again.stderr);
  assert.equal(again.stdout, already);
  assert.equal(readFileSync(service, "utf8"), written);
  assert.deepEqual(systemctl.calls().slice(3), restartCalls);
  // A changed unit file (an older kit's, or edited by hand) is written again.
  writeFileSync(service, "old\n");
  assert.equal(k.run(["--install-timer"], { PATH: systemctl.PATH }).stdout, `wrote ${service}\n${installed}`);
  assert.equal(readFileSync(service, "utf8"), written);
  writeFileSync(timer, "old\n");
  const calls = systemctl.calls().length;
  assert.equal(k.run(["--install-timer"], { PATH: systemctl.PATH }).stdout, `wrote ${timer}\n${installed}`);
  assert.equal(readFileSync(timer, "utf8"), readFileSync("systemd/agent-kit-update.timer", "utf8"));
  assert.ok(systemctl.calls().slice(calls).includes("--user daemon-reload"));
  assert.deepEqual(readdirSync(units(k)).sort(), ["agent-kit-update.service", "agent-kit-update.timer"]);
});

// Node reached through a link (Homebrew's bin/node into its Cellar, ~/.local/bin/node into an unpacked node-v24.x
// folder): the service keeps the stable PATH folder, not the real one an upgrade removes (TOOLS-412 review).
test("kit update --install-timer keeps the PATH folder that leads to Node in the service, not Node's real folder", (t) => {
  const k = kitRepo(t);
  const systemctl = fakeSystemctl(k);
  k.publish("one");
  k.run();
  const links = join(k.directory, "links");
  mkdirSync(links);
  symlinkSync(process.execPath, join(links, "node"));
  const install = k.run(["--install-timer"], { PATH: `${links}:${systemctl.PATH}`, KIT_NODE: realpathSync(process.execPath), KIT_NODE_FOUND_FOR: undefined });
  assert.equal(install.status, 0, install.stdout + install.stderr);
  const written = readFileSync(join(units(k), "agent-kit-update.service"), "utf8");
  assert.ok(written.includes(`"PATH=${links}:/usr/local/bin:/usr/bin:/bin"`), written);
});

// A Node a shim starts (Volta's ~/.volta/bin/node -> volta-shim) keeps the shim's folder in the service: the service
// starts outside every project, and that folder outlives the Node versions an upgrade removes (TOOLS-412 review).
test("kit update --install-timer keeps a shim's folder in the service, not the folder of the Node it starts", (t) => {
  const k = kitRepo(t);
  const systemctl = fakeSystemctl(k);
  k.publish("one");
  k.run();
  const image = join(k.directory, "volta/tools/image/node/24.5.0/bin/node");
  mkdirSync(dirname(image), { recursive: true });
  symlinkSync(process.execPath, image);
  const shim = join(k.directory, "volta/volta-shim");
  writeFileSync(shim, `#!/bin/sh\n[ "\${0##*/}" = node ] || exit 1\nexec ${JSON.stringify(image)} "$@"\n`);
  chmodSync(shim, 0o755);
  const bin = join(k.directory, "volta/bin");
  mkdirSync(bin);
  symlinkSync("../volta-shim", join(bin, "node"));
  const install = k.run(["--install-timer"], { PATH: `${bin}:${systemctl.PATH}`, KIT_NODE: realpathSync(process.execPath), KIT_NODE_FOUND_FOR: undefined });
  assert.equal(install.status, 0, install.stdout + install.stderr);
  const written = readFileSync(join(units(k), "agent-kit-update.service"), "utf8");
  assert.ok(written.includes(`"PATH=${bin}:/usr/local/bin:/usr/bin:/bin"`), written);
});

test("the installed service, run as systemd runs it, brings a new main into the machine copy", (t) => {
  const k = kitRepo(t);
  const systemctl = fakeSystemctl(k);
  k.publish("one");
  k.run();
  assert.equal(k.run(["--install-timer"], { PATH: systemctl.PATH }).status, 0);
  const written = readFileSync(join(units(k), "agent-kit-update.service"), "utf8");
  const environment = Object.fromEntries([...written.matchAll(/"([A-Z_]+)=([^"]*)"/g)].map((match) => [match[1], match[2]]));
  const exec = /^ExecStart="([^"]+)" update$/m.exec(written);
  assert.ok(exec, written);
  const two = k.publish("two");
  // systemd gives a user service HOME and a plain PATH, and nothing from the shell that installed the timer.
  const run = spawnSync(exec[1], ["update"], { cwd: k.directory, encoding: "utf8", timeout: 30_000,
    env: { HOME: k.directory, PATH: "/usr/local/bin:/usr/bin:/bin", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", ...environment } });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.ok(run.stdout.endsWith(`RESULT: ok update ${short(two)} (was ${short(k.link("previous"))})\n`), run.stdout);
  assert.equal(k.link("current"), two);
});

test("kit update --install-timer writes %, $ and @ in its paths and repo the way systemd reads them back", (t) => {
  const k = kitRepo(t);
  const systemctl = fakeSystemctl(k);
  k.publish("one");
  for (const [folder, repo, escapedRepo] of [["da%ta$x", "file:///srv/kit%20repo.git", "file:///srv/kit%%20repo.git"],
    ["user@corp/data", "git@example.invalid:org/agent-kit.git", "git@example.invalid:org/agent-kit.git"],
    // Bash 5.2 reads & in an unquoted replacement as the matched text.
    ["my data&x", "file:///srv/kit&repo.git", "file:///srv/kit&repo.git"]]) {
    const dataHome = join(k.directory, folder);
    assert.equal(k.run([], { XDG_DATA_HOME: dataHome }).status, 0);
    const install = k.run(["--install-timer"], { PATH: systemctl.PATH, XDG_DATA_HOME: dataHome, KIT_REPO: repo });
    assert.equal(install.status, 0, install.stdout + install.stderr);
    const written = readFileSync(join(units(k), "agent-kit-update.service"), "utf8");
    const escaped = join(k.directory, folder.replace("%", "%%"));
    assert.ok(written.includes(`"XDG_DATA_HOME=${escaped}" "KIT_REPO=${escapedRepo}"`), written);
    assert.ok(written.includes(`ExecStart="${escaped}/agent-kit/current/kit" update`), written);
    verifyUnits(t, k);
    // Read back as systemd does (%% is %, $ stays: systemd-analyze verify above resolves the command the way the
    // manager does, and found it), the service updates the copy in that folder. The real user manager is not used.
    const exec = /^ExecStart="([^"]+)" update$/m.exec(written)![1].replaceAll("%%", "%");
    const path = / "PATH=([^"]+)"$/m.exec(written)![1].replaceAll("%%", "%");
    const sha = k.publish(folder);
    const run = spawnSync(exec, ["update"], { cwd: k.directory, encoding: "utf8", timeout: 30_000,
      env: { HOME: k.directory, PATH: path, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
        XDG_DATA_HOME: dataHome, KIT_REPO: k.env.KIT_REPO } });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.equal(readlinkSync(join(dataHome, "agent-kit/current")), sha);
  }
});

test("readOnlyTmpFailure matches only systemd-analyze's working-directory EROFS failure on a read-only /tmp", () => {
  for (const stderr of ["Failed to setup working directory: Read-only file system\n", "Failed to set up working directory: Read-only file system\n"]) {
    assert.equal(readOnlyTmpFailure({ status: 1, stdout: "", stderr }, true), true);
    assert.equal(readOnlyTmpFailure({ status: 1, stdout: "", stderr }, false), false);
  }
  assert.equal(readOnlyTmpFailure({ status: 0, stdout: "", stderr: "Failed to setup working directory: Read-only file system\n" }, true), false);
  assert.equal(readOnlyTmpFailure({ status: null, stdout: "", stderr: "Failed to setup working directory: Read-only file system\n" }, true), false);
  assert.equal(readOnlyTmpFailure({ status: 1, stdout: "warning\n", stderr: "Failed to setup working directory: Read-only file system\n" }, true), false);
  assert.equal(readOnlyTmpFailure({ status: 1, stdout: "", stderr: "Failed to setup working directory: Read-only file system\nextra\n" }, true), false);
  assert.equal(readOnlyTmpFailure({ status: 1, stdout: "", stderr: "agent-kit-update.service: Command not found\n" }, true), false);
});

test("both kit update --install-timer tests pass under node --test inside kit pr's key lock", (t) => {
  if (outerLock()) { t.skip("already inside kit pr's key lock"); return; }
  const root = resolve(".");
  const common = gitCommonDir(root) ?? undefined;
  const home = temp(t);
  const env: NodeJS.ProcessEnv = {
    ...kitEnv(),
    HOME: home,
    XDG_CONFIG_HOME: join(home, "config"),
    XDG_CACHE_HOME: join(home, "cache"),
    XDG_DATA_HOME: join(home, "data"),
    XDG_STATE_HOME: join(home, "state"),
  };
  for (const name of ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "GROK_HOME", "ZDOTDIR", "GIT_CONFIG_GLOBAL", "KIT_OUTER_LOCK", "NODE_TEST_CONTEXT", "NODE_OPTIONS"]) {
    delete env[name];
  }
  resetBwrapProbe();
  t.after(resetBwrapProbe);
  if (bwrapWorks(env, [root, ...(common ? [common] : [])]) !== null) { t.skip("bubblewrap cannot run here"); return; }
  const lock = checkLock({ worktree: root, common, env });
  try {
    const [program, args] = lock.wrap(process.execPath, [
      "--test",
      "--test-reporter=tap",
      "--test-name-pattern=^kit update --install-timer (writes both unit files|writes %, \\$ and @)",
      resolve("tests/kit-update.test.ts"),
    ]);
    const run = spawnSync(program, args, { cwd: root, env: { ...env, ...lock.env }, encoding: "utf8", timeout: 120_000 });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.match(run.stdout, /^# pass 2$/m, run.stdout);
    assert.match(run.stdout, /^# fail 0$/m, run.stdout);
    if (spawnSync("sh", ["-c", "command -v systemd-analyze"]).status === 0) {
      assert.match(run.stdout, /^# read-only \/tmp: unit files not verified by systemd-analyze$/m, run.stdout);
    }
  } finally {
    lock.close?.();
  }
});

test("kit update --install-timer without an absolute XDG_DATA_HOME names the copy under HOME", (t) => {
  const k = kitRepo(t);
  const systemctl = fakeSystemctl(k);
  k.publish("one");
  for (const dataHome of [undefined, "relative/data"]) {
    const env = { PATH: systemctl.PATH, XDG_DATA_HOME: dataHome };
    assert.equal(k.run([], env).status, 0);
    assert.equal(k.run(["--install-timer"], env).status, 0);
    const written = readFileSync(join(units(k), "agent-kit-update.service"), "utf8");
    assert.ok(written.includes(`"XDG_DATA_HOME=${k.directory}/.local/share"`), written);
    assert.ok(written.includes(`ExecStart="${k.directory}/.local/share/agent-kit/current/kit" update`), written);
  }
});

test("kit update --install-timer and --remove-timer fail plainly on a folder they cannot write", (t) => {
  if (process.getuid?.() === 0) { t.skip("root ignores folder modes"); return; }
  const k = kitRepo(t);
  const systemctl = fakeSystemctl(k);
  k.publish("one");
  k.run();
  assert.equal(k.run(["--install-timer"], { PATH: systemctl.PATH }).status, 0);
  const timer = join(units(k), "agent-kit-update.timer");
  rmSync(timer);
  spawnSync("chmod", ["0555", units(k)]);
  t.after(() => spawnSync("chmod", ["0755", units(k)]));
  const install = k.run(["--install-timer"], { PATH: systemctl.PATH });
  assert.equal(install.status, 1, install.stdout + install.stderr);
  assert.ok(install.stdout.endsWith(`RESULT: fail update cannot write ${timer}\n`), install.stdout);
  assert.deepEqual(readdirSync(units(k)), ["agent-kit-update.service"]);
  const remove = k.run(["--remove-timer"], { PATH: systemctl.PATH });
  assert.equal(remove.status, 1, remove.stdout + remove.stderr);
  assert.ok(remove.stdout.endsWith(`RESULT: fail update cannot remove the timer's files from ${units(k)}\n`), remove.stdout);
  assert.deepEqual(readdirSync(units(k)), ["agent-kit-update.service"]);
});

test("kit update --remove-timer stops the timer, takes its files out and is safe to run again", (t) => {
  const k = kitRepo(t);
  const systemctl = fakeSystemctl(k);
  k.publish("one");
  k.run();
  assert.equal(k.run(["--install-timer"], { PATH: systemctl.PATH }).status, 0);
  const timer = join(units(k), "agent-kit-update.timer");
  const service = join(units(k), "agent-kit-update.service");
  // A failed stop leaves both files, so the timer can still be stopped by hand or by a second try.
  const stuck = k.run(["--remove-timer"], { PATH: systemctl.PATH, KIT_TEST_SYSTEMCTL_FAIL: "disable" });
  assert.equal(stuck.status, 1, stuck.stdout + stuck.stderr);
  assert.equal(stuck.stdout, "RESULT: fail update cannot stop agent-kit-update.timer; nothing removed\n");
  assert.ok(existsSync(timer) && existsSync(service));
  const remove = k.run(["--remove-timer"], { PATH: systemctl.PATH });
  assert.equal(remove.status, 0, remove.stdout + remove.stderr);
  assert.equal(remove.stdout, `removed ${timer}\nremoved ${service}\nRESULT: ok update timer removed\n`);
  assert.deepEqual(systemctl.calls().slice(3), ["--user disable --now agent-kit-update.timer", "--user disable --now agent-kit-update.timer", "--user daemon-reload"]);
  assert.equal(systemctl.active(), false);
  assert.equal(systemctl.enabled(), false);
  assert.deepEqual(readdirSync(units(k)), []);
  const again = k.run(["--remove-timer"], { PATH: systemctl.PATH });
  assert.equal(again.status, 0, again.stdout + again.stderr);
  assert.equal(again.stdout, "RESULT: ok update timer already removed\n");
  assert.equal(systemctl.calls().length, 6);
  // A timer file deleted by hand: the manager may still run the timer, so it is stopped; the service file and the
  // wants link go without a disable (which needs the timer file). A stop or manager that fails removes nothing.
  assert.equal(k.run(["--install-timer"], { PATH: systemctl.PATH }).status, 0);
  mkdirSync(join(units(k), "timers.target.wants"));
  symlinkSync(timer, join(units(k), "timers.target.wants/agent-kit-update.timer"));
  rmSync(timer);
  const show = "--user show --property=ActiveState --value agent-kit-update.timer";
  for (const [fail, line] of [["stop", "cannot stop agent-kit-update.timer"], ["show", "cannot reach the user manager to stop agent-kit-update.timer"]]) {
    const failed = k.run(["--remove-timer"], { PATH: systemctl.PATH, KIT_TEST_SYSTEMCTL_FAIL: fail });
    assert.equal(failed.status, 1, failed.stdout + failed.stderr);
    assert.equal(failed.stdout, `RESULT: fail update ${line}; nothing removed\n`);
    assert.ok(existsSync(service) && systemctl.active());
  }
  const before = systemctl.calls().length;
  assert.equal(k.run(["--remove-timer"], { PATH: systemctl.PATH }).stdout, `removed ${service}\nRESULT: ok update timer removed\n`);
  assert.deepEqual(systemctl.calls().slice(before), [show, "--user stop agent-kit-update.timer", "--user daemon-reload"]);
  assert.equal(systemctl.active(), false);
  assert.deepEqual(readdirSync(units(k), { recursive: true }), ["timers.target.wants"]);
  // Only the wants link left, the timer not running: the link goes without a stop.
  symlinkSync(timer, join(units(k), "timers.target.wants/agent-kit-update.timer"));
  const after = systemctl.calls().length;
  const link = k.run(["--remove-timer"], { PATH: systemctl.PATH });
  assert.equal(link.status, 0, link.stdout + link.stderr);
  assert.equal(link.stdout, "RESULT: ok update timer removed\n");
  assert.deepEqual(systemctl.calls().slice(after), [show, "--user daemon-reload"]);
  assert.deepEqual(readdirSync(units(k), { recursive: true }), ["timers.target.wants"]);
  // A reload that fails after the files went says so.
  writeFileSync(service, "left\n");
  const reload = k.run(["--remove-timer"], { PATH: systemctl.PATH, KIT_TEST_SYSTEMCTL_FAIL: "daemon-reload" });
  assert.equal(reload.status, 1, reload.stdout + reload.stderr);
  assert.ok(reload.stdout.endsWith("RESULT: fail update removed the timer's files but cannot reload the user manager (systemctl --user daemon-reload)\n"), reload.stdout);
  assert.equal(existsSync(service), false);
  // Neither touches the machine copy, and removing creates no data folder on a machine without a kit.
  assert.ok(existsSync(join(k.data, "current/kit")));
  const bare = kitRepo(t);
  assert.equal(bare.run(["--remove-timer"], { PATH: fakeSystemctl(bare).PATH }).stdout, "RESULT: ok update timer already removed\n");
  assert.equal(existsSync(bare.data), false);
});

test("kit update --install-timer fails plainly without a machine copy, without systemctl and when the timer cannot start", (t) => {
  const k = kitRepo(t);
  const systemctl = fakeSystemctl(k);
  const empty = k.run(["--install-timer"], { PATH: systemctl.PATH });
  assert.equal(empty.status, 1, empty.stdout + empty.stderr);
  assert.equal(empty.stdout, `RESULT: fail update no machine copy at ${k.data}/current to run; run kit update first\n`);
  assert.equal(existsSync(units(k)), false);
  assert.equal(existsSync(k.data), false);
  assert.deepEqual(systemctl.calls(), []);
  k.publish("one");
  k.run();
  for (const flag of ["--install-timer", "--remove-timer"]) {
    const missing = k.run([flag], { PATH: pathWithout(k, "systemctl") });
    assert.equal(missing.status, 1, missing.stdout + missing.stderr);
    assert.equal(missing.stdout, "RESULT: fail update no systemctl: the update timer needs systemd\n");
    rmSync(join(k.directory, "without-systemctl"), { recursive: true });
  }
  assert.equal(existsSync(units(k)), false);
  // A repo name systemd cannot hold in a quoted value (or one that looks like a placeholder) is refused before
  // anything is written.
  for (const repo of ['file:///tmp/a"b', "file:///tmp/a\\b", "file:///tmp/a\nb", "file:///tmp/a\tb", "file:///tmp/@DATA_HOME@"]) {
    const refused = k.run(["--install-timer"], { PATH: systemctl.PATH, KIT_REPO: repo });
    assert.equal(refused.status, 1, refused.stdout + refused.stderr);
    assert.equal(refused.stdout, `RESULT: fail update cannot write the timer's service, because ${repo.replace("\n", " ")} holds a quote, backslash, control character or the text @KIT@, @DATA_HOME@, @KIT_REPO@ or @PATH@\n`);
  }
  // So is a Node folder it cannot hold, and run on its own without Node it writes nothing.
  const quoted = k.run(["--install-timer"], { PATH: systemctl.PATH, KIT_NODE: '/tmp/a"b/node' });
  assert.equal(quoted.status, 1, quoted.stdout + quoted.stderr);
  assert.equal(quoted.stdout, `RESULT: fail update cannot write the timer's service, because /tmp/a"b:/usr/local/bin:/usr/bin:/bin holds a quote, backslash, control character or the text @KIT@, @DATA_HOME@, @KIT_REPO@ or @PATH@\n`);
  const noNode = k.run(["--install-timer"], { PATH: `${join(k.directory, "systemctl-bin")}:${pathWithout(k, "node")}`, KIT_NODE: undefined, CLAUDE_NODE_SEARCH_ROOT: join(k.directory, "empty") });
  assert.equal(noNode.status, 2, noNode.stdout + noNode.stderr);
  assert.equal(noNode.stdout, "RESULT: fail no Node >=24 found (system, npx cache or nvm)\n");
  rmSync(join(k.directory, "without-node"), { recursive: true });
  assert.equal(existsSync(units(k)), false);
  // A kit without its unit files fails before writing the one it lacks.
  const partial = join(k.directory, "partial");
  cpSync(resolve("."), partial, { recursive: true, filter: kitFiles });
  rmSync(join(partial, "systemd/agent-kit-update.service"));
  const lacking = spawnSync(join(partial, "kit.d/update"), ["--install-timer"], { env: { ...k.env, PATH: systemctl.PATH }, encoding: "utf8", timeout: 30_000 });
  assert.equal(lacking.status, 1, lacking.stdout + lacking.stderr);
  assert.ok(lacking.stdout.endsWith("RESULT: fail update this kit has no systemd/agent-kit-update.service\n"), lacking.stdout);
  assert.deepEqual(readdirSync(units(k)), ["agent-kit-update.timer"]);
  rmSync(units(k), { recursive: true });
  const start = "RESULT: fail update cannot start agent-kit-update.timer (systemctl --user status agent-kit-update.timer says why)\n";
  const reload = k.run(["--install-timer"], { PATH: systemctl.PATH, KIT_TEST_SYSTEMCTL_FAIL: "daemon-reload" });
  assert.equal(reload.status, 1, reload.stdout + reload.stderr);
  assert.ok(reload.stdout.endsWith(start), reload.stdout);
  assert.ok(!systemctl.calls().some((call) => call.includes("enable --now")), systemctl.calls().join("\n"));
  assert.deepEqual(readdirSync(units(k)).sort(), ["agent-kit-update.service", "agent-kit-update.timer"]);
  const failed = k.run(["--install-timer"], { PATH: systemctl.PATH, KIT_TEST_SYSTEMCTL_FAIL: "enable --now" });
  assert.equal(failed.status, 1, failed.stdout + failed.stderr);
  assert.equal(failed.stdout, start);
  // The files a failed start left are unchanged, yet this is the run that turns the timer on.
  assert.equal(k.run(["--install-timer"], { PATH: systemctl.PATH }).stdout, installed);
  assert.equal(systemctl.enabled(), true);
  // Also when enable got as far as enabling it, or when it was stopped by hand.
  for (const leave of [{ KIT_TEST_SYSTEMCTL_HALF: "1" }, {}]) {
    spawnSync("systemctl", ["--user", "stop", "agent-kit-update.timer"], { env: { ...k.env, PATH: systemctl.PATH } });
    if (Object.keys(leave).length) assert.equal(k.run(["--install-timer"], { PATH: systemctl.PATH, ...leave }).status, 1);
    assert.equal(systemctl.enabled() && !systemctl.active(), true);
    assert.equal(k.run(["--install-timer"], { PATH: systemctl.PATH }).stdout, installed);
    assert.equal(systemctl.active(), true);
  }
  for (const flags of [["--previous", "--install-timer"], ["--install-timer", "--remove-timer"]]) {
    const both = k.run(flags, { PATH: systemctl.PATH });
    assert.equal(both.status, 2, both.stdout + both.stderr);
    assert.equal(both.stdout, "RESULT: fail update takes one of --previous, --install-timer and --remove-timer\n");
  }
  // The same flag twice is one request.
  assert.equal(k.run(["--install-timer", "--install-timer"], { PATH: systemctl.PATH }).stdout, already);
});

test("without Node 24 the front door still runs kit update, and ends with one RESULT line", (t) => {
  // A timer installed before its service carried a PATH may not reach Node 24: it still brings the next kit.
  const k = kitRepo(t);
  const sha = k.publish("one");
  // A relative playwright module from the caller needs a project root, which this run has not looked for.
  const env = { ...k.env, PATH: pathWithout(k, "node"), KIT_NODE: undefined, CLAUDE_NODE_SEARCH_ROOT: join(k.directory, "empty"), KIT_ROOT: undefined, KIT_PLAYWRIGHT_MODULE: "node_modules/playwright" };
  const frontDoor = (extra: NodeJS.ProcessEnv = {}) => spawnSync(resolve("kit"), ["update"], { cwd: k.directory, encoding: "utf8", timeout: 30_000, env: { ...env, ...extra } });
  const updated = frontDoor();
  assert.equal(updated.status, 0, updated.stdout + updated.stderr);
  assert.equal(readlinkSync(join(k.data, "current")), sha);
  assert.equal(updated.stdout.trimEnd().split("\n").at(-1), `RESULT: ok update ${sha.slice(0, 7)} (was none)`);
  assert.match(updated.stderr, /no Node >=24 found/);
  // A fetch that fails still says what failed, holding back the URL it cannot hide.
  const offline = frontDoor({ KIT_REPO: "https://u:fake-token@kit.invalid/kit.git", GIT_TERMINAL_PROMPT: "0" });
  assert.notEqual(offline.status, 0);
  const lines = offline.stdout.trimEnd().split("\n");
  assert.equal(lines.filter(line => line.startsWith("RESULT: ")).length, 1);
  assert.match(lines.at(-1)!, /^RESULT: fail update .*\(URL held back\)/);
  assert.equal(offline.stdout.includes("fake-token"), false);
  // An update that stops without a RESULT line (its data folder cannot be made) gets one from the front door.
  writeFileSync(join(k.directory, "a-file"), "");
  const stopped = frontDoor({ XDG_DATA_HOME: join(k.directory, "a-file/data") });
  assert.notEqual(stopped.status, 0);
  assert.equal(stopped.stdout.trimEnd().split("\n").filter(line => line.startsWith("RESULT: ")).length, 1);
  assert.match(stopped.stdout, new RegExp(`RESULT: fail update exited ${stopped.status} without a RESULT line\\n$`));
  // Installing the timer bakes in no Node the front door could not find, even one a parent left in KIT_NODE.
  fakeSystemctl(k);
  const timer = spawnSync(resolve("kit"), ["update", "--install-timer"], { cwd: k.directory, encoding: "utf8", timeout: 30_000,
    env: { ...env, PATH: `${join(k.directory, "systemctl-bin")}:${env.PATH}`, KIT_NODE: "/nowhere/node" } });
  assert.equal(timer.status, 2, timer.stdout + timer.stderr);
  assert.equal(timer.stdout, "RESULT: fail no Node >=24 found (system, npx cache or nvm)\n");
  assert.equal(existsSync(units(k)), false);
});

test("a kit whose kit-lib.mjs does not load still runs kit update and --previous, the way to repair it", (t) => {
  const k = kitRepo(t);
  const broken = join(k.directory, "broken-kit");
  cpSync(resolve("."), broken, { recursive: true, filter: kitFiles });
  writeFileSync(join(broken, "kit-lib.mjs"), 'throw new Error("boom");\n');
  const frontDoor = (...args: string[]) => spawnSync(join(broken, "kit"), args, { cwd: k.directory, encoding: "utf8", timeout: 30_000, env: k.env });
  const last = (stdout: string) => stdout.trimEnd().split("\n").at(-1);
  const one = k.publish("one");
  const first = frontDoor("update");
  assert.equal(first.status, 0, first.stdout + first.stderr);
  assert.equal(last(first.stdout), `RESULT: ok update ${short(one)} (was none)`);
  assert.equal(k.link("current"), one);
  assert.match(first.stderr, /boom/);
  const two = k.publish("two");
  assert.equal(frontDoor("update").status, 0);
  const back = frontDoor("update", "--previous");
  assert.equal(back.status, 0, back.stdout + back.stderr);
  assert.equal(last(back.stdout), `RESULT: ok update --previous ${short(one)} (was ${short(two)})`);
  assert.equal(k.link("current"), one);
  // Every other command still says the library did not run, and runs nothing.
  const unit = frontDoor("unit");
  assert.equal(unit.status, 2);
  assert.equal(unit.stdout, "RESULT: fail kit-lib.mjs did not run (its error is above)\n");
  // So does a run that already knows its root (the launcher outside git, or a nested kit call).
  const known = spawnSync(join(broken, "kit"), ["unit"], { cwd: k.directory, encoding: "utf8", timeout: 30_000, env: { ...k.env, KIT_ROOT: k.directory } });
  assert.equal(known.status, 2, known.stdout + known.stderr);
  assert.equal(known.stdout, "RESULT: fail kit-lib.mjs did not run (its error is above)\n");
});

test("without Node 24 a kit update stopped by SIGTERM ends with the front door's interrupted line", async (t) => {
  // systemd stops the timer's service with SIGTERM: the run still ends with one RESULT line, as it does with Node.
  const k = kitRepo(t);
  k.publish("one");
  const bin = join(k.directory, "slow-git"), mark = join(k.directory, "git-started");
  mkdirSync(bin);
  writeFileSync(join(bin, "git"), `#!/bin/sh\ntouch '${mark}'\nexec sleep 10 > /dev/null 2>&1\n`, { mode: 0o755 });
  const env = { ...k.env, PATH: `${bin}:${pathWithout(k, "node")}`, KIT_NODE: undefined, CLAUDE_NODE_SEARCH_ROOT: join(k.directory, "empty") };
  const update = spawn(resolve("kit"), ["update"], { cwd: k.directory, env });
  let stdout = "";
  update.stdout.setEncoding("utf8").on("data", (text) => { stdout += text; });
  const closed = new Promise((accept) => update.once("close", (status) => accept(status)));
  for (let i = 0; i < 250 && !existsSync(mark); i++) await new Promise((accept) => setTimeout(accept, 20));
  assert.ok(existsSync(mark), "update reached git");
  update.kill("SIGTERM");
  assert.equal(await closed, 143);
  assert.equal(stdout, "RESULT: fail update interrupted\n");
});

test("an interrupted switch keeps the previous kit on update and rollback", t => {
  const k = kitRepo(t);
  const a = k.publish("first");
  assert.equal(k.run().status, 0);
  const b = k.publish("second");
  assert.equal(k.run().status, 0);
  const c = k.publish("third");
  // Stop just after the current link changes.
  const bin = join(k.directory, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "mv"), `#!/bin/bash
if [[ \${!#} == */current ]]; then /bin/mv "$@"; exit 17; fi
exec /bin/mv "$@"
`, { mode: 0o755 });
  const interrupted = { PATH: bin + ":" + process.env.PATH };
  assert.notEqual(k.run([], interrupted).status, 0);
  assert.equal(k.link("current"), c);
  assert.equal(k.run().status, 0);
  assert.equal(k.link("previous"), b);
  assert.notEqual(k.run(["--previous"], interrupted).status, 0);
  assert.equal(k.link("current"), b);
  assert.equal(k.run().status, 0);
  assert.equal(k.link("current"), b);
  assert.equal(k.link("previous"), c);
  assert.equal(readFileSync(join(k.data,"held"),"utf8").trim(),c);
  assert.ok(existsSync(join(k.data,a)));
});

test("an unreadable switch gives a clear failure and does not block the next update", t => {
  const k = kitRepo(t);
  const head = k.publish("first");
  assert.equal(k.run().status, 0);
  for (const invalid of ["garbage", "garbage\n"]) {
    writeFileSync(join(k.data, ".switch"), invalid);
    const attempt = k.run();
    assert.notEqual(attempt.status, 0);
    assert.match(attempt.stdout, /RESULT: fail update .*switch/);
    assert.ok(readdirSync(k.data).some(name => name.startsWith(".switch.invalid.")));
  }
  assert.equal(k.link("current"), head);
  assert.equal(k.run().status, 0);
});

test("an invalid current link is named before creating a switch record", t => {
  const k = kitRepo(t);
  const a = k.publish("first");
  assert.equal(k.run().status, 0);
  rmSync(join(k.data, "current"));
  symlinkSync(join(k.data, a), join(k.data, "current"));
  k.publish("second");
  const attempt = k.run();
  assert.notEqual(attempt.status, 0);
  assert.match(attempt.stdout, /RESULT: fail update .*current/);
  assert.equal(existsSync(join(k.data, ".switch")), false);
});

test("the older installed updater sees the hold immediately after rollback", t => {
  const k = kitRepo(t);
  const script = join(k.directory, "kit-work/kit.d/update");
  const source = readFileSync(script, "utf8");
  // The earlier updater only knows current, previous and held.
  writeFileSync(script, source.replace('if [[ -f $data/.switch ]]; then finish_switch; fi', ''));
  const old = k.publish("before switch recovery");
  assert.equal(k.run().status, 0);
  writeFileSync(script, source);
  const newer = k.publish("with recovery");
  assert.equal(k.run().status, 0);
  const bin = join(k.directory, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "mv"), `#!/bin/bash
/bin/mv "$@" || exit 1
if [[ \${!#} == */current ]]; then exit 17; fi
`, { mode: 0o755 });
  assert.notEqual(k.run(["--previous"], { PATH: bin + ":" + process.env.PATH }).status, 0);
  assert.equal(k.link("current"), old);
  const timer = spawnSync(join(k.data,"current/kit"), ["update"], {env:k.env,encoding:"utf8",timeout:30000});
  assert.equal(timer.status, 0, timer.stdout + timer.stderr);
  assert.equal(k.link("current"), old);
  assert.equal(k.link("previous"), newer);
});

test("an older updater that already moved ahead makes the interrupted switch obsolete", t => {
  const k = kitRepo(t);
  const a = k.publish("first");
  assert.equal(k.run().status, 0);
  const b = k.publish("second");
  assert.equal(k.run().status, 0);
  writeFileSync(join(k.data,".switch"), `${a} ${a} yes\n`);
  assert.equal(k.run().status, 0);
  assert.equal(k.link("current"), b);
  assert.equal(k.link("previous"), a);
  assert.equal(existsSync(join(k.data,".switch")), false);
});

test("an interrupted switch finishes after writing previous but before moving current", t => {
  const k = kitRepo(t);
  const first = k.publish("first");
  assert.equal(k.run().status, 0);
  const next = k.publish("next");
  const bin = join(k.directory, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin,"mv"), `#!/bin/bash
if [[ \${!#} == */current ]]; then exit 17; fi
exec /bin/mv "$@"
`, {mode:0o755});
  const stop = {PATH:bin+":"+process.env.PATH};
  assert.notEqual(k.run([],stop).status, 0);
  assert.equal(k.link("current"), first);
  assert.equal(k.run().status, 0);
  assert.equal(k.link("current"), next);
  assert.equal(k.link("previous"), first);
  assert.notEqual(k.run(["--previous"],stop).status, 0);
  assert.equal(k.link("current"), next);
  assert.equal(k.run().status, 0);
  assert.equal(k.link("current"), first);
  assert.equal(k.link("previous"), next);
  assert.equal(readFileSync(join(k.data,"held"),"utf8").trim(), next);
});
