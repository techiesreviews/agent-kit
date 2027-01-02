// Machine resource check before starting a new review (TOOLS-682).
// Thresholds follow docs/agents/kitchen-extras.md#machine-load-on-ubulex and app-kitjobs.slice:
// - CPU load: 1-minute load below 12 of 16 cores (scales with core count).
// - Available memory: at least 8 GiB remains after a 3 GiB review need (plus memory-backed temp headroom when tmpfs/ramfs is used).
// - Memory pressure (/proc/pressure/memory): some avg60 below 1 and full avg60 at most 5.
// - Shared Kit memory (app-kitjobs.slice): anon memory plus 3 GiB stays within the actual lower bound of
//   the 10 GiB shared budget, cgroup memory.high and cgroup memory.max. Valid "max" (unlimited) is distinct
//   from failed/unreadable cgroup files, which defer fail-closed.
// - Storage and inodes: project, review output folder, /tmp and /dev/shm (Linux) have free space and free inodes
//   for review temp files and logs.
// Busy or unknown resources defer visibly to GM without starting a review, consuming a count, spinning, skipping a
// check, or granting a waiver. Other platforms (macOS, Windows) skip Linux-only /proc and cgroup checks and still
// verify storage. Production command paths always read current host metrics (never an environment fixture variable).
import { existsSync, readFileSync, statfsSync } from "node:fs";
import { cpus, homedir, hostname, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

export const GIB = 1024 ** 3;
export const MIB = 1024 ** 2;
export const REVIEW_MEMORY_NEED_BYTES = 3 * GIB;
export const MIN_AVAILABLE_MEMORY_BYTES = 8 * GIB;
export const DEFAULT_SHARED_KIT_MEMORY_LIMIT_BYTES = 10 * GIB;
export const MAX_PRESSURE_SOME_AVG60 = 1;
export const MAX_PRESSURE_FULL_AVG60 = 5;
export const MAX_LOAD_PER_16_CPUS = 12;
// Engineering headroom assumptions grounded in ubulex measurements:
// - Measured saved review folders in .scratch/reviews take 24-616 KiB and 5-7 inodes each; temporary review work
//   dirs, isolated CODEX_HOME and locks add ~10-18 inodes (~15-25 inodes per review).
// - git diff and agent-run cap command output buffers at 64 MiB (agent-run.mjs, review-run.mjs).
// - 256 MiB gives 4x headroom over the 64 MiB buffer cap for worst-case diff + logs + CLI temp spikes alongside
//   concurrent jobs without starving memory-backed /tmp or /dev/shm.
// - 1000 free inodes gives ~40x headroom over one review's ~15-25 inodes to avoid ENOSPC on tmpfs (/tmp 1M total
//   inodes, /dev/shm 3.6M total inodes) when multiple jobs run concurrently.
export const REVIEW_TEMP_SPACE_BYTES = 256 * MIB;
export const MIN_FREE_INODES = 1000;

const TMPFS_MAGIC = 0x01021994;
const RAMFS_MAGIC = 0x858458f6;

export class ReviewResourceDeferralError extends Error {
  constructor(message, { reasons = [], snapshot = null } = {}) {
    super(message);
    this.name = "ReviewResourceDeferralError";
    this.code = "KIT_REVIEW_DEFERRED";
    this.reasons = reasons;
    this.snapshot = snapshot;
  }
}

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return "unknown";
  if (bytes >= GIB) return `${(bytes / GIB).toFixed(bytes % GIB === 0 ? 0 : 1)} GiB`;
  if (bytes >= MIB) return `${Math.round(bytes / MIB)} MiB`;
  return `${Math.max(0, Math.round(bytes))} B`;
}

function formatNumber(value) {
  return Number.isInteger(value) ? String(value) : value.toFixed(2);
}

export function parseLoadAvg(text) {
  const first = String(text ?? "").trim().split(/\s+/)[0];
  if (!first || !/^\d+(?:\.\d+)?$/.test(first)) return null;
  const value = Number(first);
  return Number.isFinite(value) ? value : null;
}

export function parseMemAvailableBytes(text) {
  const match = /^MemAvailable:\s+(\d+)\s+kB$/m.exec(String(text ?? ""));
  if (!match) return null;
  const bytes = Number(match[1]) * 1024;
  return Number.isFinite(bytes) ? bytes : null;
}

