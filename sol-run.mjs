#!/usr/bin/env node
// Usage: sol-run.mjs <duration> <command...>; wait for one job, kill its process group on expiry.
import { spawn, spawnSync } from "node:child_process";
import { writeSync } from "node:fs";

export function durationMilliseconds(duration) {
  const match = /^([1-9][0-9]*)([smhd]?)$/.exec(duration ?? "");
  const milliseconds = match ? Number(match[1]) * ({ "": 1, s: 1, m: 60, h: 3600, d: 86400 }[match[2]]) * 1000 : NaN;
  if (!Number.isSafeInteger(milliseconds) || milliseconds > 2_147_483_647) {
    throw new Error("agent timeout must be positive and at most 2147483 seconds");
  }
  return milliseconds;
}

// Kills what a command started with detached: true left running: its process group, or on Windows, which has none, the
// process tree below it (taskkill /T). ended: the command itself has exited. Windows then no longer links the rest to it
// and soon gives its pid to a new process, so nothing is killed there. Throws when it cannot kill, with the code ESRCH
// when there is nothing to kill. agent-run.mjs's helper runs this function's text, so it uses only spawnSync.
export function killGroup(pid, { ended = false, platform = process.platform } = {}) {
  if (platform !== "win32") { process.kill(-pid, "SIGKILL"); return; }
  if (ended) return;
  const { status, error } = spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
  if (error) throw error;
  // 128 is taskkill's "not found".
  if (status !== 0) throw Object.assign(new Error(`taskkill exit ${status}`), status === 128 ? { code: "ESRCH" } : {});
}

// reap: stop the command's whole process group once the command itself has exited (a moment later when its output is
// still open), so a server it left behind (OpenCode 2's private one) neither outlives the call nor holds the pipes
// open until the limit. The result's `crashed` is true when a signal or an exit above 128 ended the command on its own,
// never when supervise stopped it (limit, signal, failed pipe); `missing` names a command that is not installed, else null.
export function supervise(duration, command, args, { cwd, input = 0, log, capture = false, reap = false, onSpawn, onOutput } = {}) {
  const milliseconds = durationMilliseconds(duration);
  return new Promise(resolve => {
    // detached makes the child's PID its process-group ID on Linux. Unlike some
    // timeout implementations, expiry signals all descendants, whichever CLI runs.
    const child = spawn(command, args, { cwd, detached: true, stdio: log === undefined ? "inherit" : [input, "pipe", "pipe"] });
    let stdout = "";
    let result;
    function reapGroup() {
      if (!child.pid) return;
      try { killGroup(child.pid, { ended: child.exitCode !== null || child.signalCode !== null }); } catch (error) {
        if (error.code !== "ESRCH") console.error(`problem: cannot kill agent process group: ${error.message}`);
      }
    }
    // Stopping fixes the result; reaping the group leaves the command's own ending to decide it.
    function stop(code) {
      result ??= code;
      reapGroup();
    }
    function fail(error) {
      console.error(`problem: ${error.message}`);
      stop(1);
      // Closing both pipes also bounds close when a descendant holds them open.
      child.stdout?.destroy();
      child.stderr?.destroy();
    }
    function record(chunk, isStdout) {
      try {
        writeSync(log, chunk);
        if (capture && isStdout) stdout += chunk;
        onOutput?.(chunk.toString(), isStdout);
      } catch (error) { fail(error); }
    }
    // A command that could not start because it is not installed (a spawn ENOENT) is named in the result's `missing`.
    let missing = null;
    function childFailed(error) {
      if (error.code === "ENOENT" && error.syscall?.startsWith("spawn")) missing = error.path ?? command;
      fail(error);
    }
    const recordStdout = chunk => record(chunk, true);
    const recordStderr = chunk => record(chunk, false);
    if (log !== undefined) {
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", recordStdout);
      child.stderr.on("data", recordStderr);
      child.stdout.on("error", fail);
      child.stderr.on("error", fail);
    }
    const timer = setTimeout(() => stop(124), milliseconds);
    const interrupt = () => stop(130);
    const terminate = () => stop(143);
    const hangup = () => stop(129);
    process.once("SIGINT", interrupt);
    process.once("SIGTERM", terminate);
    process.once("SIGHUP", hangup);
    child.once("error", childFailed);
    // Something the command left may still hold its output: the group goes a moment after the command, as the helper's does.
    let reaper;
    if (reap) child.once("exit", () => { reaper = setTimeout(reapGroup, 500); });
    child.once("spawn", () => {
      try { onSpawn?.(child.pid, reapGroup); } catch (error) { fail(error); }
    });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      clearTimeout(reaper);
      // The group's id could in theory have been handed to a new group after the command left nothing behind; PIDs
      // are given out in order, so that needs the counter to wrap within this moment. Judged and accepted. Windows
      // reuses PIDs sooner; killGroup kills nothing there by now.
      if (reap) reapGroup();
      process.removeListener("SIGINT", interrupt);
      process.removeListener("SIGTERM", terminate);
      process.removeListener("SIGHUP", hangup);
      child.removeListener("error", childFailed);
      child.stdout?.removeListener("data", recordStdout);
      child.stderr?.removeListener("data", recordStderr);
      child.stdout?.removeListener("error", fail);
      child.stderr?.removeListener("error", fail);
      resolve({ status: result ?? code ?? ({ SIGHUP: 129, SIGINT: 130, SIGTERM: 143 }[signal] ?? 1), stdout,
        signal, crashed: result === undefined && (signal !== null || code > 128), missing });
    });
  });
}

if (import.meta.main) {
  const [duration, command, ...args] = process.argv.slice(2);
  try {
    if (!command) throw new Error("need a command");
    process.exitCode = (await supervise(duration, command, args)).status;
  } catch (error) {
    console.error(`problem: ${error.message}`);
    process.exitCode = 2;
  }
}
