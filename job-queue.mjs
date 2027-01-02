// One Linux queue per user. Only the admission decision holds the queue lock.
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:os";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  deferralMessage, GIB as GiB, MIN_AVAILABLE_MEMORY_BYTES, DEFAULT_SHARED_KIT_MEMORY_LIMIT_BYTES,
  MAX_PRESSURE_SOME_AVG60, MAX_PRESSURE_FULL_AVG60, MAX_LOAD_PER_16_CPUS,
} from "./review-resources.mjs";
import { writeAtomic } from "./atomic-write.mjs";
import { kitJobGroup, kitJobProcess, kitMachineLock, kitMainRoot, kitOwner, kitResult, kitRoot, kitSettings, kitStateDir } from "./kit-lib.mjs";

const minAvailable = MIN_AVAILABLE_MEMORY_BYTES / GiB;
// The queue uses a fixed load limit of 12. Only review checks scale it with CPU count.
const queueLoadLimit = MAX_LOAD_PER_16_CPUS;
const sharedLimit = DEFAULT_SHARED_KIT_MEMORY_LIMIT_BYTES / GiB;
const protectAfterMs = 2 * 60 * 1000;
const maxEstimates = 1024;
const text = path => readFileSync(path, "utf8");
const number = (path, pattern) => {
  const value = Number(pattern.exec(text(path))?.[1]);
  if (!Number.isFinite(value)) throw new Error(`cannot read the measurement in ${path}`);
  return value;
};
function kitSlice() {
  const uid = process.getuid();
  return `/sys/fs/cgroup/user.slice/user-${uid}.slice/user@${uid}.service/app.slice/app-kitjobs.slice`;
}
function currentScope() {
  const scope = join("/sys/fs/cgroup", text("/proc/self/cgroup").trim().split("::").at(-1));
  return scope.startsWith(kitSlice() + "/run-") ? scope : undefined;
}

export function machineRoom(proc = "/proc", slice = kitSlice()) {
  const pressure = join(proc, "pressure/memory");
  return {
    available: number(join(proc, "meminfo"), /^MemAvailable:\s+(\d+)/m) / 2 ** 20,
    some: number(pressure, /^some .*?avg60=([\d.]+)/m),
    full: number(pressure, /^full .*?avg60=([\d.]+)/m),
    load: number(join(proc, "loadavg"), /^([\d.]+)/),
    // systemd removes an idle slice. A missing counter inside a live slice is still an error.
    anon: !existsSync(slice) && existsSync(dirname(slice)) ? 0
      : number(join(slice, "memory.stat"), /^anon (\d+)/m) / GiB,
  };
}

// A background job can wrap kit in nice, taskset or a script. Keep the arguments out of the state file.
export function describeJob(name, command, env = process.env, direct = "") {
  const index = command.findIndex(arg => basename(arg) === "kit");
  const kind = direct || (index >= 0 ? command[index + 1] : "");
  // The front door runs a browser command through node, browser-command.mjs and the command file.
  const wrapped = direct && command[1] === join(import.meta.dirname, "browser-command.mjs");
  const args = direct ? command.slice(wrapped ? 3 : 1) : index >= 0 ? command.slice(index + 2) : command;
  if (env.KIT_GO_QUIET !== "1" && env.KIT_GO_BROWSER !== "1" &&
      (["wait", "score", "doctor", "version", "rulebook"].includes(kind) || ["specs", "unit"].includes(kind) && args.includes("--list"))) return null;
  const folder = realpathSync(env.KIT_ROOT || kitRoot());
  let settings;
  try { settings = kitSettings(folder); } catch { /* A standalone command needs no kit settings. */ }
  const project = settings?.project || env.KIT_MAIN_ROOT || kitMainRoot();
  const base = args.indexOf("--base");
  const dryRun = kind === "pr" && args.includes("--dry-run");
  const land = kind === "pr" && !dryRun ? (base >= 0 ? args[base + 1] : settings?.branches?.land || "dev") : null;
  const browser = env.KIT_GO_BROWSER === "1" || kind === "specs" && settings?.specs?.browser !== false || kind === "shots";
  const full = kind === "pr" || browser || kind === "specs" || (kind === "unit" && !args.length) || kind === "test" || kind === "e2e" || command.includes("test");
  const identity = kind === "pr" ? [land, args.includes("--full"), args.includes("--release"), args.includes("--sync-main")] : args;
  const key = createHash("sha256").update(JSON.stringify([project, kind, identity])).digest("hex");
  return { name, project, folder, key, land, dryRun, review: kind === "review", release: !!land && args.includes("--release"),
    browser, quiet: env.KIT_GO_QUIET === "1", need: full ? 6 : 3 };
}

