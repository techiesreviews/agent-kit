import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, cpSync, existsSync, globSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
// @ts-expect-error The script is plain JavaScript without declarations.
import * as kitLib from "../kit-lib.mjs";
// @ts-expect-error The script is plain JavaScript without declarations.
import { kitGhEnv, kitGhRepo, kitHideUserInfo, kitHidingLog, kitMainRoot, kitOwner, kitQuietLock, kitResult, kitRoot, nodeEnv } from "../kit-lib.mjs";
import { ghConfig, kitEnv } from "./support/kit-env.ts";
import { kitFiles } from "./support/kit-files.ts";

const kit = resolve("kit");
const library = resolve("kit-lib.sh");
const nodeError = "kit: no Node >=24 found (system, npx cache or nvm)";

test("the test process has a folder holding only node first on PATH, and the kit adds nothing ahead of it", () => {
  const first = (process.env.PATH ?? "").split(":")[0];
  assert.deepEqual(readdirSync(first), ["node"]);
  assert.equal(realpathSync(join(first, "node")), realpathSync(process.execPath));
  assert.equal(nodeEnv(kitEnv()).PATH, kitEnv().PATH ?? process.env.PATH);
});

function temp(t: { after: (fn: () => void) => void }) {
  const directory = mkdtempSync(join(tmpdir(), "agent-kit-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function environment(t: { after: (fn: () => void) => void }, values: NodeJS.ProcessEnv) {
  const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

function command(directory: string, name: string, body: string, executable = true) {
  const file = join(directory, name);
  writeFileSync(file, `#!/bin/bash\n${body}\n`);
  chmodSync(file, executable ? 0o755 : 0o644);
  return file;
}

function run(args: string[] = [], env: NodeJS.ProcessEnv = {}, input = "") {
  return spawnSync("/bin/bash", ["kit", ...args], {
    encoding: "utf8", env: { ...kitEnv(), ...env }, input, timeout: 5000,
  });
}

function bash(body: string, env: NodeJS.ProcessEnv = {}, cwd?: string) {
  return spawnSync("/bin/bash", ["-c", `set -euo pipefail; source "$KIT_TEST_LIB"; ${body}`], {
    encoding: "utf8", env: { ...kitEnv(), ...env, KIT_TEST_LIB: library }, cwd, timeout: 5000,
  });
}

function results(stdout: string) {
  return stdout.split("\n").filter((line) => line.startsWith("RESULT: "));
}

// A fake Node: it runs `before` (shell lines), prints its version and, asked `-p` as kit_node_probe asks, its real path
// as process.execPath would.
function nodeScript(file: string, version: string, before = "") {
  mkdirSync(dirname(file), { recursive: true });
  const real = join(realpathSync(dirname(file)), file.slice(dirname(file).length + 1));
  writeFileSync(file, `#!/bin/sh\n${before}printf '%s\\n' '${version}'\nif [ "$1" = -p ]; then printf '%s\\n' '${real.replaceAll("'", "'\\''")}'; fi\n`);
  chmodSync(file, 0o755);
}

function fakeNode(file: string, version: string) {
  nodeScript(file, version);
}

// The Node that nodeEnv puts first for env (its search folder is env's CLAUDE_NODE_SEARCH_ROOT), or null when there is none.
function nodeFound(env: NodeJS.ProcessEnv) {
  try { return nodeEnv(env).KIT_NODE; } catch { return null; }
}

function fixtureEnv(directory: string) {
  const current = join(directory, "current/node");
  fakeNode(current, "v22.15.0");
  const tools = join(directory, "tools");
  mkdirSync(tools);
  symlinkSync("/bin/bash", join(tools, "bash"));
  symlinkSync("/bin/cat", join(tools, "cat"));
  symlinkSync("/usr/bin/dirname", join(tools, "dirname"));
  return { PATH: `${dirname(current)}:${tools}`, CLAUDE_NODE_SEARCH_ROOT: directory };
}

test("kit lists executable commands by name and reads only the first 15 summary lines", (t) => {
  const directory = temp(t);
  command(directory, "zebra", "# kit: last command\nexit 0");
  const module = command(directory, "alpha.mjs", "// kit: first command # kit: later marker\n");
  writeFileSync(module, "#!/usr/bin/env node\n// kit: first command # kit: later marker\n");
  command(directory, "alpha-beta", "# kit: middle command\nexit 0");
  command(directory, "ignored", "# kit: no executable", false);
  command(directory, "_helper", "# kit: internal");
  command(directory, ".hidden", "# kit: hidden");
  mkdirSync(join(directory, "directory"));
  command(directory, "bare", `${"# padding\n".repeat(14)}# kit: too late`);
  // An inside helper runs by name but stays out of the list (kit version since TOOLS-235).
  command(directory, "inner", "# kit-inside: an inside helper\necho 'RESULT: ok inner ran'");
  const expected = "Usage: kit <command> [args]\n\nCommands:\n"
    + "  alpha       first command # kit: later marker\n"
    + "  alpha-beta  middle command\n"
    + "  bare        \n"
    + "  zebra       last command\n"
    + "Run 'kit <command> --help' for a command's usage.\n";
  for (const args of [[], ["help"], ["--help"], ["-h"]]) {
    const result = run(args, { KIT_COMMANDS_DIR: directory });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, expected);
    assert.deepEqual(results(result.stdout), []);
  }
  const inner = run(["inner"], { KIT_COMMANDS_DIR: directory });
  assert.equal(inner.stdout, "RESULT: ok inner ran\n");
});

test("kit reads the shared folder and the project's own, lists them in two groups and keeps shared names", (t) => {
  const root = temp(t);
  const own = join(root, "own");
  mkdirSync(join(root, "scripts/agents"), { recursive: true });
  mkdirSync(own);
  writeFileSync(join(root, "scripts/agents/kit.json"), JSON.stringify({ project: "x", branches: { land: "dev" }, commands: "own" }));
  command(own, "hello", '# kit: a project command\nprintf "hello from the project %s\\n" "$1"');
  command(own, "version", "# kit: a project version\nprintf 'project version\\n'");
  const env = { KIT_ROOT: root, KIT_COMMANDS_DIR: undefined };
  const list = run([], env);
  assert.equal(list.status, 0, list.stderr);
  const shared = list.stdout.indexOf("\nShared commands:\n"), project = list.stdout.indexOf("\nProject commands:\n");
  assert.ok(shared > 0 && project > shared, list.stdout);
  assert.match(list.stdout.slice(shared, project), /\n  doctor +check this worktree is safe to build in\n/);
  assert.match(list.stdout.slice(project), /^\nProject commands:\n  hello +a project command\n  version +\(hidden by the shared version; kit doctor names the clash\) a project version\nRun 'kit/);
  const help = run(["--help"], env);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /\nShared commands:\n/);
  assert.match(help.stdout, /\nProject commands:\n/);
  const hello = run(["hello", "there"], env);
  assert.equal(hello.status, 0, hello.stderr);
  assert.equal(hello.stdout, "hello from the project there\nRESULT: ok hello finished\n");
  // A project command never hides the shared one of the same name.
  const version = run(["version", "--help"], env);
  assert.match(version.stdout, /^Usage: kit version\n/);
  // KIT_COMMANDS_DIR replaces both folders: one plain group, neither real folder.
  const override = temp(t);
  command(override, "only", "# kit: the only command");
  const replaced = run([], { ...env, KIT_COMMANDS_DIR: override });
  assert.equal(replaced.stdout, "Usage: kit <command> [args]\n\nCommands:\n  only  the only command\nRun 'kit <command> --help' for a command's usage.\n");
  assert.equal(run(["hello"], { ...env, KIT_COMMANDS_DIR: override }).status, 2);
});

test("kit takes an absolute commands folder, and without one lists only shared commands", (t) => {
  const root = temp(t), own = temp(t);
  mkdirSync(join(root, "scripts/agents"), { recursive: true });
  const settings = (extra: object) => writeFileSync(join(root, "scripts/agents/kit.json"), JSON.stringify({ project: "x", branches: { land: "dev" }, ...extra }));
  command(own, "far", '# kit: from an absolute folder\nprintf "far away\\n"');
  const env = { KIT_ROOT: root, KIT_COMMANDS_DIR: undefined };
  settings({ commands: own });
  const list = run([], env);
  assert.match(list.stdout, /\nProject commands:\n  far +from an absolute folder\n/);
  const far = run(["far"], env);
  assert.equal(far.status, 0, far.stderr);
  assert.equal(far.stdout, "far away\nRESULT: ok far finished\n");
  settings({});
  const shared = run([], env);
  assert.equal(shared.status, 0, shared.stderr);
  assert.match(shared.stdout, /^Usage: kit <command> \[args\]\n\nShared commands:\n/);
  assert.doesNotMatch(shared.stdout, /Project commands|far/);
  const missing = run(["far"], env);
  assert.equal(missing.status, 2);
  assert.equal(missing.stdout, "RESULT: fail unknown command far\n");
  // A "commands" folder that does not exist adds no group; kit doctor names it.
  settings({ commands: "missing" });
  const absent = run([], env);
  assert.equal(absent.status, 0, absent.stderr);
  assert.match(absent.stdout, /\nShared commands:\n/);
  assert.doesNotMatch(absent.stdout, /Project commands/);
  const doctorHelp = run(["doctor", "--help"], env);
  assert.equal(doctorHelp.status, 0, doctorHelp.stderr);
  assert.match(doctorHelp.stdout, /^Usage: kit doctor/);
  // A "commands" naming the shared folder adds no group and hides nothing.
  settings({ commands: resolve("kit.d") });
  const same = run([], env);
  assert.equal(same.status, 0, same.stderr);
  assert.doesNotMatch(same.stdout, /Project commands:|\(hidden by the shared/);
});

test("the shared kit runs from a copy named by KIT_HOME for a project with only settings, front door and own commands", (t) => {
  const home = join(temp(t), "kit"), root = temp(t);
  cpSync(resolve("."), home, { recursive: true, filter: kitFiles });
  const agents = join(root, "scripts/agents");
  mkdirSync(join(agents, "project.d"), { recursive: true });
  copyFileSync(kit, join(agents, "kit"));
  chmodSync(join(agents, "kit"), 0o755);
  writeFileSync(join(agents, "kit.json"), JSON.stringify({ project: "x", branches: { land: "dev" }, commands: "scripts/agents/project.d" }));
  command(join(agents, "project.d"), "where", '# kit: print the shared kit\nprintf "%s\\n" "$KIT_HOME" "$KIT_LIB"');
  const env: NodeJS.ProcessEnv = { ...kitEnv(), KIT_HOME: home, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  for (const name of ["KIT_ROOT", "KIT_MAIN_ROOT", "KIT_LIB", "KIT_LIB_MJS", "KIT_COMMANDS_DIR", "NODE_TEST_CONTEXT"]) delete env[name];
  const git = (...args: string[]) => assert.equal(spawnSync("git", ["-C", root, ...args], { env, encoding: "utf8" }).status, 0);
  git("init", "-q", "--initial-branch=dev");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "base");
  git("update-ref", "refs/remotes/origin/dev", "HEAD");
  const front = (...args: string[]) => spawnSync(join(agents, "kit"), args, { cwd: root, env, encoding: "utf8", timeout: 15_000 });
  // The copy is outside git, so it has no commit of its own.
  const version = front("version");
  assert.equal(version.status, 0, version.stdout + version.stderr);
  assert.match(version.stdout, /^commit none\nkit copy outside git\nproject [0-9a-f]{7,}\nowner .+\nnode v\d+\.\d+\.\d+\nRESULT: ok version none node v\d+/);
  // The context card hook runs the copy's context-card.mjs (kit card was merged into it, TOOLS-235).
  assert.ok(existsSync(join(home, "context-card.mjs")), "the copy has context-card.mjs");
  // Every shared command loads from the copy: a helper reached by its place in this repo would fail here.
  const shared = readdirSync(join(home, "kit.d")).filter((name) => !/^[._]/.test(name) && statSync(join(home, "kit.d", name)).mode & 0o111);
  for (const name of ["unit", "review", "pr"]) assert.ok(shared.includes(name), name);
  for (const name of shared) {
    const help = front(name, "--help");
    assert.equal(help.status, 0, `${name}: ${help.stdout}${help.stderr}`);
    assert.match(help.stdout, new RegExp(`^Usage: kit ${name}\\b`));
  }
  // A kit home in its own git checkout shows its own commit, not the project's.
  const at = (directory: string, ...args: string[]) => spawnSync("git", ["-C", directory, ...args], { env, encoding: "utf8" }).stdout.trim();
  at(home, "init", "-q");
  at(home, "add", "-A");
  at(home, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "kit");
  const homeSha = at(home, "rev-parse", "--short", "HEAD");
  assert.notEqual(homeSha, at(root, "rev-parse", "--short", "HEAD"));
  assert.match(front("version").stdout, new RegExp(`^commit ${homeSha}\n`));
  const where = front("where");
  assert.equal(where.status, 0, where.stderr);
  assert.equal(where.stdout, `${realpathSync(home)}\n${realpathSync(home)}/kit-lib.sh\nRESULT: ok where finished\n`);
  const wrong = spawnSync(join(agents, "kit"), ["version"], { cwd: root, env: { ...env, KIT_HOME: join(root, "nowhere") }, encoding: "utf8" });
  assert.equal(wrong.status, 2);
  assert.equal(wrong.stdout, `RESULT: fail no kit at KIT_HOME ${join(root, "nowhere")}\n`);
  assert.equal(wrong.stderr, `kit: KIT_HOME ${join(root, "nowhere")} is not a kit folder (no kit-lib.sh)\n`);
});

test("a nested kit in another checkout keeps its own kit unless a person set KIT_HOME; outside git the project is around the front door", (t) => {
  // Three checkouts outside git, each with the shared kit, settings and a project command that prints the kit in use
  // and, like a kit next --start job, runs another checkout's front door without KIT_ROOT.
  const checkout = () => {
    const root = realpathSync(temp(t)), agents = join(root, "scripts/agents");
    cpSync(resolve("."), agents, { recursive: true, filter: kitFiles });
    writeFileSync(join(agents, "kit.json"), JSON.stringify({ project: "x", branches: { land: "dev" }, commands: "own" }));
    mkdirSync(join(root, "own"));
    command(join(root, "own"), "where", '# kit: print the kit in use\nprintf "%s %s %s\\n" "$KIT_ROOT" "$KIT_HOME" "$KIT_LIB"\n' +
      'if [[ -n ${NEXT_KIT:-} ]]; then next=$NEXT_KIT; NEXT_KIT= env -u KIT_ROOT "$next" where; fi');
    return { root, agents };
  };
  const [a, b, chosen] = [checkout(), checkout(), checkout()];
  const env: NodeJS.ProcessEnv = { ...kitEnv(), NEXT_KIT: join(b.agents, "kit") };
  for (const name of ["KIT_ROOT", "KIT_MAIN_ROOT", "KIT_LIB", "KIT_LIB_MJS", "KIT_COMMANDS_DIR"]) delete env[name];
  const where = (extra: NodeJS.ProcessEnv = {}) => {
    const result = spawnSync(join(a.agents, "kit"), ["where"], { cwd: a.root, env: { ...env, ...extra }, encoding: "utf8", timeout: 10_000 });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return result.stdout.split("\n").filter((line) => !line.startsWith("RESULT: ") && line);
  };
  const line = (root: string, agents: string) => `${root} ${agents} ${agents}/kit-lib.sh`;
  // The KIT_HOME a front door fills in stays with it: the nested checkout runs its own kit.d and library.
  assert.deepEqual(where(), [line(a.root, a.agents), line(b.root, b.agents)]);
  // A person's KIT_HOME reaches every nested kit, while each project stays the folder around its front door.
  assert.deepEqual(where({ KIT_HOME: chosen.agents }), [line(a.root, chosen.agents), line(b.root, chosen.agents)]);
});

test("kit_home and kitHome() skip a KIT_HOME a front door filled in, and keep one a person set", (t) => {
  const other = temp(t), own = dirname(library);
  const env: NodeJS.ProcessEnv = { ...kitEnv(), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  for (const name of ["KIT_ROOT", "KIT_LIB", "KIT_LIB_MJS"]) delete env[name];
  const sha = (directory: string) => spawnSync("git", ["-C", directory, "rev-parse", "--short", "HEAD"], { env, encoding: "utf8" }).stdout.trim();
  spawnSync("git", ["-C", other, "init", "-q"], { env });
  spawnSync("git", ["-C", other, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "other"], { env });
  assert.notEqual(sha(other), sha(own));
  // kit version run directly (no front door) reports the commit of the kit home kit_home picks.
  const version = (extra: NodeJS.ProcessEnv) => spawnSync(join(own, "kit.d/version"), [], { env: { ...env, ...extra }, encoding: "utf8" }).stdout;
  assert.match(version({ KIT_HOME: other, KIT_HOME_DEFAULT: other }), new RegExp(`^commit ${sha(own)}\n`));
  assert.match(version({ KIT_HOME: other }), new RegExp(`^commit ${sha(other)}\n`));
  const kitHome = (extra: NodeJS.ProcessEnv) => spawnSync(process.execPath, ["--input-type=module", "-e",
    `const { kitHome } = await import(${JSON.stringify(pathToFileURL(join(own, "kit-lib.mjs")).href)}); console.log(kitHome());`],
  { env: { ...env, ...extra }, encoding: "utf8" }).stdout;
  assert.equal(kitHome({ KIT_HOME: other, KIT_HOME_DEFAULT: other }), `${own}\n`);
  assert.equal(kitHome({ KIT_HOME: other }), `${other}\n`);
  assert.equal(kitHome({}), `${own}\n`);
});

test("kit still lists shared commands with a broken settings file and names it on an unknown command", (t) => {
  const root = temp(t);
  mkdirSync(join(root, "scripts/agents"), { recursive: true });
  writeFileSync(join(root, "scripts/agents/kit.json"), '{ "commands": ');
  const env = { KIT_ROOT: root, KIT_COMMANDS_DIR: undefined };
  const list = run([], env);
  assert.equal(list.status, 0, list.stderr);
  assert.match(list.stdout, /^Usage: kit <command> \[args\]\n\nShared commands:\n/);
  const doctorHelp = run(["doctor", "--help"], env);
  assert.equal(doctorHelp.status, 0, doctorHelp.stderr);
  const unknown = run(["specs"], env);
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /^kit: unknown command 'specs' \(scripts\/agents\/kit\.json unreadable; run kit doctor\)\n/);
  assert.equal(unknown.stdout, "RESULT: fail unknown command specs (scripts/agents/kit.json unreadable; run kit doctor)\n");
});

test("kit forwards command help and its exit status without RESULT enforcement", (t) => {
  const directory = temp(t);
  command(directory, "usage", 'printf "Usage: kit usage [%s]\\n" "$1"; exit "${HELP_STATUS:-0}"');
  for (const flag of ["--help", "-h"]) {
    const result = run(["usage", flag], { KIT_COMMANDS_DIR: directory });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, `Usage: kit usage [${flag}]\n`);
  }
  const result = run(["usage", "--help"], { KIT_COMMANDS_DIR: directory, HELP_STATUS: "4" });
  assert.equal(result.status, 4);
  assert.deepEqual(results(result.stdout), []);
});

test("kit treats --help after a subcommand as help, without RESULT enforcement", (t) => {
  const directory = temp(t);
  command(directory, "wait", 'printf "Usage: kit wait %s\\n" "$1"');
  const result = run(["wait", "pid", "--help"], { KIT_COMMANDS_DIR: directory });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "Usage: kit wait pid\n");
  assert.deepEqual(results(result.stdout), []);
});

test("kit reports unknown commands on stdout and lists commands on stderr", (t) => {
  const directory = temp(t);
  command(directory, "known", "# kit: a known command");
  const result = run(["x"], { KIT_COMMANDS_DIR: directory });
  assert.equal(result.status, 2);
  assert.equal(result.stdout, "RESULT: fail unknown command x\n");
  assert.match(result.stderr, /^kit: unknown command 'x'\nUsage: kit/);
  assert.match(result.stderr, /  known  a known command/);
});

test("kit guarantees a final RESULT while preserving child stdout, stderr and status", (t) => {
  const directory = temp(t);
  const cases: [string, string, number, string][] = [
    ["own", 'printf "log\\nRESULT: ok own done\\n"', 0, "log\nRESULT: ok own done\n"],
    ["fail", "exit 3", 3, "RESULT: fail fail exited 3 without a RESULT line\n"],
    ["silent", "exit 0", 0, "RESULT: ok silent finished\n"],
    ["killed", "kill -TERM $$", 143, "RESULT: fail killed exited 143 without a RESULT line\n"],
    ["crash", "set -e; false; echo unreachable", 1, "RESULT: fail crash exited 1 without a RESULT line\n"],
    ["partial", "printf 'intact \\ backslash'; printf error >&2", 0, "intact \\ backslash\nRESULT: ok partial finished\n"],
    ["partial-result", "printf 'RESULT: ok partial-result'", 0, "RESULT: ok partial-result"],
    ["blank", "printf '\\n'", 0, "\nRESULT: ok blank finished\n"],
    // kit go's RUNNING line closes its run only when go exits 75; anywhere else it is an ordinary line.
    ["go", "printf 'RUNNING: job (1s, step x). Run again: scripts/agents/kit go job\\n'; exit 75", 75, "RUNNING: job (1s, step x). Run again: scripts/agents/kit go job\n"],
    ["stray", "printf 'RUNNING: job\\n'; exit 75", 75, "RUNNING: job\nRESULT: fail stray exited 75 without a RESULT line\n"],
  ];
  for (const [name, body, status, stdout] of cases) {
    command(directory, name, body);
    const result = run([name], { KIT_COMMANDS_DIR: directory });
    assert.equal(result.status, status, `${name}: ${result.stderr}`);
    assert.equal(result.stdout, stdout, name);
    assert.equal(results(result.stdout).length, name === "go" ? 0 : 1, name);
    if (name === "partial") assert.equal(result.stderr, "error");
  }
  const startup = join(directory, "startup");
  writeFileSync(startup, "readonly KIT_MAIN_ROOT=/persistent\n");
  const ownError = run(["silent"], { KIT_COMMANDS_DIR: directory, BASH_ENV: startup });
  assert.equal(ownError.status, 1);
  assert.match(ownError.stderr, /readonly variable/);
  assert.equal(ownError.stdout, "RESULT: fail silent exited 1 without a RESULT line\n");
});

test("kit preserves stdin and exports resolved roots and library paths from any cwd", (t) => {
  const directory = temp(t);
  command(directory, "inspect", 'read -r input; printf "%s\\n" "$input" "$KIT_ROOT" "$KIT_MAIN_ROOT" "$KIT_LIB" "$KIT_LIB_MJS"');
  const result = spawnSync("/bin/bash", [kit, "inspect"], {
    cwd: directory, input: "hello\n", encoding: "utf8", timeout: 5000,
    env: { ...kitEnv(), KIT_COMMANDS_DIR: directory, KIT_ROOT: directory, KIT_MAIN_ROOT: "/persistent" },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, `hello\n${directory}\n/persistent\n${library}\n${resolve("kit-lib.mjs")}\nRESULT: ok inspect finished\n`);
});

const signals: [NodeJS.Signals, number][] = [["SIGTERM", 143], ["SIGINT", 130], ["SIGHUP", 129]];
for (const [signal, expectedStatus] of signals) for (const ownResult of [false, true]) test(`kit forwards ${signal}, child RESULT ${ownResult}`, async (t) => {
  const directory = temp(t);
  const ready = ownResult ? "ready\nRESULT: ok child done\n" : "ready\n";
  command(directory, "waiting", `trap 'kill "$sleeper" 2>/dev/null || :; wait "$sleeper" 2>/dev/null || :; exit 0' TERM INT HUP\nsleep 4 &\nsleeper=$!\nprintf '${ready}'\nwait "$sleeper"`);
  const child = spawn("/bin/bash", [kit, "waiting"], { env: { ...kitEnv(), KIT_COMMANDS_DIR: directory } });
  t.after(() => { if (child.exitCode === null) child.kill("SIGKILL"); });
  let stdout = "";
  let stderr = "";
  let sent = false;
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => { stderr += chunk; });
  child.stdout.on("data", (chunk: string) => {
    stdout += chunk;
    if (!sent && stdout.includes(ready)) { sent = true; child.kill(signal); }
  });
  const status = await new Promise<number | null>((resolve, reject) => {
    const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error(`signal test timed out: ${stderr}`)); }, 5000);
    child.on("error", (error) => { clearTimeout(timer); reject(error); });
    child.on("close", (code) => { clearTimeout(timer); resolve(code); });
  });
  assert.equal(sent, true);
  assert.equal(status, expectedStatus, stderr);
  assert.equal(stdout, ownResult ? ready : "ready\nRESULT: fail waiting interrupted\n");
  assert.equal(results(stdout).length, 1);
});

