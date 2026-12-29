// Keep the lock in the browser step's parent, across nested kit calls.
import { spawn } from "node:child_process";
import { constants } from "node:os";
import { kitMachineLock } from "./kit-lib.mjs";

let lock;
try {
  lock = await kitMachineLock("browser-run", { onWait: (owner, since) => console.error(`kit: waiting for ${owner}'s browser run since ${since}`) });
  if (lock.missing) console.error("kit: WARNING: no browser lock because flock is missing. Browser runs can overlap.");
  const child = spawn(process.argv[2], process.argv.slice(3), { stdio: "inherit", env: { ...process.env, ...lock.env }, signal: lock.lost });
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => child.kill(signal));
  process.exitCode = await new Promise((accept, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => accept(code ?? 128 + constants.signals[signal]));
  });
} catch (error) {
  if (error.code === "KIT_PARENT_BROWSER_LOCK") console.error(`kit: ${error.message}`);
  else if (!lock) console.error(process.env.KIT_BROWSER_SOCKET
    ? "kit: the PR check could not reserve the browser. The browser step did not start."
    : "kit: could not take the browser lock. Check the state folder and flock permissions. The browser step did not start.");
  else console.error(`kit: ${lock.lost?.aborted ? "lost the parent browser lock, stopping the browser step" : error.message}`);
  process.exitCode = 1;
} finally {
  await lock?.release();
}