export function parseMemoryPressure(text) {
  const raw = String(text ?? "");
  const some = /^some\b[^\n]*\bavg60=(\d+(?:\.\d+)?)/m.exec(raw);
  const full = /^full\b[^\n]*\bavg60=(\d+(?:\.\d+)?)/m.exec(raw);
  if (!some || !full) return null;
  const someAvg60 = Number(some[1]), fullAvg60 = Number(full[1]);
  return Number.isFinite(someAvg60) && Number.isFinite(fullAvg60) ? { someAvg60, fullAvg60 } : null;
}

export function parseCgroupAnonBytes(text) {
  const match = /^anon\s+(\d+)$/m.exec(String(text ?? ""));
  if (!match) return null;
  const bytes = Number(match[1]);
  return Number.isFinite(bytes) ? bytes : null;
}

// Distinguish valid cgroup v2 "max" (unlimited) and numeric byte limits (including 0) from failed/corrupt reads (null).
export function parseCgroupLimit(text) {
  const raw = String(text ?? "").trim();
  if (raw === "max") return { kind: "unlimited" };
  if (!/^\d+$/.test(raw)) return null;
  const bytes = Number(raw);
  return Number.isFinite(bytes) && bytes >= 0 ? { kind: "bytes", bytes } : null;
}

function validCgroupLimit(value) {
  if (!value || typeof value !== "object") return false;
  if (value.kind === "unlimited") return true;
  return value.kind === "bytes" && Number.isFinite(value.bytes) && value.bytes >= 0;
}