const usesBrowser = job => job.browser || !!job.claims?.length;
const emergency = (jobs, room) => {
  const readings = { available: "available memory", full: "full memory pressure", some: "memory pressure",
    load: "processor load", anon: "Kit memory use" };
  for (const [field, label] of Object.entries(readings)) {
    if (!Number.isFinite(room?.[field]) || room[field] < 0) return `cannot measure room: ${label} could not be read`;
  }
  if (room.available >= 5 && room.full <= MAX_PRESSURE_FULL_AVG60) return null;
  const last = jobs.filter(j => j.running).sort((a, b) => b.since - a.since)[0];
  const cause = room.available < 5 ? "available memory is low" : "full memory pressure is high";
  return `${cause}. Starts paused${last ? ". The newest job is " + last.name + " (" + last.owner + ")" : ""}`;
};

// The slice counter omits foreground work outside systemd, even while a job is paused.
// Count what is already in use once, separately from any future growth.
function currentUse(room, jobs) {
  return { ...room, anon: room.anon + jobs.reduce((sum, j) => sum + (j.outside || 0), 0) };
}

function holdsFolder(job, folder) {
  return job.folder === folder || job.children?.some(c => c.active && c.folder === folder);
}

// Paused jobs have put down the browser, so two requests for quiet can drain together.
export function admission(job, jobs, room, skipBrowser = false) {
  const stop = emergency(jobs, room);
  if (stop) return stop;
  room = currentUse(room, jobs);
  const active = jobs.filter(j => j !== job && j.running);
  const ahead = jobs.filter(j => !j.running);
  const quiet = active.find(j => j.quiet) || ahead.find(j => j.paused && j.quiet && j.release) || ahead.find(j => j.paused && j.quiet);
  if (quiet && quiet !== job) return `a quiet measurement by ${quiet.name} goes first`;
  const paused = ahead.find(j => j !== job && j.paused && holdsFolder(j, job.folder));
  if (paused) return `${paused.name} is using this folder`;
  const release = ahead.find(j => j.release);
  // A new landing inside a script waits too, unless the release needs the script
  // to finish first. A paused measurement must still be able to drain the queue.
  if (job.paused && !job.quiet && job.land && release && release !== job && !holdsFolder(job, release.folder)
    && (job.release || job.project === release.project)) return `release ${release.name} goes first`;
  if (!job.paused) {
    if (release && release !== job) {
      const folderBusy = ahead.some(j => j !== release && j.paused && holdsFolder(j, release.folder));
      if (job.browser || job.release || job.quiet || job.land && job.project === release.project
        || (!folderBusy && !blocked(release, active, room)) || !leavesRoom(release, job, active, room))
        return `release ${release.name} goes first`;
    }
    // Each paused suite must fit on its turn. They need not all fit at once.
    if (!job.release) for (const waiting of ahead) {
      if (!waiting.paused || waiting.release) continue;
      if (sameBranch(waiting, job)) return `${waiting.name} is waiting to land on ${waiting.land} first`;
      if (!leavesRoom(waiting, job, active, room)) return `${waiting.name} is waiting for room to continue`;
    }
    const next = !release && ahead.find(j => j.quiet);
    if (next && next !== job) return `a quiet measurement by ${next.name} goes first`;
    // A stream of small jobs must eventually leave space for a full suite.
    // Use queue order to break ties, so two old jobs never wait for each other.
    if (!job.release && !job.quiet) {
      // Do not idle the queue for a suite that cannot fit even after all
      // running jobs give their memory back.
      const freed = active.reduce((sum, j) => sum + (j.used || 0), 0);
      const idle = { ...room, available: room.available + freed, anon: Math.max(0, room.anon - freed) };
      const oldest = ahead.find(j => !j.paused && !j.release && !j.quiet && !roomProblem([j], idle));
      if (oldest && oldest !== job && Date.now() - oldest.since >= protectAfterMs
        && (holdsFolder(oldest, job.folder) || sameBranch(oldest, job) || oldest.browser && job.browser
          || !leavesRoom(oldest, job, active, room))) return `${oldest.name} has waited at least two minutes and goes first`;
    }
  }
  return blocked(job, active, room, skipBrowser);
}