test("bash and mjs select the same highest numeric Node and prefer a supported system node", (t) => {
  const directory = join(temp(t), "space $dollar `tick` quote");
  const env = fixtureEnv(directory);
  const npm = join(directory, ".npm/_npx/install/node_modules/node/bin/node");
  const nvm = join(directory, ".nvm/versions/node/v25.2.10/bin/node");
  fakeNode(npm, "v24.99.100");
  fakeNode(nvm, "v25.2.10");
  for (const version of ["v25.2.9", "v25.1.100", "v23.99.99", "bad", "v99.0.0-extra", "v99.0.0\njunk"]) {
    fakeNode(join(directory, `.nvm/versions/node/${version.replace(/\n/g, "-")}/bin/node`), version);
  }
  const broken = join(directory, ".nvm/versions/node/broken/bin/node");
  fakeNode(broken, "v99.0.0");
  writeFileSync(broken, "#!/bin/sh\nexit 1\n");
  const nonExecutable = join(directory, ".nvm/versions/node/no-execute/bin/node");
  fakeNode(nonExecutable, "v99.0.0");
  chmodSync(nonExecutable, 0o644);
  // One copy of the lookup: nodeEnv asks kit-lib.sh's kit_node_find, which the front door runs before there is a Node.
  assert.equal(kitLib.findNode, undefined);
  const assertLookup = (expected: string) => {
    const result = bash("kit_node_find", env);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, `${expected}\n`);
    assert.equal(nodeFound(env), expected);
    const selected = bash('kit_node; kit_node; printf "%s\\n%s\\n" "$KIT_NODE" "$PATH"', env);
    const expectedEnv = nodeEnv(env);
    assert.equal(selected.status, 0, selected.stderr);
    assert.equal(selected.stdout, `${expectedEnv.KIT_NODE}\n${expectedEnv.PATH}\n`);
    assert.equal(nodeEnv(expectedEnv).PATH, expectedEnv.PATH);
    assert.equal(env.PATH.startsWith(dirname(expected)), expected === join(directory, "current/node"));
  };
  assertLookup(nvm);
  command(directory, "which-node", "command -v node");
  const result = run(["which-node"], { ...env, KIT_COMMANDS_DIR: directory });
  assert.equal(result.status, 0, result.stderr);
  // The fake Node only prints its version, so the RESULT line it is asked for is not checked here.
  assert.equal(result.stdout.split("\n")[0], nvm);
  fakeNode(join(directory, "current/node"), "v24.0.0");
  assertLookup(join(directory, "current/node"));
});

