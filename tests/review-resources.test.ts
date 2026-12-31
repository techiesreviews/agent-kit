import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { healthyResourceSnapshot, kitEnv } from "./support/kit-env.ts";
// @ts-expect-error The kit's helpers are plain JavaScript without declarations.
import {
  checkReviewResources,
  parseCgroupAnonBytes,
  parseCgroupLimit,
  parseLoadAvg,
  parseMemAvailableBytes,
  parseMemoryPressure,
} from "../review-resources.mjs";
// @ts-expect-error The kit's helpers are plain JavaScript without declarations.
import { checkMainReviewResources, review as reviewRun, secondLook as secondLookRun } from "../review-run.mjs";

const GIB = 1024 ** 3;
const MIB = 1024 ** 2;
const kit = resolve("kit");
const reviewBin = resolve("kit.d/review");
const reviewTestBin = resolve("tests/support/review-test-cli.mjs");
const prBin = resolve("kit.d/pr");

function temp(t: { after: (fn: () => void) => void }, prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function healthySnapshot(overrides: Record<string, unknown> = {}) {
  return {
    ...healthyResourceSnapshot(),
    ...overrides,
  };
}

function linuxReaders(files: Record<string, string | Error>, {
  host = "ubulex-test",
  cpuCount = 16,
  uid = 1000,
  mounts = {
    availBytes: 500 * GIB,
    totalInodes: 1_000_000,
    freeInodes: 500_000,
    type: 0xef53,
  },
  sliceExists = true,
}: {
  host?: string;
  cpuCount?: number;
  uid?: number;
  mounts?: { availBytes: number; totalInodes: number; freeInodes: number; type: number };
  sliceExists?: boolean;
} = {}) {
  const sliceDir = `/sys/fs/cgroup/user.slice/user-${uid}.slice/user@${uid}.service/app.slice/app-kitjobs.slice`;
  return {
    platform: "linux",
    hostname: () => host,
    cpus: () => Array.from({ length: cpuCount }, () => ({})),
    getuid: () => uid,
    existsSync: (path: string) => {
      if (path === sliceDir) return sliceExists;
      if (path.endsWith("/app-kitjobs.slice")) return sliceExists;
      return true;
    },
    readFileSync: (path: string) => {
      if (Object.hasOwn(files, path)) {
        const value = files[path];
        if (value instanceof Error) throw value;
        return value;
      }
      const err = new Error(`ENOENT: ${path}`) as NodeJS.ErrnoException;
      err.code = "ENOENT";
      throw err;
    },
    statfsSync: (path: string) => ({
      bsize: 4096,
      bavail: Math.floor(mounts.availBytes / 4096),
      files: mounts.totalInodes,
      ffree: mounts.freeInodes,
      type: path === "/tmp" || path === "/dev/shm" ? 0x01021994 : mounts.type,
    }),
  };
}

function defaultLinuxFiles(overrides: Record<string, string | Error> = {}, uid = 1000) {
  const sliceDir = `/sys/fs/cgroup/user.slice/user-${uid}.slice/user@${uid}.service/app.slice/app-kitjobs.slice`;
  return {
    "/proc/loadavg": "1.50 1.40 1.30 1/500 12345\n",
    "/proc/meminfo": `MemTotal:       30055320 kB\nMemAvailable:   ${Math.floor((20 * GIB) / 1024)} kB\n`,
    "/proc/pressure/memory": "some avg10=0.00 avg60=0.01 avg300=0.00 total=10\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=2\n",
    "/proc/self/cgroup": `0::/user.slice/user-${uid}.slice/user@${uid}.service/app.slice/app-kitjobs.slice\n`,
    [`${sliceDir}/memory.stat`]: `anon ${1 * GIB}\nfile ${512 * MIB}\n`,
    [`${sliceDir}/memory.high`]: `${10 * GIB}\n`,
    [`${sliceDir}/memory.max`]: `${14 * GIB}\n`,
    ...overrides,
  };
}

function makeTempRepo(t: { after: (fn: () => void) => void }, prefix: string) {
  const dir = temp(t, prefix);
  const repo = join(dir, "repo");
  const bin = join(dir, "bin");
  const state = join(dir, "state");
  const callsLog = join(dir, "calls.log");
  mkdirSync(repo, { recursive: true });
  mkdirSync(bin, { recursive: true });
  mkdirSync(state, { recursive: true });

  const git = (...args: string[]) => {
    const out = spawnSync("git", ["-C", repo, "-c", "user.name=T", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8" });
    assert.equal(out.status, 0, out.stderr);
    return out.stdout.trim();
  };
  git("init", "-q", "-b", "dev");
  mkdirSync(join(repo, "scripts/agents"), { recursive: true });
  writeFileSync(join(repo, "scripts/agents/kit.json"), JSON.stringify({ project: "res-test", mainRoot: repo, branches: { land: "dev" } }));
  writeFileSync(join(repo, "app.ts"), "export const a = 1;\n");
  git("add", ".");
  git("commit", "-qm", "base");
  const baseSha = git("rev-parse", "HEAD");
  git("update-ref", "refs/remotes/origin/dev", baseSha);
  writeFileSync(join(repo, "app.ts"), "export const a = 2;\n");
  git("add", ".");
  git("commit", "-qm", "change");

  const report = "REVIEW_STATUS: complete\nDefects: none\nValidation gaps: none.\n";
  writeFileSync(join(bin, "claude"), `#!/bin/sh\necho claude >> "${callsLog}"\nmodel="claude-opus-5-5"\nwhile [ $# -gt 0 ]; do case "$1" in --model) model="$2"; shift 2;; *) shift;; esac; done\nprintf '{"type":"result","result":%s,"session_id":"s1","modelUsage":{"%s":{}}}\\n' '${JSON.stringify(report)}' "$model"\n`);
  writeFileSync(join(bin, "codex"), `#!/bin/sh\necho codex >> "${callsLog}"\nmodel=""\nwhile [ $# -gt 0 ]; do case "$1" in -o) out="$2"; shift 2;; -m) model="$2"; shift 2;; *) shift;; esac; done\necho "model: $model"\nprintf '%s' "${report}" > "$out"\n`);
  writeFileSync(join(bin, "grok"), `#!/bin/sh\necho grok >> "${callsLog}"\nprintf '%s\\n' '{"type":"text","text":"${report.replace(/\n/g, "\\n")}"}'\n`);
  writeFileSync(join(bin, "gh"), `#!/bin/sh\nif [ "$1" = "repo" ]; then echo '{"visibility":"PRIVATE"}'; fi\nexit 0\n`);
  for (const name of ["claude", "codex", "grok", "gh"]) chmodSync(join(bin, name), 0o755);

  const codexHome = join(dir, "codex");
  mkdirSync(codexHome, { recursive: true });
  writeFileSync(join(codexHome, "auth.json"), "{}\n");
  return { dir, repo, bin, state, callsLog, codexHome, git };
}

test("Linux telemetry parsers read valid /proc and cgroup lines, distinguish valid max from failed reads, and reject invalid input", () => {
  assert.equal(parseLoadAvg("1.92 1.96 3.53 2/915 12345\n"), 1.92);
  assert.equal(parseLoadAvg("not-a-number"), null);
  assert.equal(parseMemAvailableBytes("MemTotal: 30055320 kB\nMemAvailable: 23784196 kB\n"), 23784196 * 1024);
  assert.equal(parseMemAvailableBytes("MemTotal: 30055320 kB\n"), null);
  assert.deepEqual(
    parseMemoryPressure("some avg10=0.00 avg60=0.42 avg300=0.10 total=10\nfull avg10=0.00 avg60=0.05 avg300=0.00 total=2\n"),
    { someAvg60: 0.42, fullAvg60: 0.05 },
  );
  assert.equal(parseMemoryPressure("some avg10=0.00\n"), null);
  assert.equal(parseCgroupAnonBytes("anon 197378048\nfile 1727741952\n"), 197378048);
  assert.equal(parseCgroupAnonBytes("file 1727741952\n"), null);
  assert.deepEqual(parseCgroupLimit("10737418240\n"), { kind: "bytes", bytes: 10737418240 });
  assert.deepEqual(parseCgroupLimit("0\n"), { kind: "bytes", bytes: 0 });
  assert.deepEqual(parseCgroupLimit("max\n"), { kind: "unlimited" });
  assert.equal(parseCgroupLimit(""), null);
  assert.equal(parseCgroupLimit("not-a-limit\n"), null);
});

test("enough room on ubulex passes every resource check", t => {
  const dir = temp(t, "kit-res-ok-");
  const result = checkReviewResources({ root: dir, reviewsDir: join(dir, ".scratch/reviews"), snapshot: healthySnapshot() });
  assert.equal(result.ok, true);
  assert.equal(result.deferred, false);
  assert.deepEqual(result.reasons, []);
});

test("required cgroup limits distinguish valid unlimited (max) from failed reads and respect the actual lower bound", t => {
  const dir = temp(t, "kit-res-cgroup-");
  const checkFiles = (overrides: Record<string, string | Error>) =>
    checkReviewResources({
      root: dir,
      reviewsDir: join(dir, ".scratch/reviews"),
      readers: linuxReaders(defaultLinuxFiles(overrides)),
    });
  const sliceDir = "/sys/fs/cgroup/user.slice/user-1000.slice/user@1000.service/app.slice/app-kitjobs.slice";

  // memory.high=max (valid unlimited) + memory.max=6 GiB respects 6 GiB lower bound.
  const maxLowerPass = checkFiles({
    [`${sliceDir}/memory.stat`]: `anon ${Math.round(2.5 * GIB)}\n`,
    [`${sliceDir}/memory.high`]: "max\n",
    [`${sliceDir}/memory.max`]: `${6 * GIB}\n`,
  });
  assert.equal(maxLowerPass.ok, true, maxLowerPass.summary);
  const maxLowerDefer = checkFiles({
    [`${sliceDir}/memory.stat`]: `anon ${Math.round(3.5 * GIB)}\n`,
    [`${sliceDir}/memory.high`]: "max\n",
    [`${sliceDir}/memory.max`]: `${6 * GIB}\n`,
  });
  assert.equal(maxLowerDefer.ok, false);
  assert.match(maxLowerDefer.summary, /shared Kit memory full.*6 GiB/);

  // memory.high=5 GiB + memory.max=max respects 5 GiB lower bound.
  const highLowerDefer = checkFiles({
    [`${sliceDir}/memory.stat`]: `anon ${Math.round(2.5 * GIB)}\n`,
    [`${sliceDir}/memory.high`]: `${5 * GIB}\n`,
    [`${sliceDir}/memory.max`]: "max\n",
  });
  assert.equal(highLowerDefer.ok, false);
  assert.match(highLowerDefer.summary, /shared Kit memory full.*5 GiB/);

  // Both memory.high=max and memory.max=max (valid unlimited) use the 10 GiB shared Kit budget.
  const bothUnlimitedPass = checkFiles({
    [`${sliceDir}/memory.stat`]: `anon ${6 * GIB}\n`,
    [`${sliceDir}/memory.high`]: "max\n",
    [`${sliceDir}/memory.max`]: "max\n",
  });
  assert.equal(bothUnlimitedPass.ok, true, bothUnlimitedPass.summary);
  const bothUnlimitedDefer = checkFiles({
    [`${sliceDir}/memory.stat`]: `anon ${Math.round(7.5 * GIB)}\n`,
    [`${sliceDir}/memory.high`]: "max\n",
    [`${sliceDir}/memory.max`]: "max\n",
  });
  assert.equal(bothUnlimitedDefer.ok, false);
  assert.match(bothUnlimitedDefer.summary, /shared Kit memory full.*10 GiB/);

  // Zero limit is a real 0-byte cap and defers.
  const zeroLimit = checkFiles({ [`${sliceDir}/memory.high`]: "0\n" });
  assert.equal(zeroLimit.ok, false);
  assert.match(zeroLimit.summary, /shared Kit memory full/);

  // Failed reads or corrupt values on memory.high or memory.max MUST defer (never silently fall back to 10 GiB).
  const eacces = Object.assign(new Error("EACCES"), { code: "EACCES" });
  const highFailed = checkFiles({ [`${sliceDir}/memory.high`]: eacces });
  assert.equal(highFailed.ok, false);
  assert.match(highFailed.summary, /memory\.high.*could not be read/i);

  const maxFailed = checkFiles({ [`${sliceDir}/memory.max`]: eacces });
  assert.equal(maxFailed.ok, false);
  assert.match(maxFailed.summary, /memory\.max.*could not be read/i);

  const highCorrupt = checkFiles({ [`${sliceDir}/memory.high`]: "garbage\n" });
  assert.equal(highCorrupt.ok, false);
  assert.match(highCorrupt.summary, /memory\.high.*could not be read/i);
});

test("busy CPU load, low available memory, memory-backed pressure, PSI pressure, shared Kit slice, low disk or low inodes defer visibly", t => {
  const dir = temp(t, "kit-res-busy-");
  const check = (snapshot: Record<string, unknown>) =>
    checkReviewResources({ root: dir, reviewsDir: join(dir, ".scratch/reviews"), snapshot });

  const cpu = check(healthySnapshot({ load1: 12.1 }));
  assert.equal(cpu.ok, false);
  assert.equal(cpu.deferred, true);
  assert.match(cpu.summary, /CPU load/i);

  const mem = check(healthySnapshot({ memAvailableBytes: 10 * GIB }));
  assert.equal(mem.ok, false);
  assert.match(mem.summary, /available memory/i);

  const noTmpfsMounts = (healthySnapshot().mounts as Array<Record<string, unknown>>).map(m => ({ ...m, memoryBacked: false }));
  assert.equal(check(healthySnapshot({ memAvailableBytes: 11.1 * GIB, mounts: noTmpfsMounts })).ok, true);
  const withTmpfs = check(healthySnapshot({ memAvailableBytes: 11.1 * GIB }));
  assert.equal(withTmpfs.ok, false);
  assert.match(withTmpfs.summary, /memory-backed|available memory/i);

  assert.equal(check(healthySnapshot({ pressureSomeAvg60: 1.2 })).ok, false);
  assert.equal(check(healthySnapshot({ pressureSomeAvg60: 0.5, pressureFullAvg60: 5.5 })).ok, false);

  const slice = check(healthySnapshot({ sliceAnonBytes: 7.5 * GIB }));
  assert.equal(slice.ok, false);
  assert.match(slice.summary, /shared Kit memory|app-kitjobs\.slice/i);

  const lowDiskMounts = (healthySnapshot().mounts as Array<Record<string, unknown>>).map(m => m.label === "/tmp" ? { ...m, availBytes: 32 * MIB } : m);
  assert.equal(check(healthySnapshot({ mounts: lowDiskMounts })).ok, false);

  const lowInodeMounts = (healthySnapshot().mounts as Array<Record<string, unknown>>).map(m => m.label === "/dev/shm" ? { ...m, freeInodes: 50 } : m);
  assert.equal(check(healthySnapshot({ mounts: lowInodeMounts })).ok, false);
});

test("Linux defers on an unknown inode count, and accepts file systems that keep no inode limit", t => {
  const dir = temp(t, "kit-res-inodes-");
  const check = (totalInodes: number, freeInodes: number) => checkReviewResources({ root: dir, reviewsDir: join(dir, ".scratch/reviews"),
    readers: linuxReaders(defaultLinuxFiles(), { mounts: { availBytes: 500 * GIB, totalInodes, freeInodes, type: 0x9123683e } }) });
  for (const [total, free] of [[NaN, 0], [NaN, 500_000], [-1, 0], [Infinity, 500_000], [0, 500_000], [0, NaN], [1_000_000, NaN], [1_000_000, -1]]) {
    const result = check(total, free);
    assert.equal(result.deferred, true, `${total} total, ${free} free`);
    assert.match(result.summary, /free inodes on project could not be read/, `${total} total, ${free} free`);
  }
  assert.match(check(1_000_000, 0).summary, /low free inodes on project/);
  // btrfs, vfat and a tmpfs without an inode limit report 0 in total and 0 free: they cannot run out of inodes.
  assert.equal(check(0, 0).ok, true, check(0, 0).summary);
  assert.equal(check(1_000_000, 500_000).ok, true);
  // A snapshot that leaves the counts out is unknown too.
  const mounts = (healthySnapshot().mounts as Array<Record<string, unknown>>).map(({ totalInodes: _total, ...mount }) => ({ ...mount, freeInodes: 0 }));
  assert.equal(checkReviewResources({ root: dir, snapshot: healthySnapshot({ mounts }) }).deferred, true);
});

test("unknown or unreadable resource telemetry fails closed and defers visibly even with a stray KIT_REVIEW_RESOURCES env var", t => {
  const dir = temp(t, "kit-res-unknown-");
  const fakeHealthyFile = join(dir, "fake-healthy.json");
  writeFileSync(fakeHealthyFile, JSON.stringify(healthySnapshot()));

  // A stray KIT_REVIEW_RESOURCES pointing to a fabricated healthy file MUST NOT bypass real missing host metrics.
  const missingPsi = checkReviewResources({
    root: dir,
    reviewsDir: join(dir, ".scratch/reviews"),
    env: { ...process.env, KIT_REVIEW_RESOURCES: fakeHealthyFile },
    readers: linuxReaders(defaultLinuxFiles({ "/proc/pressure/memory": Object.assign(new Error("ENOENT"), { code: "ENOENT" }) })),
  });
  assert.equal(missingPsi.ok, false, "must ignore KIT_REVIEW_RESOURCES and fail closed when real /proc/pressure/memory is missing");
  assert.match(missingPsi.summary, /memory pressure could not be read/i);

  const missingLoad = checkReviewResources({
    root: dir,
    reviewsDir: join(dir, ".scratch/reviews"),
    env: { ...process.env, KIT_REVIEW_RESOURCES: fakeHealthyFile },
    readers: linuxReaders(defaultLinuxFiles({ "/proc/loadavg": Object.assign(new Error("ENOENT"), { code: "ENOENT" }) })),
  });
  assert.equal(missingLoad.ok, false);
  assert.match(missingLoad.summary, /CPU load could not be read/i);

  const missingSlice = checkReviewResources({
    root: dir,
    reviewsDir: join(dir, ".scratch/reviews"),
    env: { ...process.env, KIT_REVIEW_RESOURCES: fakeHealthyFile },
    readers: linuxReaders(defaultLinuxFiles({
      "/sys/fs/cgroup/user.slice/user-1000.slice/user@1000.service/app.slice/app-kitjobs.slice/memory.stat": Object.assign(new Error("ENOENT"), { code: "ENOENT" }),
    })),
  });
  assert.equal(missingSlice.ok, false);
  assert.match(missingSlice.summary, /shared Kit memory/i);

  assert.equal(checkReviewResources({ root: dir, reviewsDir: join(dir, ".scratch/reviews"), snapshot: healthySnapshot({ load1: null }) }).ok, false);
  assert.equal(checkReviewResources({ root: dir, reviewsDir: join(dir, ".scratch/reviews"), snapshot: healthySnapshot({ memAvailableBytes: null }) }).ok, false);
  assert.equal(checkReviewResources({ root: dir, reviewsDir: join(dir, ".scratch/reviews"), snapshot: healthySnapshot({ pressureSomeAvg60: null }) }).ok, false);
  assert.equal(checkReviewResources({ root: dir, reviewsDir: join(dir, ".scratch/reviews"), snapshot: healthySnapshot({ sliceAnonBytes: null, requireSlice: true }) }).ok, false);
  assert.equal(checkReviewResources({
    root: dir,
    reviewsDir: join(dir, ".scratch/reviews"),
    snapshot: healthySnapshot({
      mounts: (healthySnapshot().mounts as Array<Record<string, unknown>>).map(m => m.label === "review output" ? { label: "review output", path: "/missing", error: "EACCES" } : m),
    }),
  }).ok, false);
});

test("Linux outside the shared Kit machine checks storage only, as on other platforms", t => {
  const dir = temp(t, "kit-res-small-linux-");
  const files = { "/proc/loadavg": "15.00 9.00 5.00 1/500 12345\n", "/proc/meminfo": `MemTotal: 16777216 kB\nMemAvailable: ${Math.floor((6 * GIB) / 1024)} kB\n` };
  const base = linuxReaders(files, { host: "small-box", sliceExists: false });
  // No Kit slice file under HOME either, and no /proc/pressure/memory (a kernel without that reporting).
  const readers = { ...base, existsSync: (path: string) => !path.endsWith("app-kitjobs.slice") && base.existsSync(path) };
  const small = checkReviewResources({ root: dir, reviewsDir: dir, readers });
  assert.equal(small.ok, true, small.summary);

  const full = linuxReaders(files, { host: "small-box", sliceExists: false, mounts: { availBytes: 1 * MIB, totalInodes: 1_000_000, freeInodes: 500_000, type: 0xef53 } });
  const noSpace = checkReviewResources({ root: dir, reviewsDir: dir, readers: { ...full, existsSync: readers.existsSync } });
  assert.match(noSpace.summary, /low free space/);
  assert.doesNotMatch(noSpace.summary, /CPU|memory/);

  // A machine with Kit's shared slice, whatever its name, still gets every check.
  const shared = checkReviewResources({ root: dir, reviewsDir: dir, readers: linuxReaders(files, { host: "small-box" }) });
  assert.match(shared.summary, /high CPU load.*low available memory.*memory pressure could not be read/);
});

test("other platforms (macOS and Windows) keep working without Linux proc or cgroup files", t => {
  const dir = temp(t, "kit-res-other-");
  const win = checkReviewResources({
    root: dir,
    reviewsDir: join(dir, ".scratch/reviews"),
    snapshot: {
      platform: "win32",
      hostname: "LexTop",
      mounts: [
        { label: "project", path: "D:\\Projects\\app", availBytes: 50 * GIB, totalInodes: 0, freeInodes: 0, memoryBacked: false },
        { label: "review output", path: "D:\\Projects\\app\\.scratch\\reviews", availBytes: 50 * GIB, totalInodes: 0, freeInodes: 0, memoryBacked: false },
        { label: "temp", path: "C:\\Temp", availBytes: 20 * GIB, totalInodes: 0, freeInodes: 0, memoryBacked: false },
      ],
    },
  });
  assert.equal(win.ok, true, win.summary);

  const mac = checkReviewResources({
    root: dir,
    reviewsDir: join(dir, ".scratch/reviews"),
    snapshot: {
      platform: "darwin",
      hostname: "macbook",
      mounts: [
        { label: "project", path: "/Users/lex/app", availBytes: 50 * GIB, totalInodes: 1_000_000, freeInodes: 500_000, memoryBacked: false },
        { label: "review output", path: "/Users/lex/app/.scratch/reviews", availBytes: 50 * GIB, totalInodes: 1_000_000, freeInodes: 500_000, memoryBacked: false },
        { label: "temp", path: "/var/folders/tmp", availBytes: 50 * GIB, totalInodes: 1_000_000, freeInodes: 500_000, memoryBacked: false },
      ],
    },
  });
  assert.equal(mac.ok, true, mac.summary);
});

test("real read-only live preflight on ubulex reads real host metrics and ignores any stray KIT_REVIEW_RESOURCES", t => {
  const dir = temp(t, "kit-res-live-");
  const broken = join(dir, "broken-does-not-exist.json");
  const fakeBusy = join(dir, "fake-busy.json");
  writeFileSync(fakeBusy, JSON.stringify(healthySnapshot({ load1: 999, memAvailableBytes: 0 })));

  // Live read-only check on the current host with stray broken and fake-busy KIT_REVIEW_RESOURCES variables.
  for (const stray of [undefined, broken, fakeBusy]) {
    const env = stray ? { ...process.env, KIT_REVIEW_RESOURCES: stray } : { ...process.env };
    const result = checkReviewResources({ root: resolve("."), reviewsDir: resolve(".scratch/reviews"), env });
    assert.equal(result.platform, process.platform);
    assert.ok(Array.isArray(result.snapshot.mounts) && result.snapshot.mounts.length >= 2);
    assert.doesNotMatch(result.summary, /broken-does-not-exist|could not read resource snapshot|999/);
    if (process.platform === "linux") {
      assert.ok(Number.isFinite(result.snapshot.cpus) && result.snapshot.cpus >= 1);
      assert.ok(Number.isFinite(result.snapshot.load1) && result.snapshot.load1 < 999);
      assert.ok(Number.isFinite(result.snapshot.memAvailableBytes) && result.snapshot.memAvailableBytes > 0);
      if (/^ubulex\b/i.test(hostname())) {
        assert.equal(result.snapshot.requireSlice, true);
        assert.ok(Number.isFinite(result.snapshot.pressureSomeAvg60));
        assert.ok(Number.isFinite(result.snapshot.pressureFullAvg60));
        assert.ok(Number.isFinite(result.snapshot.sliceAnonBytes));
        assert.ok(result.snapshot.sliceHigh && (result.snapshot.sliceHigh.kind === "bytes" || result.snapshot.sliceHigh.kind === "unlimited"));
        assert.ok(result.snapshot.sliceMax && (result.snapshot.sliceMax.kind === "bytes" || result.snapshot.sliceMax.kind === "unlimited"));
      }
    }
  }
});

test("ordinary production kit review and kit pr ignore inherited KIT_REVIEW_RESOURCES", t => {
  const { dir, repo, bin, state, codexHome } = makeTempRepo(t, "kit-res-prod-");
  const fakeBusy = join(dir, "fake-busy.json");
  const broken = join(dir, "nonexistent-fixture.json");
  writeFileSync(fakeBusy, JSON.stringify(healthySnapshot({ load1: 999, memAvailableBytes: 0 })));

  // Deterministic check with synthetic Linux readers: inherited KIT_REVIEW_RESOURCES is completely ignored
  // by both checkReviewResources (kit review) and checkMainReviewResources (kit pr preflight).
  const readers = linuxReaders(defaultLinuxFiles());
  const baseEnv = {
    ...kitEnv(),
    PATH: `${bin}:${kitEnv().PATH}`,
    KIT_ROOT: repo,
    KIT_MAIN_ROOT: repo,
    CODEX_HOME: codexHome,
    XDG_STATE_HOME: state,
    ASE_OWNER: "gm-resource",
    ASE_KEY_GUARD: "off",
  };
  for (const stray of [fakeBusy, broken]) {
    const strayEnv = { ...baseEnv, KIT_REVIEW_RESOURCES: stray };
    const checked = checkReviewResources({
      root: repo,
      reviewsDir: join(repo, ".scratch/reviews"),
      env: strayEnv,
      readers,
    });
    assert.equal(checked.ok, true, `expected stray KIT_REVIEW_RESOURCES=${stray} to be ignored: ${checked.summary}`);
    assert.doesNotThrow(() => checkMainReviewResources(repo, strayEnv, { readers }));
  }

  // Production kit.d/review with stray fake-busy and broken KIT_REVIEW_RESOURCES:
  // never reads either fixture, and ends either ok or with a real live-host deferral (no TOCTOU host pre-check).
  for (const stray of [fakeBusy, broken]) {
    const res = spawnSync(reviewBin, ["--base", "HEAD~1"], {
      cwd: repo,
      env: { ...baseEnv, KIT_REVIEW_RESOURCES: stray },
      encoding: "utf8",
    });
    assert.doesNotMatch(res.stdout + res.stderr, /nonexistent-fixture|999\.00|could not read resource snapshot/);
    if (res.status === 0) {
      assert.match(res.stdout, /^RESULT: ok review /m, res.stdout + res.stderr);
    } else {
      assert.equal(res.status, 1, res.stdout + res.stderr);
      assert.match(res.stdout, /review deferred for GM:/, res.stdout + res.stderr);
      assert.match(res.stdout, /^RESULT: fail review deferred for GM:/m, res.stdout + res.stderr);
    }
  }

  // A dry run of production kit.d/pr skips the resource check; it must not read the fixture either. The real preflight
  // has its own case in tests/kit-pr-cases.ts.
  const prRes = spawnSync(prBin, ["--dry-run"], {
    cwd: repo,
    env: { ...baseEnv, KIT_REVIEW_RESOURCES: fakeBusy },
    encoding: "utf8",
  });
  assert.doesNotMatch(prRes.stdout + prRes.stderr, /999\.00|could not read resource snapshot/);
});

test("in-process review and second look defer visibly to GM when busy/unknown, consume nothing, never fall back, and recover when room returns", async t => {
  const { repo, bin, state, callsLog, codexHome } = makeTempRepo(t, "kit-res-workflow-");
  const prevEnv = { ...process.env };
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!Object.hasOwn(prevEnv, key)) delete process.env[key];
    Object.assign(process.env, prevEnv);
  });
  Object.assign(process.env, {
    ...kitEnv(),
    PATH: `${bin}:${kitEnv().PATH}`,
    KIT_ROOT: repo,
    KIT_MAIN_ROOT: repo,
    CODEX_HOME: codexHome,
    XDG_STATE_HOME: state,
    ASE_OWNER: "gm-resource",
    ASE_KEY_GUARD: "off",
    ASE_REVIEW_MODEL: "gpt-6.1-sol",
    ASE_REVIEW_BUDGET_GPT: "0",
  });

  const capture = () => {
    let stdout = "", stderr = "";
    return {
      io: { out: (s: string) => { stdout += s; }, err: (s: string) => { stderr += s; } },
      get stdout() { return stdout; },
      get stderr() { return stderr; },
    };
  };

  // 1. Busy machine defers main review: exit 1, visible GM deferral, no CLI call, no ledger/evidence written.
  const busy = healthySnapshot({ load1: 15.0 });
  const c1 = capture();
  const mainBusy = await reviewRun({ base: "HEAD~1" }, c1.io, { snapshot: busy });
  assert.equal(mainBusy.exit, 1, c1.stdout + c1.stderr);
  assert.match(c1.stdout, /deferred for GM/i);
  assert.match(c1.stdout, /CPU load/i);
  assert.equal(existsSync(callsLog), false, "busy deferral must never invoke a reviewer CLI");
  assert.equal(existsSync(join(state, "agent-kit/review-budget.json")), false, "busy deferral must never reserve a count");
  assert.equal(existsSync(join(repo, ".scratch/reviews")), false, "busy deferral must create no evidence folder");

  // checkMainReviewResources also throws deferral and creates no ledger entry when busy.
  assert.throws(() => checkMainReviewResources(repo, process.env, { snapshot: busy }), /deferred for GM/i);
  assert.equal(existsSync(join(state, "agent-kit/review-budget.json")), false);

  // 2. Busy machine defers second look: exit 1 (NOT exit 3 skip!), no fallback, no CLI call, no ledger reservation.
  const c2 = capture();
  const secondBusy = await secondLookRun({ base: "HEAD~1", pr: "12" }, c2.io, { snapshot: busy });
  assert.equal(secondBusy.exit, 1, c2.stdout + c2.stderr);
  assert.match(c2.stdout, /second look.*deferred for GM/i);
  assert.doesNotMatch(c2.stdout, /second look: skipped/);
  assert.equal(existsSync(callsLog), false, "busy second look must never invoke any fallback model");
  assert.equal(existsSync(join(state, "agent-kit/review-budget.json")), false, "busy second look must never reserve a count");

  // After kit pr's own checks, load and pressure averages get one short wait and one new reading, never more.
  const settling = healthySnapshot({ load1: 15.0, pressureSomeAvg60: 2 });
  let waits = 0;
  const c2b = capture();
  const settled = await reviewRun({ base: "HEAD~1", afterChecks: true }, c2b.io, { snapshot: settling,
    settle: async () => { waits++; Object.assign(settling, { load1: 2, pressureSomeAvg60: 0 }); } });
  assert.equal(settled.exit, 0, c2b.stdout + c2b.stderr);
  assert.equal(waits, 1);
  assert.match(c2b.stdout, /own checks may have caused/);
  rmSync(callsLog);
  for (const [snapshot, expected] of [
    [healthySnapshot({ load1: 15.0 }), 1],
    [healthySnapshot({ load1: 15.0, memAvailableBytes: 2 * GIB }), 0],
    [healthySnapshot({ load1: null }), 0],
  ] as const) {
    waits = 0;
    const c = capture();
    const still = await reviewRun({ base: "HEAD~1", afterChecks: true }, c.io, { snapshot, settle: async () => { waits++; } });
    assert.equal(still.exit, 1, c.stdout + c.stderr);
    assert.equal(still.deferred, true);
    assert.equal(waits, expected, "waits once, and only for averages");
  }
  assert.equal(existsSync(callsLog), false);

  // 3. Recovery: resources free up -> reviews succeed, even with ASE_REVIEW_BUDGET_GPT=0 and repeated GPT looks on same PR.
  const ok = healthySnapshot();
  const c3 = capture();
  const recovered = await reviewRun({ base: "HEAD~1" }, c3.io, { snapshot: ok });
  assert.equal(recovered.exit, 0, c3.stdout + c3.stderr);

  delete process.env.ASE_REVIEW_MODEL;
  const c4 = capture();
  const firstLook = await secondLookRun({ base: "HEAD~1", pr: "12" }, c4.io, { snapshot: ok });
  assert.equal(firstLook.exit, 0, c4.stdout + c4.stderr);
  assert.match(c4.stdout, /second look: .*gpt-6\.1-sol/);

  const c5 = capture();
  const secondLookSamePr = await secondLookRun({ base: "HEAD~1", pr: "12" }, c5.io, { snapshot: ok });
  assert.equal(secondLookSamePr.exit, 0, c5.stdout + c5.stderr);
  assert.match(c5.stdout, /second look: .*gpt-6\.1-sol/);
  assert.doesNotMatch(c5.stdout, /one GPT second look per PR/);

  const invoked = readFileSync(callsLog, "utf8").trim().split("\n");
  assert.equal(invoked.length, 3);
  assert.ok(readdirSync(join(repo, ".scratch/reviews/gm-resource")).length >= 3);
});

