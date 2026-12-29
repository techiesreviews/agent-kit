// Project commands can open a browser under any name. Keep the lock in their parent, across nested kit calls.
import { spawn } from "node:child_process";
import { constants } from "node:os";
import { kitMachineLock } from "./kit-lib.mjs";

let lock;
try {
  lock = await kitMachineLock("browser-run", { onWait: owner => console.error(`kit: waiting for ${owner}'s full browser run`) });
  if (lock.missing) console.error("kit: flock is missing, so browser runs can overlap");
  const child = spawn(process.argv[2], process.argv.slice(3), { stdio: "inherit", env: { ...process.env, ...lock.env } });
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => child.kill(signal));
  process.exitCode = await new Promise((accept, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => accept(code ?? 128 + constants.signals[signal]));
  });
} catch (error) {
  console.error(`kit: ${error.message}`);
  process.exitCode = 1;
} finally {
  await lock?.release();
}