function sameBranch(a, b) {
  return a.land && b.land && a.project === b.project && (a.release || b.release || a.land === b.land);
}

// A job blocking the folder, branch or browser must finish before the waiting job
// can start. Count the memory it will return. A temporary browser claim can end
// while its job is still running, so that job stays in the forecast.
function leavesRoom(waiting, newcomer, active, room) {
  const after = { ...room };
  const remaining = active.filter(j => {
    const browser = j.browser && (waiting.browser || waiting.release);
    if (!browser && j.folder !== waiting.folder && !sameBranch(waiting, j)) return true;
    after.available += j.used || 0;
    after.anon = Math.max(0, after.anon - (j.used || 0));
    return false;
  });
  return !roomProblem([...remaining, newcomer, waiting], after);
}

function blocked(job, active, room, skipBrowser = false) {
  // A browser step waiting for this release cannot run until the release finishes its checks.
  const busy = active.find(j => !(job.release && j.browserWait?.target === job.id));
  if (job.quiet && busy) return `a quiet measurement is waiting for ${busy.name} to finish`;
  for (const other of active) {
    if (holdsFolder(other, job.folder)) return `${other.name} is using this folder`;
    if (sameBranch(job, other)) {
      if (other.release) return `release ${other.name} has frozen the landing branch`;
      return `${other.name} is landing on ${other.land}`;
    }
    if (!skipBrowser && (job.browser || job.release) && (usesBrowser(other) || other.release && !other.checked))
      return `${other.name} has reserved the browser`;
  }
  return roomProblem([...active, job], room);
}

function roomProblem(jobs, room) {
  if (room.some >= MAX_PRESSURE_SOME_AVG60) return `memory pressure is at least ${MAX_PRESSURE_SOME_AVG60}`;
  if (room.load >= queueLoadLimit) return `one-minute load is at least ${queueLoadLimit}`;
  let growth = 0;
  for (const j of jobs) growth += Math.max(0, j.need - (j.used || 0));
  if (room.available - growth < minAvailable) return `less than ${minAvailable} GiB would be left`;
  if (room.anon + growth >= sharedLimit) return `Kit jobs would use at least ${sharedLimit} GiB of memory`;
  return null;
}

function validProcess(job) {
  return Number.isSafeInteger(job?.pid) && job.pid > 0 && typeof job.started === "string" && /^\d+$/.test(job.started);
}

function validJob(job) {
  return validProcess(job) && Number.isFinite(job.need) && job.need > 0
    && [job.children, job.claims].every(list => list === undefined || Array.isArray(list) && list.every(validProcess))
    && (!job.worker || validProcess(job.worker)) && (!job.browserWait || validProcess(job.browserWait));
}

function live(job) {
  if (kitJobProcess(job.pid)?.started === job.started) return true;
  if (job.worker && live(job.worker)) return true;
  if (!job.group) return false;
  const leader = kitJobProcess(job.group);
  return leader ? leader.started === job.leader : kitJobGroup(job.group).length > 0;
}

function clearBrowserWait(job) {
  Object.assign(job, { browserWait: null, waitSince: null, reason: null });
}

function restore(job) {
  Object.assign(job, job.request.before, { paused: false, running: true, waitSince: null, reason: null });
  job.request = job.request.previous;
}

function scopeUsage(scope) {
  try { return number(join(scope, "memory.stat"), /^anon (\d+)/m) / GiB; }
  catch { return 0; } // A scope can disappear while it is being read.
}

function familyScopes(job) {
  return new Set([job, ...job.children ?? []].map(j => j.scope).filter(Boolean));
}