function existingAncestor(target, fsExists) {
  let current = resolve(target);
  while (!fsExists(current)) {
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return current;
}

function readMount(label, target, platform, io) {
  try {
    const checked = existingAncestor(target, io.existsSync);
    const stat = io.statfsSync(checked);
    const availBytes = Number(stat.bavail) * Number(stat.bsize);
    const totalInodes = Number(stat.files);
    const freeInodes = Number(stat.ffree);
    const memoryBacked = platform === "linux" && (stat.type === TMPFS_MAGIC || stat.type === RAMFS_MAGIC);
    return { label, path: target, availBytes, totalInodes, freeInodes, memoryBacked };
  } catch (error) {
    return { label, path: target, error: error.code || error.message };
  }
}

function findKitJobsSlice(io) {
  try {
    const cgroup = io.readFileSync("/proc/self/cgroup", "utf8");
    const match = /^0::(.*app-kitjobs\.slice)(?:\/|$)/m.exec(cgroup);
    if (match) return `/sys/fs/cgroup${match[1]}`;
  } catch { /* Fall back to the standard user slice path below. */ }
  const uid = typeof io.getuid === "function" ? io.getuid() : null;
  return uid === null ? null : `/sys/fs/cgroup/user.slice/user-${uid}.slice/user@${uid}.service/app.slice/app-kitjobs.slice`;
}

function defaultReaders() {
  return {
    platform: process.platform,
    hostname,
    cpus,
    getuid: typeof process.getuid === "function" ? () => process.getuid() : null,
    existsSync,
    readFileSync,
    statfsSync,
  };
}

export function readHostSnapshot({ root, reviewsDir, env = process.env, readers } = {}) {
  const io = { ...defaultReaders(), ...(readers || {}) };
  const platform = io.platform;
  const host = io.hostname();
  const tempPath = env.TMPDIR || tmpdir();
  const mountTargets = [
    { label: "project", path: root },
    ...(reviewsDir ? [{ label: "review output", path: reviewsDir }] : []),
    ...(platform === "linux"
      ? [
          { label: "/tmp", path: "/tmp" },
          ...(resolve(tempPath) !== "/tmp" ? [{ label: "temp", path: tempPath }] : []),
          { label: "/dev/shm", path: "/dev/shm" },
        ]
      : [{ label: "temp", path: tempPath }]),
  ];
  const mounts = mountTargets.map(({ label, path }) => readMount(label, path, platform, io));
  if (platform !== "linux") return { platform, hostname: host, mounts };

  let load1 = null;
  try { load1 = parseLoadAvg(io.readFileSync("/proc/loadavg", "utf8")); } catch { load1 = null; }
  let memAvailableBytes = null;
  try { memAvailableBytes = parseMemAvailableBytes(io.readFileSync("/proc/meminfo", "utf8")); } catch { memAvailableBytes = null; }
  let pressure = null;
  try { pressure = parseMemoryPressure(io.readFileSync("/proc/pressure/memory", "utf8")); } catch { pressure = null; }

  const sliceDir = findKitJobsSlice(io);
  const unitFile = join(env.HOME || homedir(), ".config/systemd/user/app-kitjobs.slice");
  const requireSlice = /^ubulex\b/i.test(host) || io.existsSync(unitFile) || Boolean(sliceDir && io.existsSync(sliceDir));
  let sliceAnonBytes;
  let sliceHigh;
  let sliceMax;
  if (requireSlice) {
    sliceAnonBytes = null;
    sliceHigh = null;
    sliceMax = null;
    if (sliceDir) {
      try { sliceAnonBytes = parseCgroupAnonBytes(io.readFileSync(join(sliceDir, "memory.stat"), "utf8")); } catch { sliceAnonBytes = null; }
      try { sliceHigh = parseCgroupLimit(io.readFileSync(join(sliceDir, "memory.high"), "utf8")); } catch { sliceHigh = null; }
      try { sliceMax = parseCgroupLimit(io.readFileSync(join(sliceDir, "memory.max"), "utf8")); } catch { sliceMax = null; }
    }
  }

  return {
    platform,
    hostname: host,
    cpus: io.cpus().length,
    load1,
    memAvailableBytes,
    pressureSomeAvg60: pressure?.someAvg60 ?? null,
    pressureFullAvg60: pressure?.fullAvg60 ?? null,
    requireSlice,
    ...(requireSlice ? { sliceAnonBytes, sliceHigh, sliceMax } : {}),
    mounts,
  };
}

// Production command paths never trust environment variables for resource snapshots.
// Synthetic tests pass an explicit in-process `snapshot` or `readers` object directly in JS.
function readSnapshot({ root, reviewsDir, env = process.env, snapshot, readers }) {
  if (snapshot) return snapshot;
  return readHostSnapshot({ root, reviewsDir, env, readers });
}

export function checkReviewResources({
  root = process.cwd(),
  reviewsDir,
  env = process.env,
  snapshot,
  readers,
  memoryNeedBytes = REVIEW_MEMORY_NEED_BYTES,
  minAvailableMemoryBytes = MIN_AVAILABLE_MEMORY_BYTES,
  tempSpaceBytes = REVIEW_TEMP_SPACE_BYTES,
  minFreeInodes = MIN_FREE_INODES,
} = {}) {
  const data = readSnapshot({ root, reviewsDir, env, snapshot, readers });
  if (!data || typeof data !== "object" || Array.isArray(data) || data.error) {
    const error = data?.error || "resource snapshot could not be read";
    return { ok: false, deferred: true, platform: "unknown", reasons: [error], summary: error, snapshot: data };
  }
  const platform = typeof data.platform === "string" && data.platform ? data.platform : "unknown";
  const reasons = [];
  const mounts = Array.isArray(data.mounts) ? data.mounts : null;
  if (!mounts || !mounts.length) {
    reasons.push("storage metrics could not be read");
  } else {
    for (const mount of mounts) {
      const label = mount?.label || mount?.path || "storage";
      if (!mount || typeof mount !== "object" || mount.error) {
        reasons.push(`storage check failed for ${label}${mount?.error ? ` (${mount.error})` : ""}`);
        continue;
      }
      if (!Number.isFinite(mount.availBytes) || mount.availBytes < 0) {
        reasons.push(`free space on ${label} could not be read`);
      } else if (mount.availBytes < tempSpaceBytes) {
        reasons.push(`low free space on ${label} (${formatBytes(mount.availBytes)} free, need at least ${formatBytes(tempSpaceBytes)})`);
      }
      // A file system without an inode limit (btrfs, vfat, some tmpfs) reports 0 in total and 0 free on Linux: it cannot
      // run out. Any other count that is no real reading defers there. Windows reports no inodes at all.
      const countsInodes = Number.isFinite(mount.totalInodes) && mount.totalInodes > 0;
      const noInodeLimit = mount.totalInodes === 0 && mount.freeInodes === 0;
      if (countsInodes || (platform === "linux" && !noInodeLimit)) {
        if (!countsInodes || !Number.isFinite(mount.freeInodes) || mount.freeInodes < 0) {
          reasons.push(`free inodes on ${label} could not be read`);
        } else if (mount.freeInodes < minFreeInodes) {
          reasons.push(`low free inodes on ${label} (${mount.freeInodes} free, need at least ${minFreeInodes})`);
        }
      }
    }
  }

  // CPU and memory limits fit the shared Kit machine (ubulex, or one with Kit's job slice). Other Linux machines
  // check storage only, as Windows and macOS do. A machine without a name gets every check.
  const sharedMachine = data.requireSlice || !data.hostname || /^ubulex\b/i.test(String(data.hostname))
    || data.sliceAnonBytes !== undefined || data.sliceHigh !== undefined || data.sliceMax !== undefined;
  // How many reasons are one-minute averages, which can still show work that has just ended.
  let averages = 0;
  if (platform === "linux" && sharedMachine) {
    if (!Number.isFinite(data.cpus) || data.cpus <= 0 || !Number.isFinite(data.load1) || data.load1 < 0) {
      reasons.push("CPU load could not be read");
    } else {
      const maxLoad = (data.cpus * MAX_LOAD_PER_16_CPUS) / 16;
      if (data.load1 >= maxLoad) {
        averages++;
        reasons.push(`high CPU load (${data.load1.toFixed(2)} on ${data.cpus} cores; must be below ${formatNumber(maxLoad)})`);
      }
    }

    const hasMemoryBacked = Boolean(mounts?.some(mount => mount && !mount.error && mount.memoryBacked));
    const effectiveMemoryNeed = memoryNeedBytes + (hasMemoryBacked ? tempSpaceBytes : 0);
    if (!Number.isFinite(data.memAvailableBytes) || data.memAvailableBytes < 0) {
      reasons.push("available memory could not be read");
    } else if (data.memAvailableBytes - effectiveMemoryNeed < minAvailableMemoryBytes) {
      reasons.push(
        `low available memory (${formatBytes(data.memAvailableBytes)} available; need ${formatBytes(minAvailableMemoryBytes)} left after ${formatBytes(memoryNeedBytes)} review need${hasMemoryBacked ? ` plus ${formatBytes(tempSpaceBytes)} memory-backed storage` : ""})`,
      );
    }

    if (!Number.isFinite(data.pressureSomeAvg60) || data.pressureSomeAvg60 < 0 || !Number.isFinite(data.pressureFullAvg60) || data.pressureFullAvg60 < 0) {
      reasons.push("memory pressure could not be read");
    } else {
      if (data.pressureSomeAvg60 >= MAX_PRESSURE_SOME_AVG60) {
        averages++;
        reasons.push(`high memory pressure (some avg60=${data.pressureSomeAvg60.toFixed(2)}, must be below ${MAX_PRESSURE_SOME_AVG60})`);
      }
      if (data.pressureFullAvg60 > MAX_PRESSURE_FULL_AVG60) {
        averages++;
        reasons.push(`high memory pressure (full avg60=${data.pressureFullAvg60.toFixed(2)}, must be at most ${MAX_PRESSURE_FULL_AVG60})`);
      }
    }

    const requireSlice = data.requireSlice ?? /^ubulex\b/i.test(String(data.hostname ?? ""));
    if (requireSlice || data.sliceAnonBytes !== undefined || data.sliceHigh !== undefined || data.sliceMax !== undefined) {
      let sliceReadable = true;
      if (!Number.isFinite(data.sliceAnonBytes) || data.sliceAnonBytes < 0) {
        reasons.push("shared Kit memory (app-kitjobs.slice memory.stat) could not be read");
        sliceReadable = false;
      }
      if (!validCgroupLimit(data.sliceHigh)) {
        reasons.push("shared Kit memory limit (app-kitjobs.slice memory.high) could not be read");
        sliceReadable = false;
      }
      if (!validCgroupLimit(data.sliceMax)) {
        reasons.push("shared Kit memory limit (app-kitjobs.slice memory.max) could not be read");
        sliceReadable = false;
      }
      if (sliceReadable) {
        const highBytes = data.sliceHigh.kind === "bytes" ? data.sliceHigh.bytes : Infinity;
        const maxBytes = data.sliceMax.kind === "bytes" ? data.sliceMax.bytes : Infinity;
        const limit = Math.min(DEFAULT_SHARED_KIT_MEMORY_LIMIT_BYTES, highBytes, maxBytes);
        if (data.sliceAnonBytes + memoryNeedBytes > limit) {
          reasons.push(`shared Kit memory full (app-kitjobs.slice anon ${formatBytes(data.sliceAnonBytes)} plus ${formatBytes(memoryNeedBytes)} exceeds ${formatBytes(limit)})`);
        }
      }
    }
  } else if (platform === "unknown") {
    reasons.push("host platform could not be determined");
  }

  return {
    ok: reasons.length === 0,
    deferred: reasons.length > 0,
    onlyAverages: reasons.length > 0 && averages === reasons.length,
    platform,
    reasons,
    summary: reasons.join("; "),
    snapshot: data,
  };
}

export function deferralMessage(kind, summary, retry = "when resources recover") {
  return `${kind} deferred for GM: ${summary}. Queue this review and retry ${retry}`;
}

export function assertReviewResources(options, kind = "review") {
  const result = checkReviewResources(options);
  if (!result.ok) {
    throw new ReviewResourceDeferralError(deferralMessage(kind, result.summary), result);
  }
  return result;
}
