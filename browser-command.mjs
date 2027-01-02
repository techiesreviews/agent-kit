// Keep the lock in the browser step's parent, across nested kit calls.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { constants } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { kitJobGroup, kitJobProcess, kitMachineLock } from "./kit-lib.mjs";

let lock;
try {
  lock = await kitMachineLock("browser-run", { onWait: (owner, since) => console.error(`kit: waiting for ${owner}'s browser run since ${since}`) });
  if (lock.missing) console.error("kit: WARNING: no browser lock because flock is missing. Browser runs can overlap.");
  // Read-only checks borrow either the holder or its socket. Sibling requests
  // share this group and can be waiting for our lock. Mark only our suite and
  // its children, keeping outer markers for steps nested inside this one.
  const borrowed = process.platform === "linux" && process.env.KIT_QUEUE_JOB &&
    (process.env.KIT_BROWSER_HOLDER || process.env.KIT_BROWSER_SOCKET);
  const group = lock.group || (borrowed && kitJobProcess(process.pid)?.pgid);
  const marker = `KIT_BROWSER_STEP_${process.pid}`;
  const env = { ...process.env, ...lock.env };
  if (group) env[marker] = "1";
  const child = spawn(process.argv[2], process.argv.slice(3), { stdio: "inherit", env, signal: lock.lost });
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => child.kill(signal));
  process.exitCode = await new Promise((accept, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => accept(code ?? 128 + constants.signals[signal]));
  });
  if (group) {
    const testsRemain = () => kitJobGroup(group).some(({ pid }) => {
      try { return readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").includes(marker + "=1"); }
      catch { return false; } // The process exited or its environment is private.
    });
    if (testsRemain()) {
      console.error("kit: waiting for the remaining tests to exit before releasing the browser");
      do { await delay(100); } while (testsRemain());
    }
  }
} catch (error) {
  if (error.code === "KIT_PARENT_BROWSER_LOCK") console.error(`kit: ${error.message}`);
  else if (!lock && process.env.KIT_QUEUE_JOB && !process.env.KIT_BROWSER_SOCKET)
    console.error(`kit: the browser step could not start: ${error.message}`);
  else if (!lock) console.error(process.env.KIT_BROWSER_SOCKET
    ? "kit: the PR check could not reserve the browser. The browser step did not start."
    : "kit: could not take the browser lock. Check the state folder and flock permissions. The browser step did not start.");
  else console.error(`kit: ${lock.lost?.aborted ? "lost the parent browser lock, stopping the browser step" : error.message}`);
  process.exitCode = 1;
} finally {
  await lock?.release();
}