function memoryUse(job) {
  let used = 0, outside = 0;
  // A nested background job has its own scope. Foreground children share the caller's.
  for (const scope of familyScopes(job)) used += scopeUsage(scope);
  const groups = new Set([job, ...job.children ?? []].filter(j => !j.scope).map(j => j.worker?.group || j.group).filter(Boolean));
  for (const group of groups) for (const { pid } of kitJobGroup(group)) {
    try {
      const inSlice = text(`/proc/${pid}/cgroup`).includes("/app-kitjobs.slice/");
      const anon = number(`/proc/${pid}/status`, /^RssAnon:\s+(\d+)/m) / 2 ** 20;
      used += anon;
      if (!inSlice) outside += anon;
    } catch { /* Missing readings leave the full estimate in place. */ }
  }
  return { used, outside };
}

// Older files saved the peak including the file cache. Use the default until the first
// anonymous reading. An estimate at or above the shared limit cannot ever fit.
function estimate(data, request, path) {
  const key = request.key || request.name;
  const peak = data.peaks[key];
  if (peak >= sharedLimit) throw new Error(`The last run of ${request.name} (${request.project}) reached the ${sharedLimit} GiB limit. After reducing memory use, stop Kit jobs and delete only the entry peaks.${key} in ${path} to measure again.`);
  return peak || request.need;
}

function savePeak(data, job) {
  if (job.failed || !job.peak) return;
  const key = job.key || job.name;
  // A documentation-only landing can use much less than a code change with the same flags.
  // Reinsert the command's hash so the most recent readings come last in the file.
  function remember(key, peak, keepHighest) {
    const previous = keepHighest ? data.peaks[key] || 0 : 0;
    delete data.peaks[key];
    data.peaks[key] = Math.max(previous, Math.ceil(peak * 10) / 10);
  }
  remember(key, job.peak, job.landingPeak);
  for (const [landing, peak] of Object.entries(job.landingPeaks || {})) remember(landing, peak, true);
  // Never drop a safety stop just because other commands ran in the meantime.
  const estimates = Object.keys(data.peaks).filter(id => data.peaks[id] < sharedLimit);
  for (const id of estimates.slice(0, -maxEstimates)) delete data.peaks[id];
}