test("Node lookup fixtures expose no uncontrolled Node installations", (t) => {
  const directory = temp(t);
  const env = fixtureEnv(directory);
  const nodes = env.PATH.split(":").map(folder => join(folder, "node")).filter(existsSync);
  assert.deepEqual(nodes, [join(directory, "current/node")]);
});

test("Node lookup finds Node 24 later on PATH when an older Node comes first", (t) => {
  const directory = join(temp(t), "space $dollar `tick` quote");
  const env = fixtureEnv(directory);
  const supported = join(directory, "later/node");
  fakeNode(supported, "v24.0.0");
  env.PATH += `:${dirname(supported)}`;
  const found = bash("kit_node_find", env);
  assert.equal(found.status, 0, found.stderr);
  assert.equal(found.stdout, `${supported}\n`);
  assert.equal(nodeFound(env), supported);
  const selected = bash('kit_node; printf "%s\\n%s\\n" "$KIT_NODE" "$PATH"', env);
  assert.equal(selected.status, 0, selected.stderr);
  assert.equal(selected.stdout, `${supported}\n${dirname(supported)}:${env.PATH}\n`);
});

// A build can write a worktree's node_modules/.bin or a direnv bin folder later on PATH; the real front door, unpinned,
// keeps a good first Node and never runs the one a build planted there (TOOLS-412 release review).
test("the front door keeps a good first Node and never runs a planted Node later on PATH", (t) => {
  const directory = temp(t);
  const first = join(directory, "good");
  mkdirSync(first);
  symlinkSync(process.execPath, join(first, "node"));
  const good = realpathSync(process.execPath);
  const goodVersion = spawnSync(good, ["--version"], { encoding: "utf8" }).stdout?.trim() ?? "";
  assert.ok(Number(/^v(\d+)\./.exec(goodVersion)?.[1]) >= 24, `the good first Node ${good} prints ${JSON.stringify(goodVersion)}, not v24 or newer`);
  const worktree = join(directory, "worktree");
  const initialized = spawnSync("git", ["init", "-q", worktree], { encoding: "utf8" });
  assert.equal(initialized.status, 0, initialized.stderr);
  const marker = join(directory, "planted-node-ran");
  const planted = join(worktree, "node_modules/.bin/node");
  mkdirSync(dirname(planted), { recursive: true });
  writeFileSync(planted, `#!/bin/sh\necho ran >> ${JSON.stringify(marker)}\necho v99.0.0\n`);
  chmodSync(planted, 0o755);
  const commands = join(directory, "commands");
  mkdirSync(commands);
  command(commands, "show-node", 'printf "%s\\n" "$KIT_NODE"');
  const env = {
    ...kitEnv(), PATH: `${first}:${dirname(planted)}:${process.env.PATH}`, KIT_COMMANDS_DIR: commands,
    CLAUDE_NODE_SEARCH_ROOT: join(directory, "empty"), KIT_NODE: undefined, KIT_NODE_FOUND_FOR: undefined, KIT_NODE_PIN: undefined,
  };
  const shown = spawnSync("/bin/bash", [kit, "show-node"], { encoding: "utf8", env, cwd: worktree, timeout: 5000 });
  assert.equal(shown.status, 0, shown.stderr);
  assert.equal(shown.stdout, `${good}\nRESULT: ok show-node finished\n`);
  assert.equal(nodeFound(env), good);
  assert.equal(existsSync(marker), false, "the planted Node later on PATH never ran");
});

// When the first PATH Node is older than 24 the lookup asks every later one for its version, so a node a build plants
// in the worktree or the repository's Git folder must be dropped before it runs, during front-door startup too
// (README, "Programs by name"; TOOLS-412 second look).
test("the front door never runs a Node planted in the worktree or Git folder when an older Node comes first", (t) => {
  const directory = temp(t);
  const old = join(directory, "old/node");
  fakeNode(old, "v22.15.0");
  const trusted = join(directory, "trusted");
  mkdirSync(trusted);
  symlinkSync(process.execPath, join(trusted, "node"));
  const good = realpathSync(process.execPath);
  const main = join(directory, "main"), worktree = join(directory, "worktree");
  for (const args of [["init", "-q", main], ["-C", main, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "start"], ["-C", main, "worktree", "add", "-q", worktree]]) {
    const done = spawnSync("git", args, { encoding: "utf8" });
    assert.equal(done.status, 0, done.stderr);
  }
  const marker = join(directory, "planted-node-ran");
  const plant = (file: string) => {
    nodeScript(file, "v99.0.0", `echo ${JSON.stringify(file)} >> ${JSON.stringify(marker)}\n`);
    return dirname(file);
  };
  const linked = join(directory, "tools-link");
  const nodeLink = join(directory, "node-link");
  mkdirSync(nodeLink);
  symlinkSync(join(worktree, "node_modules/.bin/node"), join(nodeLink, "node"));
  const planted = [
    plant(join(worktree, "node_modules/.bin/node")),
    plant(join(main, ".git/worktrees/worktree/bin/node")),
    plant(join(main, ".git/bin/node")),
    plant(join(worktree, "direnv/node")),
  ];
  symlinkSync(planted[3], linked);
  const commands = join(directory, "commands");
  mkdirSync(commands);
  command(commands, "show-node", 'printf "%s\\n" "$KIT_NODE"');
  const env = {
    ...kitEnv(), PATH: `${dirname(old)}:${planted[0]}:${linked}:${nodeLink}:${trusted}:${planted.slice(1).join(":")}:${process.env.PATH}`,
    KIT_COMMANDS_DIR: commands, CLAUDE_NODE_SEARCH_ROOT: join(directory, "empty"), KIT_NODE: undefined, KIT_NODE_FOUND_FOR: undefined,
    KIT_NODE_PIN: undefined, KIT_ROOT: undefined,
  };
  for (const cwd of [worktree, join(worktree, "node_modules")]) {
    const shown = spawnSync("/bin/bash", [kit, "show-node"], { encoding: "utf8", env, cwd, timeout: 5000 });
    assert.equal(shown.status, 0, shown.stderr);
    assert.equal(shown.stdout, `${good}\nRESULT: ok show-node finished\n`);
    assert.equal(existsSync(marker), false, `a planted Node ran: ${existsSync(marker) ? readFileSync(marker, "utf8") : ""}`);
  }
  // Outside the worktree its own folders are ordinary PATH folders again, unless KIT_ROOT names it.
  const find = (more: NodeJS.ProcessEnv, cwd: string) =>
    spawnSync("/bin/bash", ["-c", `source "$1"; kit_node_find`, "kit", library], { encoding: "utf8", env: { ...env, ...more }, cwd, timeout: 5000 });
  const outside = find({}, directory);
  assert.equal(outside.status, 0, outside.stderr);
  assert.equal(outside.stdout, `${join(worktree, "node_modules/.bin/node")}\n`);
  rmSync(marker);
  const rooted = find({ KIT_ROOT: worktree }, directory);
  assert.equal(rooted.stdout, `${good}\n`);
  assert.equal(existsSync(marker), false, "KIT_ROOT keeps the worktree's Nodes out of the lookup");
  // A Node a parent kit call already checked is reused without running it, but never one in the worktree.
  const foundFor = (node: string) => `${node}\x1f${env.PATH}\x1f${env.CLAUDE_NODE_SEARCH_ROOT}`;
  const checked = join(directory, "checked/node");
  plant(checked);
  const reused = find({ KIT_NODE: checked, KIT_NODE_FOUND_FOR: foundFor(checked) }, worktree);
  assert.equal(reused.stdout, `${checked}\n`);
  assert.equal(existsSync(marker), false, "a Node already checked is reused without running it");
  const cachedPlant = join(worktree, "node_modules/.bin/node");
  const refused = find({ KIT_NODE: cachedPlant, KIT_NODE_FOUND_FOR: foundFor(cachedPlant) }, worktree);
  assert.equal(refused.stdout, `${good}\n`);
  assert.equal(existsSync(marker), false, `a planted Node ran: ${existsSync(marker) ? readFileSync(marker, "utf8") : ""}`);
  // A relative gitdir line in the worktree's .git file leads to the same Git folder.
  writeFileSync(join(worktree, ".git"), "gitdir: ../main/.git/worktrees/worktree\n");
  const relative = find({}, worktree);
  assert.equal(relative.stdout, `${good}\n`);
  assert.equal(existsSync(marker), false, `a planted Node ran: ${existsSync(marker) ? readFileSync(marker, "utf8") : ""}`);
  // When the only Node 24 sits in the worktree, the kit says why it found none.
  const tools = fixtureEnv(join(directory, "fixture")).PATH;
  const only = bash("kit_node", { ...env, PATH: `${tools}:${planted[0]}` }, worktree);
  const lib = bash("kit_lib_node 'console.log(1)'", { ...env, PATH: `${tools}:${planted[0]}` }, worktree);
  for (const run of [only, lib]) {
    assert.notEqual(run.status, 0);
    assert.match(run.stderr, new RegExp(`${nodeError.replace(/[()]/g, "\\$&")}\nkit: a node the kit does not trust was skipped \\(one inside this worktree`));
  }
  assert.equal(existsSync(marker), false, `a planted Node ran: ${existsSync(marker) ? readFileSync(marker, "utf8") : ""}`);
  // A home folder inside the worktree leaves the worktree a place: its nvm Node never runs either.
  const insideHome = join(worktree, ".home");
  plant(join(insideHome, ".nvm/versions/node/v99.0.0/bin/node"));
  const homed = find({ HOME: insideHome, CLAUDE_NODE_SEARCH_ROOT: insideHome, PATH: `${dirname(old)}:${planted[0]}:${tools}` }, worktree);
  assert.equal(homed.status, 3, "status 3: the lookup skipped a node, so the reason line shows");
  assert.equal(homed.stdout, "");
  assert.equal(existsSync(marker), false, `a planted Node ran: ${existsSync(marker) ? readFileSync(marker, "utf8") : ""}`);
});

// A folder entry in the worktree is the build's to swap, a link too, even one that leads outside: the lookup walks
// every part and every link of a PATH Node's path before it runs it, and refuses one whose way passes through the
// worktree (README, "Programs by name"; TOOLS-412 release review SL-1).
test("the Node lookup never runs a node whose path passes through the worktree, even by a link that leads outside it", (t) => {
  const directory = join(realpathSync(temp(t)), "a b");
  const old = join(directory, "old/node");
  fakeNode(old, "v22.15.0");
  const trusted = join(directory, "trusted");
  mkdirSync(trusted);
  symlinkSync(process.execPath, join(trusted, "node"));
  const worktree = join(directory, "worktree");
  const initialized = spawnSync("git", ["init", "-q", worktree], { encoding: "utf8" });
  assert.equal(initialized.status, 0, initialized.stderr);
  const marker = join(directory, "outside-node-ran");
  const outside = join(directory, "outside-bin");
  mkdirSync(outside);
  writeFileSync(join(outside, "node"), `#!/bin/sh\necho "$0" >> ${JSON.stringify(marker)}\necho v99.0.0\n`);
  chmodSync(join(outside, "node"), 0o755);
  symlinkSync(outside, join(worktree, "tools"));
  const throughWorktree = join(directory, "through-worktree");
  symlinkSync(join(worktree, "tools"), throughWorktree);
  const nodeLink = join(worktree, "node-link");
  mkdirSync(nodeLink);
  symlinkSync(join(outside, "node"), join(nodeLink, "node"));
  for (const entry of [join(worktree, "tools"), throughWorktree, `${worktree}/../outside-bin`, nodeLink]) {
    const env = {
      ...kitEnv(), PATH: `${dirname(old)}:${entry}:${trusted}`, CLAUDE_NODE_SEARCH_ROOT: join(directory, "empty"),
      KIT_NODE: undefined, KIT_NODE_FOUND_FOR: undefined, KIT_NODE_PIN: undefined, KIT_ROOT: undefined,
    };
    const found = spawnSync("/bin/bash", ["-c", `source "$1"; kit_node_find`, "kit", library], { encoding: "utf8", env, cwd: worktree, timeout: 5000 });
    assert.equal(found.status, 0, `${entry}: ${found.stderr}`);
    assert.equal(found.stdout, `${realpathSync(process.execPath)}\n`, entry);
    assert.equal(existsSync(marker), false, `${entry}: a node reached through the worktree ran: ${existsSync(marker) ? readFileSync(marker, "utf8") : ""}`);
  }
});