test("review CLI entry points use process.exitCode to flush piped stdout and exit cleanly without hanging", t => {
  for (const file of [reviewBin, reviewTestBin]) {
    const source = readFileSync(file, "utf8");
    assert.doesNotMatch(source, /\bprocess\.exit\s*\(/, `${file} must not call process.exit()`);
    assert.match(source, /\bprocess\.exitCode\s*=/, `${file} must set process.exitCode`);
  }

  const { repo, bin, state, codexHome } = makeTempRepo(t, "kit-res-flush-");
  const baseEnv = {
    ...kitEnv(),
    PATH: `${bin}:${kitEnv().PATH}`,
    KIT_ROOT: repo,
    KIT_MAIN_ROOT: repo,
    CODEX_HOME: codexHome,
    XDG_STATE_HOME: state,
    ASE_OWNER: "gm-resource",
    ASE_KEY_GUARD: "off",
  };

  for (const entry of [reviewBin, reviewTestBin]) {
    const help = spawnSync(entry, ["--help"], { cwd: repo, env: baseEnv, encoding: "utf8", timeout: 10_000 });
    assert.equal(help.signal, null, `${entry} --help hung`);
    assert.equal(help.status, 0, help.stdout + help.stderr);
    assert.match(help.stdout, /^Usage: kit review /);
    assert.match(help.stdout, /any other paid OpenCode model is refused\.\n$/);

    const invalid = spawnSync(entry, ["--bogus-flag"], { cwd: repo, env: baseEnv, encoding: "utf8", timeout: 10_000 });
    assert.equal(invalid.signal, null, `${entry} invalid option hung`);
    assert.equal(invalid.status, 2, invalid.stdout + invalid.stderr);
    assert.match(invalid.stdout, /^RESULT: fail Invalid option: --bogus-flag evidence none\n$/m);
  }

  // Full review + second-look runs through the test CLI over piped stdout: final RESULT line flushes and process exits cleanly.
  const mainRun = spawnSync(reviewTestBin, ["--base", "HEAD~1"], { cwd: repo, env: baseEnv, encoding: "utf8", timeout: 10_000 });
  assert.equal(mainRun.signal, null, "main review CLI hung");
  assert.equal(mainRun.status, 0, mainRun.stdout + mainRun.stderr);
  assert.match(mainRun.stdout, /^RESULT: ok review .* evidence .*\n$/m);

  const secondRun = spawnSync(reviewTestBin, ["--base", "HEAD~1", "--second-look"], { cwd: repo, env: baseEnv, encoding: "utf8", timeout: 10_000 });
  assert.equal(secondRun.signal, null, "second-look review CLI hung");
  assert.equal(secondRun.status, 0, secondRun.stdout + secondRun.stderr);
  assert.match(secondRun.stdout, /^RESULT: ok review .* evidence .*\n$/m);
});