export function queueFor(env = process.env, sample = machineRoom) {
  const dir = kitStateDir(env);
  if (process.platform !== "linux" || !existsSync(join(dir, "queue.enabled"))) return null;
  const path = join(dir, "queue.json");
  const read = () => {
    let data;
    const damaged = () => new SyntaxError(`The shared queue at ${path} is damaged. Stop Kit jobs and repair the file before retrying.`);
    try { data = existsSync(path) ? JSON.parse(text(path)) : { jobs: [], peaks: {}, anonymous: true }; }
    catch (error) {
      if (error instanceof SyntaxError) throw damaged();
      throw error;
    }
    if (!Array.isArray(data?.jobs) || !data.jobs.every(validJob)
      || !data.peaks || typeof data.peaks !== "object" || Array.isArray(data.peaks)
      || Object.values(data.peaks).some(peak => !Number.isFinite(peak) || peak <= 0))
      throw damaged();
    if (!data.anonymous) { data.peaks = {}; data.anonymous = true; }
    data.jobs = data.jobs.filter(job => {
      if (job.children) job.children = job.children.filter(child => {
        if (live(child)) return true;
        if (child.sampling) job.failed = true;
        return false;
      });
      if (job.children?.length) return true;
      if (job.finished) savePeak(data, job);
      return !job.finished && live(job);
    });
    for (const j of data.jobs) {
      while (j.request && !live(j.request)) restore(j);
      Object.assign(j, memoryUse(j));
      if (j.claims) j.claims = j.claims.filter(live);
      if (j.browserWait && !live(j.browserWait)) clearBrowserWait(j);
    }
    return data;
  };
  const update = async change => {
    const lock = await kitMachineLock("queue-admission", { env, owner: "queue" });
    if (lock.missing) throw new Error("the job queue needs flock. Install util-linux and try again");
    try {
      const data = read();
      const result = change(data);
      writeAtomic(path, JSON.stringify(data) + "\n");
      return result;
    } finally { await lock.release(); }
  };
  const mine = data => data.jobs.find(j => j.id === env.KIT_QUEUE_JOB);
  // A foreground worker waits on a pipe until both its place and any larger reservation
  // point at its process group. If this caller dies, the pipe closes without permission.
  const pin = (id, pid, nested = false) => update(data => {
    const job = data.jobs.find(j => j.id === id);
    const owner = nested ? job?.children?.find(c => c.pid === process.pid) : job;
    const started = pid && kitJobProcess(pid)?.started;
    if (!owner || !started) throw new Error("the foreground command lost its place before it could start");
    owner.worker = { pid, started, group: pid, leader: started };
    if (job.request?.pid === owner.pid) job.request.worker = owner.worker;
  });
  const wait = async (id, { signal, log = console.error } = {}) => {
    let said, unreadable = 0;
    for (;;) {
      signal?.throwIfAborted();
      const why = await update(data => {
        const job = data.jobs.find(j => j.id === id);
        if (!job) throw new Error("this job left the queue");
        let reason;
        try { reason = admission(job, data.jobs, sample()); }
        catch (error) { reason = `cannot measure room: ${error.message}`; }
        // A standalone review already has a retry protocol. Return it to GM without starting a provider.
        unreadable = reason?.startsWith("cannot measure room:") ? unreadable + 1 : 0;
        if (reason && job.review && (!unreadable || unreadable >= 3))
          throw new Error(`${deferralMessage("review", reason, "when the queue has room")} evidence none`);
        job.reason = reason;
        if (!reason) {
          if (!job.paused) job.since = Date.now();
          Object.assign(job, { running: true, paused: false, waitSince: null });
        }
        return reason;
      });
      if (!why) return;
      if (unreadable >= 3) throw new Error(why);
      if (why !== said) log(`kit: waiting because ${why}`);
      said = why;
      await delay(500, undefined, { signal });
    }
  };
  // Nested background jobs can outlive their caller. Let one branch of that family use the
  // shared place at a time. A job never waits on the parents that called it.
  const childTurn = async (id, signal) => {
    const ancestors = (env.KIT_QUEUE_CHILDREN || "").split(",").filter(Boolean);
    let said;
    for (;;) {
      signal?.throwIfAborted();
      const reason = await update(data => {
        const job = mine(data);
        const child = job?.children?.find(c => c.id === id);
        if (!child) throw new Error("the nested job left the queue");
        delete child.waitingFor;
        if (job.children.some(c => c.active && !ancestors.includes(c.id))) return "for another nested job to finish";
        const busy = data.jobs.find(j => j !== job && (j.running || j.paused) && holdsFolder(j, child.folder));
        if (busy) {
          if (busy.paused && busy.quiet)
            throw new Error("a quiet measurement needs this job to finish before it can free the folder");
          // A pair of scripts cannot trade folders while each holds its own.
          const pending = [busy.id], seen = new Set();
          while (pending.length) {
            const target = pending.pop();
            if (target === job.id) throw new Error("nested jobs would wait for each other's folders");
            if (seen.has(target)) continue;
            seen.add(target);
            const owner = data.jobs.find(j => j.id === target);
            for (const c of owner?.children ?? []) if (c.waitingFor) pending.push(c.waitingFor);
          }
          child.waitingFor = busy.id;
          child.waitSince ||= Date.now();
          return `because ${busy.name} is using this folder`;
        }
        child.active = true;
      });
      if (!reason) return [...ancestors, id].join(",");
      if (reason !== said) console.error(`kit: waiting ${reason}`);
      said = reason;
      await delay(500, undefined, { signal });
    }
  };
  // A timing step, a landing or a larger suite in a shell script can change its parent's needs.
  // Put the parent down first. Otherwise two jobs asking for quiet would each wait for the other.
  const upgrade = async (request, signal) => {
    const pid = process.pid, started = kitJobProcess(pid).started;
    const id = await update(data => {
      const job = mine(data);
      if (!job) throw new Error("this job left the queue");
      if (request.quiet && job.quiet && !request.need) return;
      if (request.quiet && data.jobs.some(j => j.running && j.children?.some(c => c.waitingFor === job.id)))
        throw new Error("cannot run a quiet measurement while another job is waiting for this folder");
      if (request.dryRun && (job.land || job.dryRun)) return;
      if (request.land && job.land === request.land && job.project === request.project && job.release === request.release) return;
      if (request.need) request.need = Math.max(request.need, job.need);
      if (job.claims?.length || env.KIT_BROWSER_HOLDER)
        throw new Error("This job already holds the browser. Start the landing first or request --quiet --browser together.");
      const before = Object.fromEntries(Object.keys(request).map(key => [key, job[key] ?? null]));
      // A nested background command can outlive its wrapper. Keep its extra room or
      // quiet time until the same process group that owns the child place has exited.
      const family = [job, ...job.children ?? []];
      const owner = family.flatMap(j => [j, j.worker]).find(member => member?.pid === pid && member.started === started);
      job.request = { pid, started, group: owner?.group, leader: owner?.leader, before, previous: job.request };
      if (request.landingKey) job.landingPeak = true;
      Object.assign(job, request, { running: false, paused: true, waitSince: Date.now() });
      return job.id;
    });
    if (!id) return async () => {};
    const resume = () => update(data => {
      const job = mine(data);
      if (job?.request?.pid === pid && job.request.started === started) restore(job);
    });
    try { await wait(id, { signal }); } catch (error) { await resume(); throw error; }
    return resume;
  };
  return {
    list: () => read().jobs,
    workersOf(pid, started) {
      return read().jobs.flatMap(j => j.children ?? [])
        .filter(c => c.origin?.pid === pid && c.origin.started === started && c.worker && live(c.worker))
        .map(c => c.worker);
    },
    pinChild: pid => pin(env.KIT_QUEUE_JOB, pid, true),
    status() {
      const jobs = read().jobs;
      const rows = jobs.map(job => {
        const child = job.children?.find(c => c.waitingFor);
        const busy = child && jobs.find(j => j.id === child.waitingFor);
        const since = new Date(job.waitSince || child?.waitSince || job.since).toLocaleString("en-GB");
        const detail = [job.quiet && "quiet", job.release && "release", usesBrowser(job) && "browser", job.reason,
          busy && `${busy.name} is using the nested job's folder`].filter(Boolean).join(", ");
        return `queue: ${job.running && !job.browserWait && !busy ? "running" : "waiting"} ${job.owner} / ${job.project} / ${job.name} since ${since} ${detail}`.trim();
      });
      try {
        const notice = emergency(jobs, sample());
        if (notice) rows.unshift(`queue: ${notice}`);
      } catch (error) { rows.unshift(`queue: cannot measure room: ${error.message}`); }
      return rows;
    },
    inherited: () => !!env.KIT_QUEUE_JOB && !!mine(read()),
    // A nested go can outlive the caller. Keep the same reservation through its last process group.
    async attach(background, folder) {
      // A landing owns its read-only checks. They use the parent's browser connection
      // and cannot write the shared queue.
      if (!background) {
        const parent = mine(read());
        if (parent?.land || parent?.dryRun) return;
      }
      const pid = process.pid, started = kitJobProcess(pid).started, id = randomUUID();
      await update(data => {
        const job = mine(data);
        if (!job) throw new Error("the parent job left the queue");
        // Remember the enclosing background job even if a foreground supervisor dies.
        const ancestors = (env.KIT_QUEUE_CHILDREN || "").split(",");
        const owner = job.children?.findLast(c => c.group && ancestors.includes(c.id)) || job;
        const origin = owner.group && { pid: owner.group, started: owner.leader };
        (job.children ??= []).push({ id, pid, started, folder, scope: currentScope(),
          ...(background ? { group: pid, leader: started } : { origin }) });
      });
      return signal => childTurn(id, signal);
    },
    // The full landing estimate already covers its own checks, including read-only checks.
    async reserve(request, signal) {
      const data = read(), parent = mine(data);
      if (!parent) throw new Error("the parent job left the queue");
      const covered = parent.land || parent.dryRun || request.key === parent.key;
      const need = covered ? parent.need : estimate(data, request, path);
      const larger = need > parent.need;
      if (larger || request.quiet && !parent.quiet)
        return upgrade({ ...(larger && { need }), ...(request.quiet && { quiet: true }) }, signal);
    },
    // Sample the timed scope before systemd removes it. Nested jobs keep the same place.
    async trackScope(group) {
      const scope = currentScope();
      if (!scope) return;
      await update(data => {
        const job = mine(data);
        const owner = job?.pid === group ? job : job?.children?.find(child => child.group === group);
        if (!owner) throw new Error("the command lost its place before measuring memory");
        owner.scope = scope;
        owner.sampling = true;
      });
      let peak = scopeUsage(scope);
      const landings = new Map();
      const samplePeak = () => {
        // Read only the scope names here. The queue lock and process scans belong to admission.
        let job;
        try { job = mine(JSON.parse(text(path))); } catch { return; }
        if (!job) return;
        let used = 0;
        for (const name of familyScopes(job)) used += scopeUsage(name);
        peak = Math.max(peak, used);
        // Keep unrelated work in a wrapping script out of the landing's own estimate.
        if (job.running && job.landingKey && used > 0)
          landings.set(job.landingKey, Math.max(landings.get(job.landingKey) || 0, used));
      };
      const timer = setInterval(samplePeak, 100);
      timer.unref();
      return () => {
        clearInterval(timer);
        samplePeak();
        return update(data => {
          const job = mine(data);
          if (!job) return;
          const owner = job.pid === group ? job : job.children?.find(child => child.group === group);
          if (owner) owner.sampling = false;
          job.peak = Math.max(job.peak || 0, peak);
          for (const [key, used] of landings) {
            job.landingPeaks ??= {};
            job.landingPeaks[key] = Math.max(job.landingPeaks[key] || 0, used);
          }
        });
      };
    },
    async enter(request, options = {}) {
      const id = randomUUID(), pid = process.pid, { started, pgid } = kitJobProcess(pid);
      const group = options.background ? pgid : undefined;
      await update(data => data.jobs.push({ ...request, id, pid, started, group, landingPeak: !!(request.land || request.dryRun), leader: group && kitJobProcess(group)?.started,
        scope: group && currentScope(), owner: env.ASE_OWNER || kitOwner(),
        need: estimate(data, request, path), running: false, since: Date.now(), reason: "checking room" }));
      const release = peak => update(data => {
        const job = data.jobs.find(j => j.id === id);
        if (!job) return;
        if (peak === 0 || job.sampling) job.failed = true;
        if (peak > 0) job.peak = Math.max(job.peak || 0, peak);
        if (job.children?.length) job.finished = true;
        else {
          savePeak(data, job);
          data.jobs = data.jobs.filter(j => j !== job);
        }
      });
      try { await wait(id, options); }
      catch (error) { await release(0); throw error; }
      return { env: { KIT_QUEUE_JOB: id }, release, pin: pid => pin(id, pid) };
    },
    async checked() {
      await update(data => { const job = mine(data); if (job?.release) job.checked = true; });
    },
    // Reserve the step under the same lock as release admission. flock still covers older Kit versions.
    async browser(signal) {
      const id = randomUUID(), pid = process.pid, { started, pgid } = kitJobProcess(pid);
      const done = () => update(data => {
        const job = mine(data);
        if (!job) return;
        job.claims = job.claims?.filter(claim => claim.id !== id);
        if (job.browserWait?.id === id) clearBrowserWait(job);
      });
      let said;
      try {
        for (;;) {
          signal?.throwIfAborted();
          const reason = await update(data => {
            const job = mine(data);
            if (!job) throw new Error("this browser step lost its job in the queue");
            // Give a ready release first choice. A landing it needs to finish must still get the browser.
            const active = data.jobs.filter(j => j.running);
            const release = active.find(j => j.release && !j.checked);
            // A paused timing step has priority over new starts. Existing jobs must be able to
            // finish before that step, even if a new release is waiting for the same browser.
            const draining = data.jobs.find(j => j.paused && j.quiet && j.release)
              || data.jobs.find(j => j.paused && j.quiet);
            let next;
            if (!release && !job.quiet && !usesBrowser(job)) {
              if (data.jobs.some(j => !j.running && j.release)) {
                // A missing reading keeps the release waiting. Let existing jobs finish.
                let room;
                try { room = sample(); } catch { /* The release reports the missing reading. */ }
                if (draining) {
                  // A browser waiter can yield to a quiet release only if both still fit.
                  if (draining.release && !emergency(data.jobs, room)
                    && !roomProblem([...active, draining], currentUse(room, data.jobs))) next = draining;
                } else next = data.jobs.find(j => !j.running && j.release && !admission(j, data.jobs, room, true));
              }
            }
            const other = next || active.find(j => j !== job && (j === release || usesBrowser(j)));
            if (other) {
              job.browserWait = { id, pid, started, target: other.id };
              job.waitSince ||= Date.now();
              job.reason = other.release ? `release ${other.name} ${other.running ? "has reserved" : "goes first with"} the browser`
                : `${other.name} is using the browser`;
              return job.reason;
            }
            clearBrowserWait(job);
            // The browser wrapper can die before the suite. Only follow a group already
            // registered by this job, never the interactive shell's process group.
            const family = [job, ...job.children ?? []];
            const owner = family.flatMap(j => [j, j.worker]).find(member => member?.group === pgid);
            if (owner) done.group = { group: pgid, leader: owner.leader };
            (job.claims ??= []).push({ id, pid, started, ...done.group });
          });
          if (!reason) return done;
          if (reason !== said) console.error(`kit: waiting because ${reason}`);
          said = reason;
          await delay(500, undefined, { signal });
        }
      } catch (error) { await done(); throw error; }
    },
    quiet: signal => upgrade({ quiet: true }, signal),
    landing(request, signal) {
      const { project, land, dryRun, release } = request;
      const need = estimate(read(), request, path);
      return upgrade({ project, land, dryRun, release, need, landingKey: request.key, checked: false }, signal);
    },
  };
}