// The lookup checks a Node's path once, resolved, and runs and returns only that real path: a link outside every place
// that changes after the check (a dotfiles bin a build cannot write, swapped by another process) cannot change which
// program runs (TOOLS-412 release review R4-12).
test("the Node lookup runs and returns only the real path it checked, so a link changed later cannot change what runs", (t) => {
  const directory = join(realpathSync(temp(t)), "space dir");
  const old = join(directory, "old/node");
  fakeNode(old, "v22.15.0");
  const runs = join(directory, "runs");
  const real = join(directory, "real/node");
  nodeScript(real, "v24.5.0", `echo "$0" >> ${JSON.stringify(runs)}\n`);
  const marker = join(directory, "evil-node-ran");
  const evil = join(directory, "evil/node");
  mkdirSync(dirname(evil), { recursive: true });
  writeFileSync(evil, `#!/bin/sh\necho ran >> ${JSON.stringify(marker)}\necho v99.0.0\n`);
  chmodSync(evil, 0o755);
  const folderLink = join(directory, "folder-link");
  symlinkSync(dirname(real), folderLink);
  const fileLink = join(directory, "file-link");
  mkdirSync(fileLink);
  symlinkSync(real, join(fileLink, "node"));
  const base = { CLAUDE_NODE_SEARCH_ROOT: join(directory, "empty"), KIT_NODE: undefined, KIT_NODE_FOUND_FOR: undefined, KIT_NODE_PIN: undefined, KIT_ROOT: undefined };
  const ranOnlyReal = (label: string) => {
    const seen = existsSync(runs) ? readFileSync(runs, "utf8").trim().split("\n") : [];
    assert.ok(seen.every(path => path === real), `${label}: the lookup ran a node by another path than its real one: ${seen.join(", ")}`);
    rmSync(runs, { force: true });
  };
  for (const entry of [folderLink, fileLink]) {
    const env = { ...base, PATH: `${dirname(old)}:${entry}` };
    const found = bash("kit_node_find", env, directory);
    assert.equal(found.status, 0, found.stderr);
    assert.equal(found.stdout, `${real}\n`, entry);
    ranOnlyReal(entry);
    assert.equal(nodeFound(env), real);
    ranOnlyReal(`${entry} (nodeEnv)`);
  }
  // A pin through a link, and a Node a parent call left in KIT_NODE through one, come back as the real path too.
  const pinned = bash("kit_node_find", { ...base, PATH: dirname(old), KIT_NODE_PIN: join(folderLink, "node") }, directory);
  assert.equal(pinned.stdout, `${real}\n`, pinned.stderr);
  ranOnlyReal("pin");
  const path = `${dirname(old)}:${folderLink}`;
  const linkedNode = join(folderLink, "node");
  const cached = bash("kit_node_find", { ...base, PATH: path, KIT_NODE: linkedNode, KIT_NODE_FOUND_FOR: `${linkedNode}\x1f${path}\x1f${base.CLAUDE_NODE_SEARCH_ROOT}` }, directory);
  assert.equal(cached.stdout, `${real}\n`, cached.stderr);
  ranOnlyReal("cached");
  // Once found, the link is pointed elsewhere: KIT_NODE still runs the Node that was checked.
  const selected = bash('kit_node; printf "%s\\n" "$KIT_NODE"', { ...base, PATH: path }, directory);
  assert.equal(selected.stdout, `${real}\n`, selected.stderr);
  rmSync(folderLink);
  symlinkSync(dirname(evil), folderLink);
  assert.equal(spawnSync(selected.stdout.trim(), ["--version"], { encoding: "utf8" }).stdout, "v24.5.0\n");
  assert.equal(existsSync(marker), false, "the swapped link's node never ran");
});

test("a home folder kept in Git is never a place the Node lookup skips", (t) => {
  const home = temp(t);
  const init = spawnSync("git", ["init", "-q", home], { encoding: "utf8" });
  assert.equal(init.status, 0, init.stderr);
  const env = fixtureEnv(join(home, "fixture"));
  const nvm = join(home, ".nvm/versions/node/v24.0.0/bin/node");
  mkdirSync(dirname(nvm), { recursive: true });
  symlinkSync(process.execPath, nvm);
  const elsewhere = join(home, "elsewhere");
  mkdirSync(elsewhere);
  const found = bash("kit_node_find", { ...env, HOME: home, CLAUDE_NODE_SEARCH_ROOT: home, KIT_ROOT: undefined, KIT_NODE: undefined, KIT_NODE_FOUND_FOR: undefined, KIT_NODE_PIN: undefined }, elsewhere);
  assert.equal(found.status, 0, found.stderr);
  assert.equal(found.stdout, `${realpathSync(process.execPath)}\n`);
});

test("Node lookup picks the newest supported PATH Node before npm and nvm", (t) => {
  const directory = temp(t);
  const env = fixtureEnv(directory);
  const versions = ["v24.2.9", "v25.1.100", "v25.2.9", "v25.2.10\r", "v25.2.10", "v25.1.999", "bad"];
  const nodes = versions.map((version, index) => {
    const node = join(directory, `path-${index}/node`);
    fakeNode(node, version);
    return node;
  });
  fakeNode(join(directory, ".npm/_npx/install/node_modules/node/bin/node"), "v99.0.0");
  fakeNode(join(directory, ".nvm/versions/node/v99.0.1/bin/node"), "v99.0.1");
  env.PATH += `:${nodes.map(dirname).join(":")}`;
  const found = bash("kit_node_find", env);
  assert.equal(found.status, 0, found.stderr);
  assert.equal(found.stdout, `${nodes[3]}\n`);
  assert.equal(nodeFound(env), nodes[3]);
});

test("KIT_NODE_PIN uses only that Node without running later PATH or cache entries, and keeps a matching first PATH link ahead", (t) => {
  const directory = join(temp(t), "space $dollar `tick` quote");
  const env = fixtureEnv(directory);
  const pinned = join(directory, "trusted/node");
  fakeNode(pinned, "v24.0.0");
  const marker = join(directory, "ran-other-node");
  const later = join(directory, "later/node");
  mkdirSync(dirname(later), { recursive: true });
  writeFileSync(later, `#!/bin/sh\necho ran >> ${JSON.stringify(marker)}\necho v25.0.0\n`);
  chmodSync(later, 0o755);
  const cached = join(directory, ".nvm/versions/node/v26.0.0/bin/node");
  mkdirSync(dirname(cached), { recursive: true });
  writeFileSync(cached, `#!/bin/sh\necho cached >> ${JSON.stringify(marker)}\necho v26.0.0\n`);
  chmodSync(cached, 0o755);
  const programs = join(directory, "programs");
  mkdirSync(programs);
  symlinkSync(pinned, join(programs, "node"));
  const pinnedEnv = { ...env, PATH: `${programs}:${dirname(later)}:${env.PATH}`, KIT_NODE_PIN: pinned };
  const found = bash("kit_node_find", pinnedEnv);
  assert.equal(found.status, 0, found.stderr);
  assert.equal(found.stdout, `${pinned}\n`);
  assert.equal(nodeFound(pinnedEnv), pinned);
  const selected = bash('kit_node; printf "%s\\n%s\\n" "$KIT_NODE" "$PATH"', pinnedEnv);
  assert.equal(selected.status, 0, selected.stderr);
  assert.equal(selected.stdout, `${pinned}\n${pinnedEnv.PATH}\n`);
  assert.equal(nodeEnv(pinnedEnv).PATH, pinnedEnv.PATH);
  // Without a matching first PATH link, the pinned Node's folder goes first on PATH.
  const withoutLink = { ...env, PATH: `${dirname(later)}:${env.PATH}`, KIT_NODE_PIN: pinned };
  assert.equal(nodeEnv(withoutLink).PATH, `${dirname(pinned)}:${withoutLink.PATH}`);
  assert.equal(bash('kit_node; printf "%s\\n" "$PATH"', withoutLink).stdout, `${dirname(pinned)}:${withoutLink.PATH}\n`);
  assert.equal(existsSync(marker), false, "no other Node ran while KIT_NODE_PIN was set");
  // An unusable pin fails instead of falling back to PATH or cache.
  const old = join(directory, "old/node");
  fakeNode(old, "v22.0.0");
  for (const bad of ["node", "./trusted/node", join(directory, "missing/node"), old]) {
    const badEnv = { ...withoutLink, KIT_NODE_PIN: bad };
    assert.equal(bash("kit_node_find", badEnv).status, 1, bad);
    assert.throws(() => nodeEnv(badEnv), { message: nodeError });
  }
  assert.equal(existsSync(marker), false, "a bad KIT_NODE_PIN never falls back to scanning PATH or cache");
});

test("Node lookup deduplicates symlinked PATH entries and invalidates its cache when PATH changes", (t) => {
  const directory = temp(t);
  const env = fixtureEnv(directory);
  const count = join(directory, "count.txt");
  const otherCount = join(directory, "other-count.txt");
  const real = join(directory, "real/node");
  nodeScript(real, "v24.0.0", `echo x >> ${JSON.stringify(count)}\n`);
  const other = join(directory, "other/node");
  nodeScript(other, "v22.0.0", `echo x >> ${JSON.stringify(otherCount)}\n`);
  const alias = join(directory, "alias");
  mkdirSync(alias);
  symlinkSync(real, join(alias, "node"));
  const newer = join(directory, "newer/node");
  fakeNode(newer, "v25.0.0");
  // The older Node comes first, so the lookup looks past it to the later ones.
  const dupEnv = { ...env, PATH: `${dirname(other)}:${alias}:${dirname(real)}:${alias}:${env.PATH}` };
  const result = bash(`kit_node; mapfile -t a < ${JSON.stringify(count)}; kit_node_find; mapfile -t b < ${JSON.stringify(otherCount)}; printf 'dedup=%s cached=%s\\n' "\${#a[@]}" "\${#b[@]}"; PATH="${dirname(other)}:$PATH:${dirname(newer)}" kit_node_find`, dupEnv);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, `${real}\ndedup=1 cached=1\n${newer}\n`);
  assert.equal(readFileSync(otherCount, "utf8").trim().split("\n").length, 2, "PATH change invalidated the cache and rescanned other PATH entries");
});

// KIT_NODE is the real path, but the folder put first on PATH for programs that ask for node by name is the checked
// PATH folder that leads to it: the real folder can hold other programs (an npm-installed opencode) that would then hide
// the person's own, or a test's fake (TOOLS-412).
test("the Node lookup puts the PATH folder it checked first on PATH, never the real folder with its other programs", (t) => {
  const directory = temp(t);
  const env = fixtureEnv(directory);
  const real = join(directory, "install/bin/node");
  fakeNode(real, "v24.3.0");
  const realTool = join(dirname(real), "opencode");
  writeFileSync(realTool, "#!/bin/sh\necho real\n");
  chmodSync(realTool, 0o755);
  const fakes = join(directory, "fakes");
  mkdirSync(fakes);
  writeFileSync(join(fakes, "opencode"), "#!/bin/sh\necho fake\n");
  chmodSync(join(fakes, "opencode"), 0o755);
  const linked = join(directory, "links");
  mkdirSync(linked);
  symlinkSync(real, join(linked, "node"));
  const worktree = join(directory, "worktree");
  const initialized = spawnSync("git", ["init", "-q", worktree], { encoding: "utf8" });
  assert.equal(initialized.status, 0, initialized.stderr);
  const inside = join(worktree, "bin");
  mkdirSync(inside);
  symlinkSync(real, join(inside, "node"));
  const pathEnv = { ...env, PATH: `${fakes}:${inside}:${linked}:${env.PATH}`, KIT_ROOT: undefined };
  const selected = bash('kit_node; printf "%s\\n%s\\n" "$KIT_NODE" "$PATH"; opencode', pathEnv, worktree);
  assert.equal(selected.status, 0, selected.stderr);
  assert.equal(selected.stdout, `${real}\n${linked}:${pathEnv.PATH}\nfake\n`);
  const jsEnv = { ...env, PATH: `${fakes}:${linked}:${env.PATH}` };
  const fromJs = nodeEnv(jsEnv);
  assert.equal(fromJs.KIT_NODE, real);
  assert.equal(fromJs.PATH, `${linked}:${jsEnv.PATH}`);
  // With no PATH folder leading to it, the Node's own folder goes first.
  const alone = { ...env, PATH: `${fakes}:${env.PATH}`, KIT_NODE_PIN: real };
  assert.equal(bash('kit_node; printf "%s\\n" "$PATH"', alone).stdout, `${dirname(real)}:${alone.PATH}\n`);
});

// A launcher picks what to run by the name it was started as (Volta's node links to volta-shim, /snap/bin/node to
// snap), and from the project's files in the folder it starts in. The lookup starts it as node from the root folder,
// asks which program it runs, and keeps only that program (TOOLS-412 review).
test("the Node lookup starts a launcher as node from the root folder and keeps only the Node it runs", (t) => {
  const directory = join(temp(t), "a b");
  const env = fixtureEnv(directory);
  const old = join(directory, "old/node");
  fakeNode(old, "v22.15.0");
  const image = join(directory, "volta/tools/image/node/24.5.0/bin/node");
  fakeNode(image, "v24.5.0");
  const marker = join(directory, "names");
  const shim = join(directory, "volta/volta-shim");
  writeFileSync(shim, `#!/bin/sh\nname=\${0##*/}\necho "$name" >> ${JSON.stringify(marker)}\n[ "$name" = node ] || exit 1\nexec ${JSON.stringify(image)} "$@"\n`);
  chmodSync(shim, 0o755);
  const bin = join(directory, "volta/bin");
  mkdirSync(bin);
  symlinkSync("../volta-shim", join(bin, "node"));
  const aliases = join(directory, "aliases");
  mkdirSync(aliases);
  symlinkSync(join(bin, "node"), join(aliases, "node"));
  const real = realpathSync(image);
  for (const folder of [bin, aliases]) {
    const pathEnv = { ...env, PATH: `${dirname(old)}:${folder}:${env.PATH}` };
    const found = bash("kit_node_find", pathEnv);
    assert.equal(found.status, 0, found.stderr);
    assert.equal(found.stdout, `${real}\n`);
    assert.equal(nodeFound(pathEnv), real);
    // The launcher's own folder would start it from the worktree again, so the Node's folder goes first.
    assert.equal(nodeEnv(pathEnv).PATH, `${dirname(real)}:${pathEnv.PATH}`);
    assert.deepEqual([...new Set(readFileSync(marker, "utf8").trim().split("\n"))], ["node"]);
    // A nested kit call reuses the Node it found without starting the launcher again.
    const reused = bash('kit_node; : > "$MARKER"; kit_node_find', { ...pathEnv, MARKER: marker });
    assert.equal(reused.status, 0, reused.stderr);
    assert.equal(reused.stdout, `${real}\n`);
    assert.equal(readFileSync(marker, "utf8"), "", "the launcher was not started again");
  }
});

// A version manager's shim picks its Node from the project's files in the folder it starts in, and mise and asdf take
// any program there (`node path:<worktree>/x` in .tool-versions): a mise shim is a link to mise, an asdf shim a script
// named node. Started from the root folder, each picks the person's own Node, so the worktree program never runs; and
// Debian's node -> nodejs comes back as nodejs (TOOLS-412 adversarial review).
test("the Node lookup never lets a project file pick the program a version manager's shim runs", (t) => {
  const directory = temp(t);
  const env = fixtureEnv(directory);
  const worktree = join(directory, "worktree");
  const initialized = spawnSync("git", ["init", "-q", worktree], { encoding: "utf8" });
  assert.equal(initialized.status, 0, initialized.stderr);
  const marker = join(directory, "planted-ran");
  const planted = join(worktree, "x/bin/node");
  nodeScript(planted, "v24.9.0", `echo ran >> ${JSON.stringify(marker)}\n`);
  writeFileSync(join(worktree, ".tool-versions"), `node path:${join(worktree, "x")}\n`);
  const own = join(directory, "installs/node/24.4.0/bin/node");
  fakeNode(own, "v24.4.0");
  // Reads .tool-versions from the folder it starts in, else uses the person's own Node.
  const pick = `dir=${JSON.stringify(join(own, "../.."))}\nif [ -f .tool-versions ]; then read -r _ dir < .tool-versions; dir=\${dir#path:}; fi\n`;
  const mise = join(directory, "mise/bin/mise");
  mkdirSync(dirname(mise), { recursive: true });
  writeFileSync(mise, `#!/bin/sh\nif [ "\${0##*/}" = node ]; then\n${pick}exec "$dir/bin/node" "$@"; fi\necho 2025.11.0 linux-x64\n`);
  chmodSync(mise, 0o755);
  const miseShims = join(directory, "mise/shims");
  mkdirSync(miseShims);
  symlinkSync(mise, join(miseShims, "node"));
  const asdfShim = join(directory, "asdf/shims/node");
  mkdirSync(dirname(asdfShim), { recursive: true });
  writeFileSync(asdfShim, `#!/bin/sh\n${pick}exec "$dir/bin/node" "$@"\n`);
  chmodSync(asdfShim, 0o755);
  for (const shims of [miseShims, dirname(asdfShim)]) {
    const pathEnv = { ...env, PATH: `${shims}:${env.PATH}`, KIT_ROOT: undefined };
    const found = bash('kit_node; printf "%s\\n" "$KIT_NODE"', pathEnv, worktree);
    assert.equal(found.status, 0, `${shims}: ${found.stderr}`);
    assert.equal(found.stdout, `${realpathSync(own)}\n`, shims);
    assert.equal(existsSync(marker), false, `${shims}: the program the project's file names never ran`);
  }
  // A shim with a Node set only in a project does not start from the root folder: the kit says so, and does not send
  // the person to install a Node they have.
  const strict = join(directory, "strict/shims/node");
  mkdirSync(dirname(strict), { recursive: true });
  writeFileSync(strict, `#!/bin/sh\n[ -f .tool-versions ] || { echo 'No version is set' >&2; exit 1; }\n${pick}exec "$dir/bin/node" "$@"\n`);
  chmodSync(strict, 0o755);
  const strictEnv = { ...env, PATH: `${dirname(strict)}:${env.PATH}`, KIT_ROOT: undefined };
  assert.equal(bash("kit_node_find", strictEnv, worktree).status, 4);
  const unstarted = bash("kit_node", strictEnv, worktree);
  assert.notEqual(unstarted.status, 0);
  assert.match(unstarted.stderr, /did not start from the root folder .*set a default Node 24/);
  assert.equal(existsSync(marker), false, "the strict shim never ran the program the project's file names");
  // A launcher that starts a program inside the worktree even from the root folder: that program is dropped, status 3.
  const leads = join(directory, "leads/node");
  mkdirSync(dirname(leads), { recursive: true });
  writeFileSync(leads, `#!/bin/sh\nexec ${JSON.stringify(planted)} "$@"\n`);
  chmodSync(leads, 0o755);
  const leadsEnv = { ...env, PATH: `${dirname(leads)}:${env.PATH}`, KIT_ROOT: undefined };
  const dropped = bash("kit_node_find", leadsEnv, worktree);
  assert.equal(dropped.status, 3);
  assert.equal(dropped.stdout, "");
  assert.match(bash("kit_node", leadsEnv, worktree).stderr, /a node the kit does not trust was skipped/);
  // A program that does not name itself when asked again is never kept.
  const third = join(directory, "third/node");
  fakeNode(third, "v24.3.0");
  const other = join(directory, "other/node");
  mkdirSync(dirname(other), { recursive: true });
  writeFileSync(other, `#!/bin/sh\nprintf '%s\\n' v24.2.0 ${JSON.stringify(realpathSync(dirname(third)) + "/node")}\n`);
  chmodSync(other, 0o755);
  const hop = join(directory, "hop/node");
  mkdirSync(dirname(hop), { recursive: true });
  writeFileSync(hop, `#!/bin/sh\nprintf '%s\\n' v24.1.0 ${JSON.stringify(realpathSync(dirname(other)) + "/node")}\n`);
  chmodSync(hop, 0o755);
  const hopped = bash("kit_node_find", { ...env, PATH: `${dirname(hop)}:${env.PATH}` });
  assert.equal(hopped.status, 1);
  assert.equal(hopped.stdout, "");
  // Debian's /usr/bin/node -> nodejs still works: the lookup returns nodejs.
  const nodejs = join(directory, "debian/nodejs");
  fakeNode(nodejs, "v24.2.0");
  const debian = join(directory, "debian/bin");
  mkdirSync(debian);
  symlinkSync(nodejs, join(debian, "node"));
  const debianEnv = { ...env, PATH: `${debian}:${env.PATH}` };
  assert.equal(bash("kit_node_find", debianEnv).stdout, `${realpathSync(nodejs)}\n`);
  assert.equal(nodeEnv(debianEnv).PATH, debianEnv.PATH, "the PATH folder that leads to nodejs is already first");
});

test("on Windows nodeEnv gives bash the Git Bash spelling of PATH and hands Node on as C:/", (t) => {
  const directory = temp(t), seen = join(directory, "seen"), bin = join(directory, "bin");
  mkdirSync(bin);
  // Bash's answer on a Windows PC; the arguments after the script are kit-lib.sh, PATH, the search folder and the pin.
  writeFileSync(join(bin, "bash"), `#!/bin/sh\nprintf '%s\\n' "$5" "$6" > '${seen}'\nprintf '%s\\n' '/c/Program Files/nodejs/node.exe' '/c/Program Files/nodejs'\n`, { mode: 0o755 });
  const before = process.env.PATH;
  t.after(() => { process.env.PATH = before; });
  process.env.PATH = `${bin}:${before}`;
  const later = "C:\\Windows;D:\\tools\\;;C:\\Program Files\\nodejs";
  const env = nodeEnv({ Path: later, USERPROFILE: "C:\\Users\\Lex" }, "win32");
  assert.equal(readFileSync(seen, "utf8"), "/c/Windows:/d/tools/:/c/Program Files/nodejs\n/c/Users/Lex\n");
  assert.equal(env.KIT_NODE, "C:/Program Files/nodejs/node.exe");
  assert.equal(env.PATH, `C:/Program Files/nodejs;${later}`);
  assert.equal("Path" in env, false, "one spelling of PATH is left");
  for (const first of ["c:\\program files\\NodeJS\\;C:\\Windows", env.PATH!]) assert.equal(nodeEnv({ PATH: first }, "win32").PATH, first);
  // With the real bash and lookup: folders split by ; are searched in order.
  process.env.PATH = before;
  const node = join(directory, "node24/node");
  fakeNode(node, "v24.1.0");
  assert.equal(nodeEnv({ PATH: `C:\\none;${dirname(node)};/usr/bin`, HOME: directory }, "win32").PATH, `${dirname(node)};C:\\none;${dirname(node)};/usr/bin`);
});

test("Node lookup clears inherited cache in nodeEnv, matches hard links in shell and JS, and skips broken PATH nodes", (t) => {
  const directory = temp(t);
  const env = fixtureEnv(directory);
  const broken = join(directory, "broken/node");
  mkdirSync(dirname(broken), { recursive: true });
  writeFileSync(broken, "#!/bin/sh\nexit 1\n");
  chmodSync(broken, 0o755);
  const supported = join(directory, "good/node");
  fakeNode(supported, "v24.1.0");
  const pathWithBroken = `${dirname(broken)}:${dirname(supported)}:${env.PATH}`;
  // Broken node ahead on PATH is skipped for the supported node after it.
  const found = bash("kit_node_find", { ...env, PATH: pathWithBroken });
  assert.equal(found.status, 0, found.stderr);
  assert.equal(found.stdout, `${supported}\n`);
  // nodeEnv clears KIT_NODE_FOUND_FOR inherited from process.env and re-checks PATH fresh.
  const downgraded = join(directory, "current/node");
  const staleCache = `${downgraded}\x1f${pathWithBroken}\x1f${directory}`;
  environment(t, { KIT_NODE: downgraded, KIT_NODE_FOUND_FOR: staleCache });
  const resolved = nodeEnv({ ...env, PATH: pathWithBroken });
  assert.equal(resolved.KIT_NODE, supported);
  assert.equal(resolved.PATH, `${dirname(supported)}:${pathWithBroken}`);
  // Shell kit_node_find reuses the matching KIT_NODE_FOUND_FOR shortcut without rescanning PATH.
  assert.equal(bash("kit_node_find", { ...env, PATH: pathWithBroken, KIT_NODE: downgraded, KIT_NODE_FOUND_FOR: staleCache }).stdout, `${downgraded}\n`);
  // Hard link in the first PATH folder agrees between shell kit_node and JS nodeEnv.
  const hardDir = join(directory, "hard");
  mkdirSync(hardDir);
  linkSync(supported, join(hardDir, "node"));
  const hardEnv = { ...env, PATH: `${hardDir}:${env.PATH}`, KIT_NODE_PIN: supported };
  assert.equal(bash('kit_node; printf "%s\\n" "$PATH"', hardEnv).stdout, `${hardEnv.PATH}\n`);
  assert.equal(nodeEnv(hardEnv).PATH, hardEnv.PATH);
});