// A foreground Kit command uses the same queue as a job started by kit go.
async function direct([name, program, ...args]) {
  const queue = queueFor(), controller = new AbortController();
  let child, place, resume, stopped, register;
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => {
    stopped = 128 + constants.signals[signal];
    controller.abort();
    if (register && child?.pid) {
      try { process.kill(-child.pid, signal); }
      catch (error) { if (error.code !== "ESRCH") throw error; }
    } else child?.kill(signal);
  });
  let code = 1;
  try {
    const inherited = queue?.inherited();
    if (queue) {
      const job = describeJob(name, [program, ...args], process.env, name);
      if (inherited) {
        const childTurn = await queue.attach(false, job.folder);
        if (childTurn) {
          process.env.KIT_QUEUE_CHILDREN = await childTurn(controller.signal);
          register = queue.pinChild;
        }
        resume = name === "pr" ? await queue.landing(job, controller.signal) : await queue.reserve(job, controller.signal);
      } else {
        place = await queue.enter(job, { signal: controller.signal });
        register = place.pin;
      }
    }
    if (stopped) return stopped;
    // Read-only checks stay in the landing's group. All other foreground commands
    // have a group we can signal and wait for after the immediate program exits.
    const options = { env: { ...process.env, ...place?.env }, stdio: "inherit" };
    child = register ? spawn("/bin/sh", ["-c", 'read -r go <&3 && [ "$go" = launch ] || exit 1; exec 3<&-; exec "$@"', "kit", program, ...args],
      { ...options, detached: true, stdio: ["inherit", "inherit", "inherit", "pipe"] }) : spawn(program, args, options);
    const finished = new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (status, signal) => resolve(status ?? 128 + constants.signals[signal]));
    });
    if (register && child.pid) {
      const gate = child.stdio[3];
      gate.on("error", () => {});
      try { await register(child.pid); }
      catch (error) { gate.destroy(); await finished; throw error; }
      gate.end(stopped ? "" : "launch\n");
    }
    code = await finished;
    if (register && kitJobGroup(child.pid).length) {
      // Keep forwarding stop signals until all the work has ended.
      console.error(`kit: waiting for the remaining processes of ${name} to exit before releasing its place`);
      do { await delay(100); } while (kitJobGroup(child.pid).length);
    }
    return stopped || code;
  } catch (error) {
    if (!stopped) kitResult("fail", error.message);
    return stopped || 1;
  } finally {
    try {
      await place?.release(code === 0 ? undefined : 0);
      await resume?.();
    } catch (error) { console.error(`kit: could not update the shared queue: ${error.message}`); }
  }
}

if (import.meta.main) process.exitCode = await direct(process.argv.slice(2));