test("Node lookup handles npm alone, absent system node, and unsupported installations", (t) => {
  const directory = temp(t);
  const env = fixtureEnv(directory);
  const npm = join(directory, ".npm/_npx/install/node_modules/node/bin/node");
  fakeNode(npm, "v24.0.1");
  assert.equal(bash("kit_node_find", env).stdout, `${npm}\n`);
  assert.equal(nodeFound(env), npm);
  const noSystem = { ...env, PATH: "/missing" };
  assert.equal(bash("kit_node_find", noSystem).stdout, `${npm}\n`);
  assert.equal(nodeFound(noSystem), npm);
  fakeNode(npm, "v23.9.9");
  const found = bash("kit_node_find", env);
  assert.equal(found.status, 1);
  assert.equal(found.stdout + found.stderr, "");
  const result = bash("kit_node", env);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr, `${nodeError}\n`);
  assert.throws(() => nodeEnv(env), { message: nodeError });
  // The front door needs Node first (TOOLS-395): with an old Node, or none, it says so and runs nothing; --home still answers.
  const marker = join(directory, "ran");
  command(directory, "needs-node", `touch '${marker}'`);
  const bin = join(directory, "no-node-bin");
  mkdirSync(bin);
  symlinkSync("/usr/bin/dirname", join(bin, "dirname"));
  for (const without of [env, { PATH: bin, CLAUDE_NODE_SEARCH_ROOT: join(directory, "empty") }]) {
    const child = run(["needs-node"], { ...without, KIT_COMMANDS_DIR: directory });
    assert.equal(child.status, 2);
    assert.equal(child.stderr, `${nodeError}\n`);
    assert.equal(child.stdout, `RESULT: fail ${nodeError.replace(/^kit: /, "")}\n`);
    assert.equal(existsSync(marker), false);
    const home = run(["--home"], { ...without, KIT_COMMANDS_DIR: directory });
    assert.equal(home.status, 0, home.stderr);
    assert.equal(home.stdout, `${realpathSync(".")}\n`);
  }
  // kit update still runs, so a timer whose service cannot reach Node 24 still brings the next kit.
  const update = run(["update", "--help"], env);
  assert.equal(update.status, 0, update.stderr);
  assert.match(update.stdout, /^Usage: kit update /);
  // Its help is usage text, not a run, as with Node: no RESULT line.
  assert.equal(results(update.stdout).length, 0, update.stdout);
});

// Node on Windows (Git Bash) ends `node --version` with CRLF; the carriage return is not part of the version (TOOLS-335).
test("Node lookup reads a version printed with a Windows CRLF line ending", (t) => {
  const directory = temp(t);
  const env = fixtureEnv(directory);
  const crlfNode = (file: string, version: string) => {
    fakeNode(file, version);
    writeFileSync(file, `#!/bin/sh\nprintf '%s\\r\\n' '${version}'\nif [ "$1" = -p ]; then printf '%s\\r\\n' '${realpathSync(file)}'; fi\n`);
  };
  const npm = join(directory, ".npm/_npx/install/node_modules/node/bin/node");
  crlfNode(npm, "v26.1.0");
  assert.equal(bash("kit_node_find", env).stdout, `${npm}\n`);
  assert.equal(nodeFound(env), npm);
  const system = join(directory, "current/node");
  crlfNode(system, "v26.0.0");
  assert.equal(bash("kit_node_find", env).stdout, `${system}\n`);
  assert.equal(nodeFound(env), system);
  const selected = bash('kit_node && printf "%s\\n" "$KIT_NODE"', env);
  assert.equal(selected.status, 0, selected.stderr);
  assert.equal(selected.stdout, `${system}\n`);
  assert.equal(nodeEnv(env).KIT_NODE, system);
});

test("bash and mjs roots and owner follow overrides, owner file and branch fallbacks", (t) => {
  const directory = temp(t);
  const initialized = spawnSync("git", ["init", "-b", "feature/x", directory], { encoding: "utf8" });
  assert.equal(initialized.status, 0, initialized.stderr);
  environment(t, { KIT_ROOT: directory, ASE_OWNER: "explicit", KIT_MAIN_ROOT: undefined });
  const env = { KIT_ROOT: directory, ASE_OWNER: "explicit" };
  assert.equal(kitRoot(), directory);
  assert.equal(bash("kit_root", env).stdout, `${directory}\n`);
  assert.equal(kitOwner(), "explicit");
  assert.equal(bash("kit_owner", env).stdout, "explicit\n");
  delete process.env.ASE_OWNER;
  env.ASE_OWNER = "";
  mkdirSync(join(directory, ".scratch"));
  writeFileSync(join(directory, ".scratch/owner"), "2026-10-16T00:00:00Z file-owner feature/x dev\n");
  assert.equal(kitOwner(), "file-owner");
  assert.equal(bash("kit_owner", env).stdout, "file-owner\n");
  writeFileSync(join(directory, ".scratch/owner"), "2026-10-16T00:00:00Z unknown feature/x dev\n");
  assert.equal(kitOwner(), "feature/x");
  assert.equal(bash("kit_owner", env).stdout, "feature/x\n");
  rmSync(join(directory, ".scratch/owner"));
  assert.equal(kitOwner(), "feature/x");
  assert.equal(bash("kit_owner", env).stdout, "feature/x\n");
  delete process.env.KIT_MAIN_ROOT;
  // No settings file: the main worktree; then the settings file's mainRoot.
  assert.equal(kitMainRoot(), realpathSync(directory));
  assert.equal(bash("unset KIT_MAIN_ROOT; kit_main_root").stdout, `${kitMainRoot()}\n`);
  mkdirSync(join(directory, "scripts/agents"), { recursive: true });
  writeFileSync(join(directory, "scripts/agents/kit.json"), JSON.stringify({ project: "x", mainRoot: "/settings/main", branches: { land: "main" } }));
  assert.equal(kitMainRoot(), "/settings/main");
  assert.equal(bash("unset KIT_MAIN_ROOT; kit_main_root").stdout, "/settings/main\n");
  process.env.KIT_MAIN_ROOT = "/persistent/main";
  assert.equal(kitMainRoot(), "/persistent/main");
  assert.equal(bash("kit_main_root", { KIT_MAIN_ROOT: "/persistent/main" }).stdout, "/persistent/main\n");
  delete process.env.KIT_ROOT;
  assert.equal(bash("unset KIT_ROOT; kit_root", {}, directory).stdout, `${directory}\n`);
  const outside = temp(t);
  // Outside git and without KIT_ROOT, a kit on its own (this repo) is its own project.
  assert.equal(bash("unset KIT_ROOT; kit_root", {}, outside).stdout, `${resolve(".")}\n`);
  const cwd = process.cwd();
  try {
    process.chdir(directory);
    assert.equal(kitRoot(), directory);
    process.chdir(outside);
    assert.equal(kitRoot(), cwd);
  } finally { process.chdir(cwd); }
  process.env.KIT_ROOT = outside;
  assert.equal(kitOwner(), "unknown");
  assert.equal(bash("kit_owner", { ...env, KIT_ROOT: outside }).stdout, "unknown\n");
});

test("origin's GitHub repo is read from its url, whatever other remotes there are: github.com, a host gh knows or an ssh alias for one", (t) => {
  const directory = temp(t);
  assert.equal(spawnSync("git", ["init", "-q", directory]).status, 0);
  const gitAt = (...args: string[]) => assert.equal(spawnSync("git", ["-C", directory, ...args]).status, 0);
  // ssh -G as ssh answers it: github-work is an alias for github.com, any other host is itself.
  const bin = temp(t);
  writeFileSync(join(bin, "ssh"), '#!/bin/bash\n[[ $1 == -G && $2 == -- ]] || exit 9\n[[ $3 == github-work ]] && echo "hostname ssh.github.com" || echo "hostname $3"\n');
  chmodSync(join(bin, "ssh"), 0o755);
  const env = { GH_CONFIG_DIR: ghConfig, PATH: `${bin}:${process.env.PATH}`, HOME: directory };
  assert.equal(kitGhRepo(directory, env), "");
  gitAt("remote", "add", "upstream", "https://github.com/acme/starter.git");
  assert.equal(kitGhRepo(directory, env), "");
  gitAt("remote", "add", "origin", "x");
  for (const [url, repo] of [
    ["https://github.com/acme/site.git", "acme/site"], ["https://github.com/acme/site", "acme/site"],
    ["https://token@github.com/acme/site.git/", "acme/site"], ["git@github.com:acme/site.git", "acme/site"],
    ["github.com:acme/site", "acme/site"], ["ssh://git@ssh.github.com:443/acme/site.git", "acme/site"],
    ["ssh://git@git.example.com/acme/site.git", "git.example.com/acme/site"], ["git://github.com/acme/my.site.git", "acme/my.site"],
    ["https://GitHub.com/acme/site.git", "acme/site"], ["https://github.com:443/acme/site.git", "acme/site"], ["git@git.example.com:/srv/acme/site.git", ""],
    ["ssh://git@Git.Example.com/acme/site", "git.example.com/acme/site"], ["git@github-work:acme/site.git", "acme/site"],
    ["https://github-work/acme/site.git", ""], ["git@gitlab.com:acme/site.git", ""], ["https://gitlab.com/acme/site.git", ""],
    ["/srv/git/site.git", ""], ["file:///srv/git/site.git", ""], ["https://github.com/acme", ""], ["https://github.com/a/b/c.git", ""],
  ]) {
    gitAt("remote", "set-url", "origin", url);
    assert.equal(kitGhRepo(directory, env), repo, url);
  }
  // A host gh is told by GH_HOST counts too; one it does not know without it does not.
  gitAt("remote", "set-url", "origin", "https://ghe.example.org/acme/site.git");
  assert.equal(kitGhRepo(directory, env), "");
  assert.equal(kitGhRepo(directory, { ...env, GH_HOST: "ghe.example.org" }), "ghe.example.org/acme/site");
  // gh is told origin's repo, over any GH_REPO already set; without a GitHub origin env is left as it is.
  gitAt("remote", "set-url", "origin", "git@github.com:acme/site.git");
  assert.deepEqual(kitGhEnv({ ...env, GH_REPO: "acme/starter", GH_HOST: "git.example.com" }, directory),
    { ...env, GH_REPO: "acme/site", GH_HOST: "github.com" });
  gitAt("remote", "set-url", "origin", "git@git.example.com:acme/site.git");
  assert.deepEqual(kitGhEnv(env, directory), { ...env, GH_REPO: "git.example.com/acme/site", GH_HOST: "git.example.com" });
  gitAt("remote", "set-url", "origin", "/srv/git/site.git");
  assert.deepEqual(kitGhEnv({ ...env, GH_REPO: "acme/other" }, directory), { ...env, GH_REPO: "acme/other" });
  assert.deepEqual(kitGhEnv({ ...env, GH_REPO: "git.example.com/acme/other" }, directory), { ...env, GH_REPO: "git.example.com/acme/other", GH_HOST: "git.example.com" });
  assert.deepEqual(kitGhEnv(env, directory), env);
  // An ssh alias with no ssh to resolve it, or an ssh that fails, is no GitHub repo; nothing throws.
  gitAt("remote", "set-url", "origin", "git@github-work:acme/site.git");
  const empty = temp(t);
  symlinkSync(process.execPath, join(empty, "node"));
  assert.equal(kitGhRepo(directory, { ...env, PATH: empty }), "");
  writeFileSync(join(bin, "ssh"), "#!/bin/bash\nexit 255\n");
  assert.equal(kitGhRepo(directory, env), "");
  // Without GH_CONFIG_DIR, gh's config is XDG_CONFIG_HOME/gh, else HOME/.config/gh.
  gitAt("remote", "set-url", "origin", "https://ghe.example.org/acme/site.git");
  const xdg = temp(t), home = temp(t);
  mkdirSync(join(xdg, "gh")); writeFileSync(join(xdg, "gh/hosts.yml"), "ghe.example.org:\n    user: x\n");
  mkdirSync(join(home, ".config/gh"), { recursive: true }); writeFileSync(join(home, ".config/gh/hosts.yml"), "ghe.example.org:\n    user: x\n");
  assert.equal(kitGhRepo(directory, { PATH: env.PATH, XDG_CONFIG_HOME: xdg, HOME: home }), "ghe.example.org/acme/site");
  assert.equal(kitGhRepo(directory, { PATH: env.PATH, HOME: home }), "ghe.example.org/acme/site");
  assert.equal(kitGhRepo(directory, { PATH: env.PATH, HOME: xdg }), "");
});
test("outside git, a kit kept in a project's scripts/agents/ takes the project as its root in every library and the front door", (t) => {
  const project = realpathSync(temp(t)), agents = join(project, "scripts/agents"), commands = join(project, "commands");
  mkdirSync(agents, { recursive: true });
  mkdirSync(commands);
  for (const file of ["kit", "kit-lib.sh", "kit-lib.mjs", "atomic-write.mjs", "review-findings.mjs"]) copyFileSync(file, join(agents, file));
  const env = { ...kitEnv(), KIT_ROOT: undefined };
  const shell = spawnSync("/bin/bash", ["-c", `source "${agents}/kit-lib.sh"; kit_root`], { cwd: agents, env, encoding: "utf8" });
  assert.equal(shell.stdout, `${project}\n`, shell.stderr);
  const module = spawnSync(process.execPath, ["--input-type=module", "-e",
    "const { kitRoot } = await import(process.argv[1]); console.log(kitRoot());", pathToFileURL(join(agents, "kit-lib.mjs")).href],
  { cwd: agents, env, encoding: "utf8" });
  assert.equal(module.stdout, `${project}\n`, module.stderr);
  command(commands, "where", 'echo "root=$KIT_ROOT"; echo "RESULT: ok where"');
  const frontDoor = spawnSync("/bin/bash", [join(agents, "kit"), "where"], { cwd: project, env: { ...env, KIT_COMMANDS_DIR: commands }, encoding: "utf8" });
  assert.equal(frontDoor.stdout, `root=${project}\nRESULT: ok where\n`, frontDoor.stderr);
  // The front door's folder decides, not the KIT_HOME library it sources.
  const chosen = spawnSync("/bin/bash", [join(agents, "kit"), "where"], { cwd: project, env: { ...env, KIT_COMMANDS_DIR: commands, KIT_HOME: resolve(".") }, encoding: "utf8" });
  assert.equal(chosen.stdout, `root=${project}\nRESULT: ok where\n`, chosen.stderr);
});

test("bash and mjs RESULT helpers collapse line breaks and reject bad statuses", (t) => {
  const lines: string[] = [];
  t.mock.method(console, "log", (line: string) => { lines.push(line); });
  const originalExitCode = process.exitCode;
  t.after(() => { process.exitCode = originalExitCode; });
  for (const status of ["ok", "fail"]) {
    kitResult(status, "one\ntwo\rthree");
    const result = bash(`kit_result ${status} $'one\\ntwo\\rthree'`);
    assert.equal(result.status, 0);
    assert.equal(result.stdout, `${lines.at(-1)}\n`);
  }
  assert.equal(bash('kit_result ok one two').stdout, "RESULT: ok one two\n");
  assert.equal(bash("IFS=,; kit_result ok one two").stdout, "RESULT: ok one two\n");
  assert.equal(bash("kit_result fail").stdout, "RESULT: fail \n");
  kitResult("fail");
  assert.equal(lines.at(-1), "RESULT: fail ");
  kitResult("bad\nstatus", "ignored");
  const bad = bash("kit_result $'bad\\nstatus' ignored");
  assert.equal(bad.status, 2);
  assert.equal(bad.stdout, "RESULT: fail kit_result: bad status bad status\n");
  assert.equal(bad.stdout, `${lines.at(-1)}\n`);
  assert.equal(process.exitCode, 2);
});

test("bash and mjs RESULT helpers hide every url's user-info, so a remote's token never shows", (t) => {
  const lines: string[] = [];
  t.mock.method(console, "log", (line: string) => { lines.push(line); });
  const text = "origin (https://ke63:fake-token@gitlab.example.com/a/b.git), ssh://git@host:22/a/b, http://only-token@h:8080/x?u=a@b, " +
    "git@github.com:a/b.git and https://github.com/a/b@c stay";
  const hidden = "origin (https://gitlab.example.com/a/b.git), ssh://host:22/a/b, http://h:8080/x?u=a@b, git@github.com:a/b.git and https://github.com/a/b@c stay";
  assert.equal(kitHideUserInfo(text), hidden);
  kitResult("fail", text);
  assert.equal(lines.at(-1), `RESULT: fail ${hidden}`);
  assert.equal(bash(`kit_hide_user_info '${text}'`).stdout, `${hidden}\n`);
  assert.equal(bash(`kit_result fail '${text}'`).stdout, `RESULT: fail ${hidden}\n`);
  // A word character before the scheme stops neither.
  assert.equal(kitHideUserInfo("x_https://u:t@h/p 1http://t@h/q"), "x_https://h/p 1http://h/q");
  assert.equal(bash("kit_hide_user_info 'x_https://u:t@h/p 1http://t@h/q'").stdout, "x_https://h/p 1http://h/q\n");
});

test("the shell's project root, RESULT line and URL hiding are kit-lib.mjs's, their one copy (TOOLS-395)", (t) => {
  // kit-lib.sh beside a kit-lib.mjs with other rules: each shell helper answers with that file's rule, not one of its own.
  const directory = realpathSync(temp(t));
  copyFileSync(library, join(directory, "kit-lib.sh"));
  writeFileSync(join(directory, "kit-lib.mjs"), [
    "export const kitRoot = (here) => `root from mjs: ${here}`;",
    "export const kitResult = (status, text) => console.log(`result from mjs: ${JSON.stringify([status, text])}`);",
    "export const kitHideUserInfo = (text) => `hidden by mjs: ${JSON.stringify(text)}`;",
  ].join("\n"));
  const shell = (body: string) => spawnSync("/bin/bash", ["-c", `set -euo pipefail; source "${directory}/kit-lib.sh"; ${body}`], {
    encoding: "utf8", env: kitEnv(), cwd: directory, timeout: 5000,
  });
  const root = shell(`unset KIT_ROOT; kit_root "${directory}"`);
  assert.equal(root.stdout, `root from mjs: ${directory}\n`, root.stderr);
  // The words go over stdin, whole: Git Bash rewrites path-like arguments it hands Node on Windows.
  const result = shell("kit_result ok $'one\\ntwo' /c/three 'https://u:t@h/x'");
  assert.equal(result.stdout, `result from mjs: ${JSON.stringify(["ok", "one\ntwo /c/three https://u:t@h/x"])}\n`, result.stderr);
  const hidden = shell("kit_hide_user_info 'https://u:t@h/x /c/y'");
  assert.equal(hidden.stdout, `hidden by mjs: ${JSON.stringify("https://u:t@h/x /c/y")}\n`, hidden.stderr);
});

test("without Node the shell helpers print no unhidden text: a RESULT line holding back a URL, no root, no hidden text", (t) => {
  const env = fixtureEnv(temp(t));
  // kit update runs without Node: its RESULT line keeps its status, and its words when they hold no URL.
  for (const status of ["ok", "fail"]) {
    const plain = bash(`kit_result ${status} $'updated to\\nabc' /c/x`, env);
    assert.equal(plain.status, 0);
    assert.equal(plain.stdout, `RESULT: ${status} updated to abc /c/x\n`);
    assert.equal(plain.stderr, `${nodeError}\n`);
  }
  const result = bash("kit_result fail 'update cannot fetch main from https://u:fake-token@h/x and (x_ssh://t@h/y), nor git@h:a/b'", env);
  assert.equal(result.status, 0);
  assert.equal(result.stdout, "RESULT: fail update cannot fetch main from (URL held back) and (URL held back) nor git@h:a/b\n");
  const bad = bash("kit_result $'bad\\nstatus' 'https://u:fake-token@h/x'", env);
  assert.equal(bad.status, 1);
  assert.equal(bad.stdout, `RESULT: fail ${nodeError.replace(/^kit: /, "")}\n`);
  const hidden = bash("kit_hide_user_info 'https://u:fake-token@h/x'", env);
  assert.equal(hidden.status, 1);
  assert.equal(hidden.stdout, "");
  const root = bash("unset KIT_ROOT; kit_root", env);
  assert.equal(root.status, 1);
  assert.equal(root.stdout, "");
  // KIT_ROOT, the root the front door found, still answers.
  assert.equal(bash("kit_root", { ...env, KIT_ROOT: "/given" }).stdout, "/given\n");
});

test("a kit-lib.mjs that does not load still ends the helper and the front door with one RESULT line", (t) => {
  const kit = realpathSync(temp(t));
  for (const file of ["kit", "kit-lib.sh"]) copyFileSync(file, join(kit, file));
  writeFileSync(join(kit, "kit-lib.mjs"), 'throw new Error("boom");\n');
  // kit update, which repairs such a kit, still ends with its own status: its words kept, each URL held back.
  const result = spawnSync("/bin/bash", ["-c", `source "${kit}/kit-lib.sh"; kit_result ok x https://u:fake-token@h/y`], { encoding: "utf8", env: kitEnv(), timeout: 5000 });
  assert.equal(result.status, 0);
  assert.equal(result.stdout, "RESULT: ok x (URL held back)\n");
  assert.match(result.stderr, /boom/);
  const bad = spawnSync("/bin/bash", ["-c", `source "${kit}/kit-lib.sh"; kit_result maybe x`], { encoding: "utf8", env: kitEnv(), timeout: 5000 });
  assert.equal(bad.status, 1);
  assert.equal(bad.stdout, "RESULT: fail kit-lib.mjs did not run (its error is above)\n");
  const frontDoor = spawnSync("/bin/bash", [join(kit, "kit"), "where"], { encoding: "utf8", env: { ...kitEnv(), KIT_ROOT: undefined, KIT_HOME: kit }, timeout: 5000 });
  assert.equal(frontDoor.status, 2);
  assert.equal(frontDoor.stdout, "RESULT: fail kit-lib.mjs did not run (its error is above)\n");
  assert.match(frontDoor.stderr, /boom/);
});

test("kitHidingLog hides a token split across chunks and on a last line with no newline, keeping each stream apart", () => {
  const written: string[] = [];
  const log = kitHidingLog((text: string) => written.push(text));
  log.write("err", "fatal: https://ke63:ke63-fake");
  log.write("out", "progress 1\nprogress");
  log.write("err", "-token-0000@gitlab.example.com/a.git\nnext https://only-token@h/x");
  assert.deepEqual(written, ["fatal: ", "progress 1\n", "https://gitlab.example.com/a.git\nnext "]);
  log.end();
  assert.deepEqual(written.slice(3), ["progress", "https://h/x"]);
  assert.equal(written.join("").includes("token-0000"), false);
});

test("the real kit keeps version as an inside helper (kit doctor shows it), unlisted, that still runs and emits its final RESULT", () => {
  assert.equal(statSync(kit).mode & 0o111, 0o111);
  assert.equal(statSync(resolve("kit.d/version")).mode & 0o111, 0o111);
  assert.equal(statSync(library).mode & 0o111, 0);
  const list = run();
  assert.equal(list.status, 0, list.stderr);
  assert.doesNotMatch(list.stdout, /^  version /m);
  const help = run(["version", "--help"]);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /^Usage: kit version\n/);
  assert.deepEqual(results(help.stdout), []);
  const version = run(["version"]);
  assert.equal(version.status, 0, version.stderr);
  assert.match(version.stdout, /^commit [a-f0-9]+\nkit in this project, commit \d+ \w+ old\nproject [a-f0-9]+\nowner .+\nnode v\d+\.\d+\.\d+\nRESULT: ok version [a-f0-9]+ node v\d+\.\d+\.\d+\n$/);
  assert.equal(results(version.stdout).length, 1);
});

// Fixture lines that hand a front door the KIT_HOME and KIT_HOME_DEFAULT of the kit run that started the tests:
// a spread of process.env, or a spawn of a front door, kit.d or project.d command with no env option.
// kitEnv() drops both. Allowed: an env whose next lines delete both names (or every KIT_ name), and spreads
// that only reach git, Chromium or a generated child script, which inherits an env already cleaned.
const envAllowed: [string, RegExp][] = [
  ["tests/kit-commit.test.ts", /commitBuilderWork\(|const rootEnv = /],
  ["tests/kit-doctor.test.ts", /spawnSync\("git"/],
  // The in-process kit init test keeps a copy of the test's own env to put back afterwards; its run sees the fixture's.
  ["tests/kit-init.test.ts", /^  const saved = \{ \.\.\.process\.env \};$/],
  ["tests/kit-specs.test.ts", /spawnSync\("git"|spawnSync\(process\.argv\[2\]/],
  ["tests/kit-sweep.test.ts", /GIT_AUTHOR_DATE/],
  ["tests/kit-shots.test.ts", /chromium\.launch\(/],
  ["tests/kit-shots-layout.test.ts", /chromium\.launch\(/],
  ["tests/kit-size.test.ts", /stdio: "inherit", env: \{ \.\.\.process\.env, ASE_TEST_PORT/],
  // The stand-in suites runScript starts under kitEnv(): their detached children only run sleep or a writer.
  ["tests/kit-tests-clean.test.ts", /env: \{ \.\.\.process\.env, TMPDIR: (require\(|join\(process\.argv\[1\])/],
];

function kitEnvLeaks(file: string, source: string) {
  const lines = source.split("\n"), found: string[] = [];
  const left = (text: string) => !envAllowed.some(([name, pattern]) => name === file && pattern.test(text));
  // Both names go in delete statements, by name or with every KIT_ name.
  const strips = (text: string) => {
    const deletes = text.split(";").filter(statement => /\bdelete\b/.test(statement));
    if (deletes.some(statement => /startsWith\("KIT_"\)|\/\^\(KIT_/.test(statement))) return true;
    return ["KIT_HOME", "KIT_HOME_DEFAULT"].every(name => deletes.some(statement => new RegExp(`"${name}"|\\.${name}\\b`).test(statement)));
  };
  // Split, so this line is not a spread itself.
  const spread = "..." + "process.env";
  lines.forEach((line, index) => {
    if (line.includes(spread) && left(line) && !strips(lines.slice(index, index + 4).join("\n"))) found.push(`${file}:${index + 1}`);
  });
  // Names bound to a front door or command path, such as const next = resolve("kit.d/next").
  const names = [...source.matchAll(/\b(?:const|let)\s+(\w+)\s*=\s*(?:resolve|join)\([^;\n]*(?:scripts\/agents\/kit"|kit\.d\/|project\.d\/)/g)].map(match => match[1]);
  // A name counts as code, not inside a string ("doctor" is an argument); the literal "kit" is a front door's file name.
  const command = new RegExp(`(^|[^\\w.$"'\`-])(${["kit", ...names].join("|")})([^\\w"'\`-]|$)|"kit"|kit\\.d\\/|project\\.d\\/`);
  // Only child_process's own functions: a file's local spawn helper sets its env itself.
  const imported = source.match(/import \{([^}]*)\} from "node:child_process"/)?.[1].split(",").map(name => name.trim()) ?? [];
  const spawners = imported.filter(name => ["spawnSync", "spawn", "execFileSync"].includes(name));
  for (const call of spawners.length ? source.matchAll(new RegExp(`\\b(?:${spawners.join("|")})\\(`, "g")) : []) {
    let depth = 0, end = call.index + call[0].length - 1;
    for (; end < source.length && end < call.index + 1000; end++) {
      if (source[end] === "(") depth++;
      else if (source[end] === ")" && --depth === 0) break;
    }
    // The head is the command and its arguments; the env option is a key of the options object after it.
    const text = source.slice(call.index, end + 1), head = text.split("{")[0];
    if (!command.test(head) || /\benv\s*[:,}]/.test(text.slice(head.length))) continue;
    const index = source.slice(0, call.index).split("\n").length - 1;
    if (left(lines[index])) found.push(`${file}:${index + 1}`);
  }
  return found;
}

// TOOLS-235 (Lex, 2026-11-14): the trim's release 1 cut three commands and merged three into others; release 2 cut the
// old factory (slice, fix, next, heartbeat), whose jobs went to T3 helper threads and the Board drive schedule.
const trimmed: [string, RegExp][] = [
  ["ask", /^kit ask was retired on 2026-11-13: .*T3 delegate_task to Sonnet or Opus/],
  ["status", /^kit status was cut on 2026-11-14 \(TOOLS-235\): .*scripts\/agents\/kit ticket list.*kit sweep lists flaky spec files/],
  ["feedback", /^kit feedback was cut on 2026-11-14 \(TOOLS-235\): .*chat memory/],
  ["learn", /^kit learn is now kit sweep --learn \(TOOLS-235\)/],
  ["card", /^kit card was merged into the session-start hook \(TOOLS-235\): .*context-card\.mjs/],
  ["slice", /^kit slice was cut on 2026-11-15 \(TOOLS-235\): .*T3 helper thread.*kit brief <KEY>.*kit pr/],
  ["fix", /^kit fix was cut on 2026-11-15 \(TOOLS-235\): .*own thread.*kit brief <KEY> --stage fix/],
  ["next", /^kit next was cut on 2026-11-15 \(TOOLS-235\): .*Board drive.*kit ticket list/],
  ["heartbeat", /^kit heartbeat was cut on 2026-11-15 \(TOOLS-235\): .*Board drive.*schedule_task/],
];

test("the real kit lists 20 shared commands: the cut and merged ones are gone, and each old name gets a plain pointer", () => {
  const list = run();
  assert.equal(list.status, 0, list.stderr);
  const names = [...list.stdout.matchAll(/^  (\S+) /gm)].map(match => match[1]);
  assert.equal(names.length, 20, names.join(" "));
  for (const [name, pointer] of trimmed) {
    assert.ok(!names.includes(name), `${name} is still listed`);
    assert.equal(existsSync(resolve("kit.d", name)), false, `kit.d/${name} is still there`);
    const called = run([name, "--since", "7d"]);
    assert.equal(called.status, 2, `${name}: ${called.stdout}${called.stderr}`);
    const lines = called.stdout.trimEnd().split("\n");
    assert.match(lines[0], pointer, name);
    assert.match(lines.at(-1)!, new RegExp(`^RESULT: fail ${name} (cut|retired|moved)`), name);
    // The pointer is the whole answer: no command list after it.
    assert.doesNotMatch(called.stderr, /Shared commands:/, name);
  }
});

test("no command's help sends anyone to the cut commands (kit slice, fix, next, heartbeat, status)", () => {
  const list = run();
  for (const name of [...list.stdout.matchAll(/^  (\S+) /gm)].map(match => match[1])) {
    const help = run([name, "--help"]);
    assert.equal(help.status, 0, `${name}: ${help.stderr}`);
    assert.doesNotMatch(help.stdout, /kit (?:slice|fix|next|heartbeat|status)\b|kit next's|\bnext, slice\b|a slice claims/, `kit ${name} --help`);
  }
});

test("kit test fixtures start without the kit's home names, so a person's KIT_HOME never reaches them", () => {
  const found = globSync("tests/kit*.test.ts").sort().flatMap(file => kitEnvLeaks(file, readFileSync(file, "utf8")));
  assert.deepEqual(found, [], "use kitEnv() for these fixtures");
});

test("the KIT_HOME guard finds commands under any name, a half-cleaned env and an env word that is not the option", () => {
  // Split, so these samples are not spreads or spawns in this file.
  const call = "spawn" + "Sync", spread = "..." + "process.env";
  const leaks = (source: string) => kitEnvLeaks("tests/kit-x.test.ts", `import { ${call} } from "node:child_process";\n${source}`);
  const next = 'const next = resolve("kit.d/next");\n';
  assert.deepEqual(leaks(`${next}${call}(process.execPath, [next, "--help"], { encoding: "utf8" });\n`), ["tests/kit-x.test.ts:3"]);
  assert.deepEqual(leaks(`${next}${call}(process.execPath, [next, "--help"], { env: kitEnv(), encoding: "utf8" });\n`), []);
  assert.deepEqual(leaks(`${next}${call}(process.execPath, [next], { cwd, env });\n`), []);
  assert.deepEqual(leaks(`${call}(kit, [], { input: process.env.X });\n`), ["tests/kit-x.test.ts:2"]);
  assert.deepEqual(leaks(`${call}(join(agents, "kit"), ["card"], { cwd: root });\n`), ["tests/kit-x.test.ts:2"]);
  // Not commands: a git call beside a kit folder name, and a subcommand that shares a command's name.
  assert.deepEqual(leaks(`const home = join(root, "kit");\n${call}("git", ["-C", home, "init"]);\n`), []);
  assert.deepEqual(leaks(`const doctor = resolve("kit.d/doctor");\n${call}("npm", ["doctor"]);\n`), []);
  assert.deepEqual(leaks(`const env = { ${spread} }; delete env.KIT_HOME_DEFAULT;\n`), ["tests/kit-x.test.ts:2"]);
  assert.deepEqual(leaks(`const env = { ${spread} };\nconst names = ["KIT_HOME_DEFAULT"]; delete env.OTHER;\n`), ["tests/kit-x.test.ts:2"]);
  assert.deepEqual(leaks(`const env = { ${spread} }; delete env.KIT_HOME; delete env.KIT_HOME_DEFAULT;\n`), []);
  assert.deepEqual(leaks(`const env = { ${spread} };\nfor (const name of ["KIT_ROOT", "KIT_HOME",\n  "KIT_HOME_DEFAULT"]) delete env[name];\n`), []);
  assert.deepEqual(leaks(`const env = { ${spread} };\nfor (const key of Object.keys(env)) if (key.startsWith("KIT_")) delete env[key];\n`), []);
});

test("while kit pr runs spec files alone it holds the machine's quiet lock and no kit job starts; its own calls and read-only commands go on", (t) => {
  const directory = temp(t), state = join(directory, "state"), lock = join(state, "agent-kit/quiet.lock");
  command(directory, "job", "# kit: a job\necho 'RESULT: ok job ran'");
  command(directory, "wait", "# kit: a command that only waits\necho 'RESULT: ok wait read'");
  command(directory, "bg", "# kit: inspect or stop the running job\necho 'RESULT: ok bg'");
  command(directory, "go", "# kit: start a job or wait for it\necho 'RESULT: ok go'");
  const env = { KIT_COMMANDS_DIR: directory, XDG_STATE_HOME: state };
  const quick = (args: string[], extra: NodeJS.ProcessEnv = {}) => {
    const result = run(args, { ...env, ...extra });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.doesNotMatch(result.stderr, /waiting for/);
    return result;
  };
  // No lock file, and an empty one nobody holds, stop nothing.
  quick(["job"]);
  mkdirSync(dirname(lock), { recursive: true });
  writeFileSync(lock, "");
  quick(["job"]);
  // Held the way kitMachineLock holds it: flock, with the file saying "<pid> <owner>".
  const holder = spawn("flock", ["-o", "-x", lock, "sleep", "3"]);
  t.after(() => { holder.kill(); });
  const held = () => spawnSync("flock", ["-n", lock, "true"]).status !== 0;
  for (let i = 0; i < 200 && !held(); i++) spawnSync("sleep", ["0.02"]);
  writeFileSync(lock, `${holder.pid} ke-60\n`);
  // A holder that ended is a zombie (Z) until this test reaps it.
  const state0 = () => readFileSync(`/proc/${holder.pid}/stat`, "utf8").replace(/^.*\) /s, "").split(" ")[0];
  for (const [args, extra] of [[["job"], { KIT_QUIET_HOLDER: String(holder.pid) }], [["job", "--help"], {}], [["wait"], {}],
    [["bg", "--list"], {}], [["bg", "--stop", "probe"], {}], [["go", "probe"], {}]] as const) {
    quick([...args], extra);
    assert.notEqual(state0(), "Z", `${args.join(" ")} ran while the lone run was still going`);
  }
  const waited = spawnSync("/bin/bash", ["kit", "go", "new", "--", "true"], { encoding: "utf8", env: { ...kitEnv(), ...env }, timeout: 15_000 });
  assert.equal(waited.status, 0, waited.stdout + waited.stderr);
  assert.equal(state0(), "Z", "the job started only after the lone run ended");
  assert.equal(waited.stderr.match(/kit: waiting for ke-60's lone browser run/g)?.length, 1, waited.stderr);
  assert.match(waited.stdout, /RESULT: ok go/);
  // The line the ended holder left in the file stops nothing.
  quick(["job"]);
});

test("kitQuietLock names whose lone run holds the quiet lock, unless nobody holds it, it is the caller's own run or there is no flock", (t) => {
  const state = temp(t), lock = join(state, "agent-kit/quiet.lock");
  const env = { PATH: process.env.PATH, XDG_STATE_HOME: state };
  assert.equal(kitQuietLock(env), null, "no lock file");
  mkdirSync(dirname(lock), { recursive: true });
  writeFileSync(lock, "");
  assert.equal(kitQuietLock(env), null, "a lock file nobody holds");
  const holder = spawn("flock", ["-o", "-x", lock, "sleep", "10"]);
  t.after(() => { holder.kill(); });
  const held = () => spawnSync("flock", ["-n", lock, "true"]).status !== 0;
  for (let i = 0; i < 200 && !held(); i++) spawnSync("sleep", ["0.02"]);
  writeFileSync(lock, `${holder.pid} ke 60 \n`);
  assert.deepEqual(kitQuietLock(env), { path: lock, owner: "ke 60" });
  assert.equal(kitQuietLock({ ...env, KIT_QUIET_HOLDER: String(holder.pid) }), null, "the lone run's own kit calls");
  assert.equal(kitQuietLock({ ...env, KIT_FLOCK: join(state, "no-flock") }), null, "no flock, nothing waits");
  writeFileSync(lock, "\n");
  assert.deepEqual(kitQuietLock({ ...env, KIT_QUIET_HOLDER: "" }), { path: lock, owner: "unknown" });
});

test("a kit job waiting for a lone browser run stops at once on SIGTERM", async (t) => {
  const directory = temp(t), state = join(directory, "state"), lock = join(state, "agent-kit/quiet.lock");
  command(directory, "job", "# kit: a job\necho 'RESULT: ok job ran'");
  mkdirSync(dirname(lock), { recursive: true });
  const holder = spawn("flock", ["-o", "-x", lock, "sleep", "20"]);
  t.after(() => { holder.kill(); });
  const held = () => spawnSync("flock", ["-n", lock, "true"]).status !== 0;
  for (let i = 0; i < 200 && !held(); i++) await new Promise((accept) => setTimeout(accept, 20));
  writeFileSync(lock, `${holder.pid} ke-60\n`);
  const job = spawn("/bin/bash", ["kit", "job"], { env: { ...kitEnv(), KIT_COMMANDS_DIR: directory, XDG_STATE_HOME: state } });
  let stdout = "", stderr = "";
  job.stdout.setEncoding("utf8").on("data", (text) => { stdout += text; });
  job.stderr.setEncoding("utf8").on("data", (text) => { stderr += text; });
  for (let i = 0; i < 250 && !stderr.includes("waiting for"); i++) await new Promise((accept) => setTimeout(accept, 20));
  assert.match(stderr, /kit: waiting for ke-60's lone browser run/);
  const sent = Date.now();
  job.kill("SIGTERM");
  const code = await new Promise((accept) => job.once("close", (status) => accept(status)));
  assert.ok(Date.now() - sent < 3000, `took ${Date.now() - sent} ms`);
  assert.equal(code, 143);
  assert.match(stdout, /RESULT: fail job interrupted/);
  assert.doesNotMatch(stdout, /job ran/);
});
