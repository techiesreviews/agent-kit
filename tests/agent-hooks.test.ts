import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
// The test environment (a temporary HOME, no lock settings from the shell): this file starts agent runs or kit doctor.
import "./support/kit-env.ts";

const hooks = resolve("hooks");
// agent-cap reads the project's hook settings for brief-guard (tests/agent-hooks-factory.test.ts covers that);
// here it runs for a project with none, so every launch counts.
function run(script: string, payload: unknown, env: NodeJS.ProcessEnv = {}) {
  return spawnSync("/bin/bash", [join(hooks, script)], {
    input: typeof payload === "string" ? payload : JSON.stringify(payload),
    encoding: "utf8",
    env: { ...process.env, ...(script === "agent-cap.sh" ? { CLAUDE_PROJECT_DIR: "/nonexistent/agent-cap-project" } : {}), ...env },
  });
}
function bash(command: string) {
  return run("bash-guard.sh", { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command } });
}
function temp(t: { after: (fn: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), "agent-hooks-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const blocked: [string, string][] = [
  ...[
    "while true; do sleep 1; done",
    "until curl -s localhost; do sleep 2; done",
    "for i in 1 2 3; do sleep 1; done",
    "for ((i=0;i<5;i++)); do sleep 1; done",
    "while sleep 5; do echo tick; done",
    "while :\ndo\n  sleep 1\ndone",
    "until ! pgrep -f vite; do :; done",
    "while pgrep -af server >/dev/null; do :; done",
    "while [ -n \"$(pgrep -f vite)\" ]; do :; done",
    "for p in $(pgrep -f vite); do echo $p; done",
    "while true; do x=$(sleep 1); done",
    "bash -c 'while true; do sleep 1; done'",
    "timeout 60 bash -c 'until test -f x; do sleep 1; done'",
    "while true; do timeout 5 sleep 1; done",
    "while true; do command sleep 1; done",
    "bash <<'EOF'\nuntil test -f x; do\n  sleep 1\ndone\nEOF",
    "while read l; do echo \"$l\"; done < f; until test -f x; do sleep 1; done",
    "(while true; do sleep 1; done) &",
    "while true; do /bin/sleep 1; done",
    "for ((i=$(sleep 1);i<5;i++)); do echo $i; done",
    "while true; do env FOO=x nohup sleep 1; done",
    "select f in a b; do sleep 1; done",
    "while [ -n \"`pgrep --full vite`\" ]; do :; done",
    "while true; do eval 'sleep 1'; done",
    "while true; do bash <<'EOF'\nsleep 1\nEOF\ndone",
    "while true; do for f in a b; do echo $f; done; sleep 1; done",
    "while true; do case $x in done) : ;; esac; sleep 1; done",
    "while true; do case $x in a|done) : ;; esac; pgrep -f vite; done",
    "while true; do case $x in (done) echo ;; esac; sleep 1; done",
    "case x in a) while true; do sleep 1; done ;; esac",
  ].map((command): [string, string] => [command, "wait with scripts/agents/kit wait (pid, output or ci), not a sleep or pgrep -f loop"]),
  ...[
    "git stash", "git stash push -u", "git stash pop", "git stash apply", "git stash drop", "git stash clear",
    "git stash save 'wip'", "git stash branch feature", "git stash create", "git stash store abc",
    "git -C /tmp stash push", "git --no-pager -c color.ui=false stash pop",
    "git --git-dir=/tmp/repo stash", "git --work-tree /tmp stash",
    "true && git stash", "echo ok; git stash pop", "printf ok | git stash push",
    "bash -c 'git stash pop'", "bash -lc 'true; git stash'", "sh -c \"git stash push\"",
    "sudo /usr/bin/git stash", "env FOO=bar git stash", "'git' 'stash' 'pop'", "git sta\\sh",
    "git commit -m 'safe'; git stash pop", "git commit -F - <<'EOF'\ngit stash message\nEOF\ngit stash pop",
    "eval 'git stash pop'",
    "if git stash pop; then echo done; fi", "if true; then git stash pop; fi", "! git stash", "time git stash",
    "{ git stash pop; }", "while git stash pop; do true; done",
    'git commit -m "$(git stash pop)"', "echo $(git stash pop)",
    ">/dev/null git stash pop", "2>/dev/null git stash pop", "git 2>/dev/null stash pop",
    "3<>/dev/null env FOO=bar git stash pop", "&>/dev/null git stash pop", "2>&1 >/dev/null git stash pop",
    ">/dev/null>/dev/null git stash pop", "bash -c '>/dev/null git stash pop'",
    "if FOO=bar git stash pop; then :; fi", "while FOO=bar git stash pop; do :; done",
    "if true; then FOO=bar env BAR=baz command git stash pop; fi",
    "until FOO=bar timeout 10 env BAR=baz git stash pop; do :; done",
    "bash <<'EOF'\ngit stash pop\nEOF", "sh <<EOF\ngit stash pop\nEOF",
    "git commit -F - <<EOF\n$(git stash pop)\nEOF",
    "cat <<EOF\n'$(git stash pop)'\nEOF", "cat <<EOF\n`git stash pop`\nEOF",
    "echo `git stash pop`", "bash <<< 'git stash pop'",
  ].map((command): [string, string] => [command, "commit work in progress on your own branch"]),
  ...[
    "timeout 5 scripts/agents/port.sh npm test", "gtimeout 30 ./scripts/agents/full-suite.sh 3",
    "timeout -k 5 10 bash scripts/agents/port.sh npm test", "timeout --signal TERM 5 scripts/agents/full-suite.sh",
    "true && timeout 2 ./port.sh npm test", "bash -c 'timeout 10 scripts/agents/port.sh npm test'",
    "timeout 10 bash -c 'scripts/agents/port.sh npx playwright test'",
    "timeout 10 env FOO=bar scripts/agents/full-suite.sh",
    "2>/dev/null timeout 5 scripts/agents/port.sh npm test",
    "timeout 10 bash <<'EOF'\nscripts/agents/port.sh npm test\nEOF",
  ].map((command): [string, string] => [command, "run port.sh directly; wait for long runs through your CLI"]),
  ...[
    "pkill node", "pkill -f vite", "killall node", "/usr/bin/pkill -9 -f server",
    "true; killall -9 node", "bash -c 'pkill -f server'", "pgrep -f vite | xargs kill",
    "pgrep --full server | xargs -r kill -9", "pgrep -af server | xargs /bin/kill", "pgrep -f server | kill",
    "pgrep -f server | xargs -I {} kill {}", "pgrep -f server | xargs -r sh -c 'kill \"$@\"' _",
    "2>/dev/null pkill -f vite", ">/dev/null killall node", "<&0 pkill -f vite", "2>>/dev/null pkill -f vite",
    "pgrep -f vite 2>/dev/null | xargs 2>/dev/null kill", ">|/dev/null pkill -f vite",
    "bash <<'EOF'\npkill -f vite\nEOF", "env FOO=bar bash -s <<-\"EOF\"\n\tpkill -f vite\n\tEOF",
    "bash <<\\EOF\npkill -f vite\nEOF", "bash <<'EOF' | cat\npkill -f vite\nEOF",
  ].map((command): [string, string] => [command, "kill your own PID or process group: kill -- -PGID"]),
  ...[
    "setsid npm run server", "setsid vite", "setsid python -m http.server", "setsid npx playwright test",
    "true && setsid -f node tests/native-save/server.ts", "bash -c 'setsid npm run server'",
    "2>/dev/null setsid vite",
    // This repo has no scripts/agents/port.sh and no "servers" setting, so the guard names kit bg.
  ].map((command): [string, string] => [command, "start servers through scripts/agents/kit bg <name> -- <command>"]),
];
for (const [command, reason] of blocked) {
  test(`Bash blocks ${command}`, () => {
    const result = bash(command);
    assert.equal(result.status, 2, result.stderr);
    assert.equal(result.stderr, `${reason}\n`);
    assert.equal(result.stdout, "");
  });
}

for (const command of [
  "sleep 2",
  "sleep 2\necho done",
  "echo start\nsleep 2\necho end",
  "sleep 1 && git status",
  "while read line; do echo \"$line\"; done < file.txt",
  "while read -r l; do echo \"$l\"; done; sleep 2",
  "for f in *.ts; do echo \"$f\"; done; sleep 1",
  "for f in a b; do echo $f; done && sleep 1",
  "git commit -m \"use kit wait, not pgrep -f loops or until … sleep\"",
  "git commit -m 'while true; do sleep 1; done'",
  "echo \"while true; do sleep 1; done\"",
  "git commit -F - <<'EOF'\nwhile pgrep -f vite; do sleep 1; done\nEOF",
  "cat <<EOF\nuntil done; do sleep 1; done\nEOF",
  "git log --until=yesterday; sleep 1",
  "scripts/agents/kit wait output /tmp/x --until 'done'",
  "scripts/agents/kit bg build -- scripts/agents/agent.sh build /tmp/worktree /tmp/brief.md",
  "scripts/agents/kit bg server -- npm run server",
  "scripts/agents/kit bg specs -- npx playwright test",
  "scripts/agents/kit wait job build --timeout 2h",
  "scripts/agents/kit bg --stop build",
  "echo done; sleep 1",
  "for f in sleep echo; do which $f; done",
  "while read l; do echo $l; done <<'EOF'\nsleep 1\nEOF",
  "# while true; do sleep 1; done\nsleep 1",
  "bash -c 'while true'; sleep 1",
  "echo \"$(echo while true)\"; sleep 1",
  "for ((i=0;i<5;i++)); do echo $i; done; sleep 1",
  "while true; do for f in a; do echo $f; done; break; done; sleep 1",
  "case x in x) : ;; while) : ;; esac; sleep 1", "case $1 in for|select) echo a ;; until) echo b ;; esac\nsleep 1",
  "case x in\n  while) echo w ;;\n  *) echo other ;;\nesac; sleep 2", "case x in a) sleep 1 ;; esac",
  "if true; then case x in while) : ;; esac; fi; sleep 1",
  "git stash list", "git stash show -p stash@{0}", "git -C /tmp stash list", "git --no-pager stash show",
  'git commit -m "mention git stash and pkill -f vite"', "git commit --message='git stash; killall node'",
  "git commit -m'git stash'", "git commit -am 'git stash'", "git commit -m 'one' -m 'git stash pop'",
  "bash -c 'git commit -m \"git stash pop\"'", "echo 'git stash; pkill -f server'", "echo timeout 5 port.sh",
  "git commit -F - <<'EOF'\ngit stash\ntimeout 5 port.sh\nkillall node\nEOF\n",
  "git commit -m \"$(cat <<'EOF'\ngit stash pop\nEOF\n)\"",
  "cat <<-EOF\n\tpkill server\n\tEOF\ngit stash list",
  "# git stash pop\ngit stash list", "kill 1234", "kill -- -1234", "timeout 5 npm test",
  "port.sh npx playwright test", "scripts/agents/port.sh npx playwright test", "setsid sleep 10",
  "pgrep -f vite", "pgrep vite | xargs kill", "pgrep -f vite; kill 1234", "my-pkill node", "git-stash pop",
  "timeout-helper port.sh", "timeout 5 ./port.sh.backup", "echo server; echo setsid",
  "git commit -m '$(git stash pop)'",
  "timeout 5 echo port.sh", "timeout 5 git commit -m port.sh", "timeout 5 bash -c 'echo port.sh'",
  "pgrep -f vite || kill 1234", "pgrep -f vite | xargs echo kill",
  "2>/dev/null git stash list", "git stash 2>/dev/null show", ">/dev/null kill 1234",
  "echo 2>/dev/null 'git stash pop'", "cat <pkill", "cat <<< 'git stash pop'",
  "if FOO=bar git stash list; then :; fi", "if true; then FOO=bar git stash show; fi",
  "git commit -m 'fix vite'; setsid sleep 10", "setsid sleep 10; git commit -m 'fix server'",
  "git commit -m 'fix http.server'; setsid sleep 10", "echo playwright; setsid sleep 10",
  "# vite\nsetsid sleep 10", "setsid sleep 10 # server", "setsid sleep 10 >vite.log",
  "git commit -F - <<'EOF'\nsetsid vite\nEOF\nsetsid sleep 10",
  "git commit -F - <<EOF\ngit stash pop\nEOF", "git commit -F - <<\\EOF\n$(git stash pop)\nEOF",
  "cat <<'EOF'\n$(git stash pop)\nEOF", "cat <<EOF\n\\$(git stash pop)\nEOF",
  "cat <<EOF\n\\`git stash pop\\`\nEOF", "cat <<E\"OF\"\n$(git stash pop)\nEOF",
  "bash <<'EOF'\ngit commit -m 'pkill -f vite'\nEOF",
  "bash -c 'cat' <<'EOF'\npkill -f vite\nEOF", "bash script.sh <<'EOF'\npkill -f vite\nEOF",
  "cat <<ONE <<'TWO'\npkill -f vite\nONE\n$(git stash pop)\nTWO\nsetsid sleep 10",
]) {
  test(`Bash allows ${command}`, () => {
    const result = bash(command);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
  });
}

test("hooks fail open for malformed payloads, wrong events and missing dependencies", () => {
  for (const script of ["bash-guard.sh", "agent-cap.sh", "session-env.sh"]) {
    for (const payload of ["{broken", "null", "{}", { hook_event_name: "Unknown" }]) {
      assert.equal(run(script, payload).status, 0, script);
    }
    assert.equal(run(script, {}, { PATH: "/missing", CLAUDE_ENV_FILE: "/missing/env" }).status, 0, script);
  }
  assert.equal(run("bash-guard.sh", { hook_event_name: "PreToolUse", tool_name: "Agent", tool_input: { command: "git stash" } }).status, 0);
});

test("agent cap counts both tool names, isolates sessions, expires and removes entries", (t) => {
  const dir = temp(t);
  const env = { CLAUDE_AGENT_CAP_STATE_DIR: dir, CLAUDE_AGENT_CAP: "5" };
  const event = (hook_event_name: string, agent_id?: string, tool_name?: string, session_id = "session-1") =>
    run("agent-cap.sh", { hook_event_name, session_id, agent_id, tool_name, tool_input: { run_in_background: true } }, env);
  assert.equal(event("PreToolUse", undefined, "Agent").status, 0);
  for (let i = 0; i < 5; i++) assert.equal(event("SubagentStart", `agent-${i}`).status, 0);
  assert.equal(event("SubagentStart", "agent-0").status, 0); // Duplicate starts count once.
  for (const tool of ["Agent", "Task"]) {
    const result = event("PreToolUse", undefined, tool);
    assert.equal(result.status, 2);
    assert.equal(result.stderr, "5 subagents running or pending (cap 5): wait for one to finish\n");
  }
  assert.equal(event("PreToolUse", undefined, "Bash").status, 0);
  assert.equal(event("PreToolUse", undefined, "Agent", "session-2").status, 0);
  const expired = new Date(Date.now() - 6 * 60 * 60 * 1000 - 2000);
  utimesSync(join(dir, "session-1", "agent-0"), expired, expired);
  assert.equal(event("PreToolUse", undefined, "Agent").status, 0);
  assert.equal(event("SubagentStart", "agent-0").status, 0);
  assert.equal(event("PreToolUse", undefined, "Agent").status, 2);
  assert.equal(event("SubagentStop", "agent-0").status, 0);
  assert.equal(existsSync(join(dir, "session-1", "agent-0")), false);
  assert.equal(event("SubagentStop", "agent-0").status, 0);
  assert.equal(event("PreToolUse", undefined, "Agent").status, 0);
  assert.equal(event("SubagentStart", "agent-new").status, 0);
  mkdirSync(join(dir, "session-1", "not-an-agent"));
  assert.equal(event("PreToolUse", undefined, "Agent").status, 2);
});

test("agent cap supports overrides and fails open for bad state or cap", (t) => {
  const dir = temp(t);
  const payload = { hook_event_name: "PreToolUse", session_id: "session", tool_name: "Task" };
  const env = { CLAUDE_AGENT_CAP_STATE_DIR: dir, CLAUDE_AGENT_CAP: "1" };
  run("agent-cap.sh", { hook_event_name: "SubagentStart", session_id: "session", agent_id: "agent" }, env);
  assert.equal(run("agent-cap.sh", payload, env).status, 2);
  assert.equal(run("agent-cap.sh", payload, { ...env, CLAUDE_AGENT_CAP: "2" }).status, 0);
  for (const cap of ["0", "-1", "bad", "99999999999999999999"]) {
    assert.equal(run("agent-cap.sh", payload, { ...env, CLAUDE_AGENT_CAP: cap }).status, 0);
  }
  const file = join(dir, "file");
  writeFileSync(file, "");
  assert.equal(run("agent-cap.sh", { hook_event_name: "SubagentStart", session_id: "session", agent_id: "agent" }, { ...env, CLAUDE_AGENT_CAP_STATE_DIR: file }).status, 0);
  for (const [session_id, agent_id] of [["../escape", "agent"], ["session", "../escape"]]) {
    assert.equal(run("agent-cap.sh", { hook_event_name: "SubagentStart", session_id, agent_id }, env).status, 0);
    assert.equal(existsSync(join(dir, "escape")), false);
  }
});

test("agent cap reserves five rapid launches before any start event", (t) => {
  const dir = temp(t);
  const env = { CLAUDE_AGENT_CAP_STATE_DIR: dir, CLAUDE_AGENT_CAP: "5" };
  const results = Array.from({ length: 6 }, (_, i) => run("agent-cap.sh", {
    hook_event_name: "PreToolUse", session_id: "session", tool_name: i % 2 ? "Task" : "Agent",
  }, env));
  assert.deepEqual(results.map((result) => result.status), [0, 0, 0, 0, 0, 2]);
  assert.equal(results[5].stderr, "5 subagents running or pending (cap 5): wait for one to finish\n");
  assert.equal(readdirSync(join(dir, "session/.pending")).length, 5);
});

test("agent cap atomically reserves concurrent launches and counts live plus pending", async (t) => {
  const dir = temp(t);
  const env = { ...process.env, CLAUDE_AGENT_CAP_STATE_DIR: dir, CLAUDE_AGENT_CAP: "5", CLAUDE_PROJECT_DIR: "/nonexistent/agent-cap-project" };
  for (let i = 0; i < 4; i++) {
    assert.equal(run("agent-cap.sh", { hook_event_name: "SubagentStart", session_id: "session", agent_id: `agent-${i}` }, env).status, 0);
  }
  const results = await Promise.all(Array.from({ length: 6 }, (_, i) => new Promise<{ status: number | null; stderr: string }>((resolve, reject) => {
    const child = spawn("/bin/bash", [join(hooks, "agent-cap.sh")], { env });
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stderr }));
    child.stdin.end(JSON.stringify({ hook_event_name: "PreToolUse", session_id: "session", tool_name: "Agent", tool_use_id: `launch-${i}` }));
  })));
  assert.deepEqual(results.map((result) => result.status).sort(), [0, 2, 2, 2, 2, 2]);
  for (const result of results) {
    assert.equal(result.stderr, result.status === 2 ? "5 subagents running or pending (cap 5): wait for one to finish\n" : "");
  }
  assert.equal(readdirSync(join(dir, "session/.pending")).length, 1);
});

test("agent starts consume the oldest reservation, duplicate starts preserve slots, and failures release only their own launch", (t) => {
  const dir = temp(t);
  const env = { CLAUDE_AGENT_CAP_STATE_DIR: dir, CLAUDE_AGENT_CAP: "3" };
  const pending = join(dir, "session/.pending");
  const event = (hook_event_name: string, tool_use_id?: string, agent_id?: string) =>
    run("agent-cap.sh", { hook_event_name, session_id: "session", tool_name: "Agent", tool_use_id, agent_id }, env);
  const reserved = () => readdirSync(pending).sort().map((file) => readFileSync(join(pending, file), "utf8").trim());
  for (const id of ["first", "second", "third"]) assert.equal(event("PreToolUse", id).status, 0);
  assert.deepEqual(reserved(), ["first", "second", "third"]);
  assert.equal(event("PreToolUse", "third").status, 0); // Repeated hook delivery.
  assert.equal(event("PreToolUse", "blocked").status, 2);
  assert.equal(event("PostToolUseFailure", "blocked").status, 0);
  assert.deepEqual(reserved(), ["first", "second", "third"]);
  assert.equal(event("SubagentStart", undefined, "agent").status, 0);
  assert.deepEqual(reserved(), ["second", "third"]);
  assert.equal(event("SubagentStart", undefined, "agent").status, 0);
  assert.deepEqual(reserved(), ["second", "third"]);
  assert.equal(event("PreToolUse", "fourth").status, 2); // One live, two pending.
  assert.equal(event("PostToolUseFailure", "first").status, 0); // Already consumed.
  assert.deepEqual(reserved(), ["second", "third"]);
  assert.equal(event("PostToolUseFailure", "second").status, 0);
  assert.deepEqual(reserved(), ["third"]);
  assert.equal(event("PreToolUse", "fourth").status, 0);
  assert.equal(event("PostToolUseFailure", "second").status, 0); // Duplicate failure.
  assert.deepEqual(reserved(), ["third", "fourth"]);
});

test("agent pending reservations expire after three minutes without a start or failure", (t) => {
  const dir = temp(t);
  const env = { CLAUDE_AGENT_CAP_STATE_DIR: dir, CLAUDE_AGENT_CAP: "1" };
  const payload = { hook_event_name: "PreToolUse", session_id: "session", tool_name: "Task" };
  assert.equal(run("agent-cap.sh", payload, env).status, 0);
  const pending = join(dir, "session/.pending");
  const entry = join(pending, readdirSync(pending)[0]);
  const recent = new Date(Date.now() - 170 * 1000);
  utimesSync(entry, recent, recent);
  assert.equal(run("agent-cap.sh", payload, env).status, 2);
  const expired = new Date(Date.now() - 181 * 1000);
  utimesSync(entry, expired, expired);
  assert.equal(run("agent-cap.sh", payload, env).status, 0);
  assert.equal(existsSync(entry), false);
  assert.equal(readdirSync(pending).length, 1);
});

test("agent completion clears phantom reservations after out-of-order starts and failures", (t) => {
  const dir = temp(t);
  const env = { CLAUDE_AGENT_CAP_STATE_DIR: dir, CLAUDE_AGENT_CAP: "2" };
  for (const tool_name of ["Agent", "Task"]) for (const stopFirst of [false, true]) {
    const session_id = `${tool_name}-${stopFirst}`;
    const pending = join(dir, session_id, ".pending");
    const event = (hook_event_name: string, tool_use_id?: string, agent_id?: string) => {
      const result = run("agent-cap.sh", { hook_event_name, session_id, tool_name, tool_use_id, agent_id }, env);
      assert.equal(result.status, 0, result.stderr);
    };
    for (let i = 0; i < 3; i++) {
      const first = `A-${i}`;
      const second = `B-${i}`;
      event("PreToolUse", first);
      event("PreToolUse", second);
      event("SubagentStart", undefined, second);
      // FIFO consumes A even though B started; B's tool event must reconcile it.
      assert.deepEqual(readdirSync(pending).map((file) => readFileSync(join(pending, file), "utf8").trim()), [second]);
      event("PostToolUseFailure", first);
      if (stopFirst) event("SubagentStop", undefined, second);
      event("PostToolUse", second);
      assert.deepEqual(readdirSync(pending), []);
      event("PostToolUse", second); // Repeated completion does not change live state.
      assert.equal(existsSync(join(dir, session_id, second)), !stopFirst);
      if (!stopFirst) event("SubagentStop", undefined, second);
      assert.equal(existsSync(join(dir, session_id, second)), false);
    }
  }
});

test("agent cap defaults to five and uses the runtime directory", (t) => {
  const dir = temp(t);
  const env = { XDG_RUNTIME_DIR: dir, CLAUDE_AGENT_CAP_STATE_DIR: "", CLAUDE_AGENT_CAP: "" };
  for (let i = 0; i < 5; i++) {
    assert.equal(run("agent-cap.sh", { hook_event_name: "SubagentStart", session_id: "session", agent_id: `agent-${i}` }, env).status, 0);
  }
  assert.equal(existsSync(join(dir, "claude-agent-cap/session/agent-0")), true);
  const result = run("agent-cap.sh", { hook_event_name: "PreToolUse", session_id: "session", tool_name: "Agent" }, env);
  assert.equal(result.status, 2);
  assert.equal(result.stderr, "5 subagents running or pending (cap 5): wait for one to finish\n");
});

// A fake Node: it prints its version and, asked `-p` as kit_node_probe asks, its real path as process.execPath would.
function fakeNode(path: string, version: string) {
  mkdirSync(dirname(path), { recursive: true });
  const real = join(realpathSync(dirname(path)), path.slice(dirname(path).length + 1));
  writeFileSync(path, `#!/bin/sh\nprintf '%s\\n' '${version}'\nif [ "$1" = -p ]; then printf '%s\\n' '${real.replaceAll("'", "'\\''")}'; fi\n`);
  chmodSync(path, 0o755);
}
function nodeEnv(dir: string) {
  const current = join(dir, "current", "node");
  fakeNode(current, "v22.15.0");
  return {
    PATH: `${dirname(current)}:${process.env.PATH ?? ""}`,
    CLAUDE_NODE_SEARCH_ROOT: dir,
    CLAUDE_ENV_FILE: join(dir, "session.env"),
  };
}

test("session env picks the highest Node >=24 from npm and nvm and preserves PATH", (t) => {
  const dir = temp(t);
  const env = nodeEnv(dir);
  const npm = join(dir, ".npm/_npx/install/node_modules/node/bin/node");
  const nvm = join(dir, ".nvm/versions/node/v25.2.10/bin/node");
  fakeNode(npm, "v24.99.0");
  fakeNode(nvm, "v25.2.10");
  fakeNode(join(dir, ".nvm/versions/node/v25.2.9/bin/node"), "v25.2.9");
  fakeNode(join(dir, ".nvm/versions/node/v25.1.100/bin/node"), "v25.1.100");
  fakeNode(join(dir, ".nvm/versions/node/broken/bin/node"), "bad");
  const result = run("session-env.sh", { hook_event_name: "SessionStart" }, env);
  assert.equal(result.status, 0);
  assert.equal(result.stderr, "");
  assert.equal(readFileSync(env.CLAUDE_ENV_FILE, "utf8"), `export PATH="${dirname(nvm)}:$PATH"\n`);
  const sourced = spawnSync("/bin/bash", ["-c", 'source "$CLAUDE_ENV_FILE"; printf "%s" "$PATH"'], { env, encoding: "utf8" });
  assert.equal(sourced.stdout, `${dirname(nvm)}:${env.PATH}`);
});

test("session env handles npm alone, escaped paths and silent no-op cases", (t) => {
  const dir = join(temp(t), 'space $dollar `tick` "quote"');
  const env = nodeEnv(dir);
  const node = join(dir, ".npm/_npx/one/node_modules/node/bin/node");
  fakeNode(node, "v24.0.1");
  const payload = { hook_event_name: "SessionStart" };
  assert.equal(run("session-env.sh", payload, env).status, 0);
  const sourced = spawnSync("/bin/bash", ["-c", 'source "$CLAUDE_ENV_FILE"; printf "%s" "$PATH"'], { env, encoding: "utf8" });
  assert.equal(sourced.stdout, `${dirname(node)}:${env.PATH}`);
  rmSync(env.CLAUDE_ENV_FILE);
  fakeNode(join(dir, "current/node"), "v24.0.0");
  assert.equal(run("session-env.sh", payload, env).status, 0);
  assert.equal(existsSync(env.CLAUDE_ENV_FILE), false);
  fakeNode(join(dir, "current/node"), "v22.0.0");
  fakeNode(node, "v23.9.9");
  assert.equal(run("session-env.sh", payload, env).status, 0);
  assert.equal(existsSync(env.CLAUDE_ENV_FILE), false);
  fakeNode(node, "v24.0.0");
  for (const overrides of [{ CLAUDE_ENV_FILE: "" }, { CLAUDE_ENV_FILE: "/missing/directory/env" }]) {
    const result = run("session-env.sh", payload, { ...env, ...overrides });
    assert.equal(result.status, 0);
    assert.equal(result.stderr, "");
  }
});

test("Claude settings and Codex hooks configuration share executable Bash and SessionStart hooks", () => {
  const settings = JSON.parse(readFileSync(".claude/settings.json", "utf8")) as {
    hooks: Record<string, { matcher?: string; hooks: { type: string; command: string }[] }[]>;
  };
  assert.deepEqual(Object.keys(settings.hooks).sort(), ["PostToolUse", "PostToolUseFailure", "PreToolUse", "SessionStart", "Stop", "SubagentStart", "SubagentStop"]);
  assert.deepEqual(settings.hooks.PreToolUse.map((entry) => entry.matcher), ["Bash", "Agent|Task", "mcp__t3-code__delegate_task|Agent|Task"]);
  assert.deepEqual(settings.hooks.PostToolUse.map((entry) => entry.matcher), ["Agent|Task"]);
  assert.deepEqual(settings.hooks.PostToolUseFailure.map((entry) => entry.matcher), ["Agent|Task"]);
  for (const entries of Object.values(settings.hooks)) for (const entry of entries) for (const hook of entry.hooks) {
    assert.equal(hook.type, "command");
    assert.match(hook.command, /^bash "\$\{CLAUDE_PROJECT_DIR:-\$\(git rev-parse --show-toplevel\)\}"\/scripts\/agents\/hooks\/run\.sh (bash-guard|agent-cap|session-env|context-card|brief-guard|stop-guard)$/);
    const name = hook.command.split(" ").at(-1)!;
    const script = name === "context-card" ? resolve("context-card.mjs") : join(hooks, `${name}.sh`);
    assert.equal(spawnSync("/usr/bin/test", ["-x", script]).status, 0);
  }
  assert.deepEqual(settings.hooks.SessionStart.flatMap((entry) => entry.hooks.map((hook) => hook.command.split(" ").at(-1))), ["session-env", "context-card"]);
  assert.equal(spawnSync("/usr/bin/test", ["-x", join(hooks, "run.sh")]).status, 0);
  const codex: typeof settings = JSON.parse(readFileSync(".codex/hooks.json", "utf8"));
  assert.deepEqual(Object.keys(codex.hooks).sort(), ["PreToolUse", "SessionStart", "Stop", "SubagentStart", "SubagentStop"]);
  assert.deepEqual(codex.hooks.PreToolUse, [settings.hooks.PreToolUse[0]]);
  for (const event of ["SessionStart", "SubagentStart", "SubagentStop", "Stop"]) {
    assert.deepEqual(codex.hooks[event], settings.hooks[event]);
  }
  assert.equal(spawnSync("git", ["check-ignore", ".claude/settings.json"]).status, 1);
  for (const path of [".claude/settings.local.json", ".claude/worktrees/example"]) {
    assert.equal(spawnSync("git", ["check-ignore", path]).status, 0);
  }
  assert.equal(spawnSync("git", ["check-ignore", ".codex/hooks.json"]).status, 1);
  assert.equal(spawnSync("git", ["check-ignore", ".codex/config.toml"]).status, 0);
});

function codexPayload(command?: string) {
  return {
    session_id: "01a1-session", turn_id: "01a1-turn", transcript_path: "/tmp/session.jsonl",
    cwd: process.cwd(), hook_event_name: command === undefined ? "SessionStart" : "PreToolUse",
    model: "gpt-5.5", permission_mode: "bypassPermissions",
    ...(command === undefined ? { source: "startup" } : { tool_name: "Bash", tool_input: { command }, tool_use_id: "call_zF3" }),
  };
}

test("Codex Bash payloads block unsafe commands and allow owned work", () => {
  for (const [command, reason] of blocked) {
    const result = run("bash-guard.sh", codexPayload(command));
    assert.equal(result.status, 2, command);
    assert.equal(result.stderr, `${reason}\n`, command);
  }
  for (const command of ["git stash list", "kill -- -1234", "scripts/agents/port.sh npm test", "export PATH=/node24:$PATH; git status --short"]) {
    const result = run("bash-guard.sh", codexPayload(command));
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout + result.stderr, "");
  }
});

test("SessionStart without an env file supplies escaped Node PATH context and otherwise stays silent", (t) => {
  const dir = join(temp(t), 'space $dollar `tick` "quote"');
  const env = { ...nodeEnv(dir), CLAUDE_ENV_FILE: "" };
  const node = join(dir, ".npm/_npx/one/node_modules/node/bin/node");
  fakeNode(node, "v24.0.1");
  const result = run("session-env.sh", codexPayload(), env);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  const output: { hookSpecificOutput: { hookEventName: string; additionalContext: string } } = JSON.parse(result.stdout);
  assert.equal(output.hookSpecificOutput.hookEventName, "SessionStart");
  const context = output.hookSpecificOutput.additionalContext;
  assert.match(context, /Node >=24 is required/);
  const command = context.slice(context.indexOf("export PATH="));
  const sourced = spawnSync("/bin/bash", ["-c", `${command}; printf '%s' "$PATH"`], { env, encoding: "utf8" });
  assert.equal(sourced.stdout, `${dirname(node)}:${env.PATH}`);
  fakeNode(join(dir, "current/node"), "v24.0.0");
  assert.equal(run("session-env.sh", codexPayload(), env).stdout, "");
  fakeNode(join(dir, "current/node"), "v22.0.0");
  fakeNode(node, "v23.9.9");
  assert.equal(run("session-env.sh", codexPayload(), env).stdout, "");
});

test("hook launcher finds the repo from nested cwd without Claude variables and preserves rejection", () => {
  const result = spawnSync("/bin/bash", [join(hooks, "run.sh"), "bash-guard"], {
    cwd: resolve("tests/fixtures"), env: { ...process.env, CLAUDE_PROJECT_DIR: "" },
    input: JSON.stringify(codexPayload("git stash pop")), encoding: "utf8",
  });
  assert.equal(result.status, 2, result.stderr);
  assert.equal(result.stderr, "commit work in progress on your own branch\n");
  assert.equal(run("run.sh", {}).status, 0);
});

test("Codex subagent lifecycle remains harmless, including missing IDs", (t) => {
  const env = { CLAUDE_AGENT_CAP_STATE_DIR: temp(t), CLAUDE_AGENT_CAP: "1" };
  for (const agent_id of [undefined, "first", "second"]) for (const hook_event_name of ["SubagentStart", "SubagentStop"]) {
    const result = run("agent-cap.sh", { ...codexPayload(), hook_event_name, agent_id }, env);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout + result.stderr, "");
    assert.equal(existsSync(join(env.CLAUDE_AGENT_CAP_STATE_DIR, "01a1-session", "-")), false);
  }
});

// The push guard's git runs without the machine's git settings or HOME.
const gitHome = mkdtempSync(join(tmpdir(), "agent-hooks-home-"));
process.on("exit", () => rmSync(gitHome, { recursive: true, force: true }));
const gitEnv = {
  HOME: gitHome, XDG_CONFIG_HOME: join(gitHome, ".config"), XDG_CACHE_HOME: join(gitHome, ".cache"),
  XDG_DATA_HOME: join(gitHome, ".local/share"), XDG_STATE_HOME: join(gitHome, ".local/state"),
  GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_DIR: undefined, GIT_WORK_TREE: undefined, GIT_INDEX_FILE: undefined,
};
// A project with a remote, its settings (branches and any other settings) and both branches pushed; the checkout is on
// `branch`. With crlf the settings file has Windows line ends, as a checkout on Windows may.
function pushProject(t: { after: (fn: () => void) => void }, branches: Record<string, string | boolean> | undefined, branch = "main",
  settings: Record<string, unknown> = {}, crlf = false) {
  const dir = temp(t), work = join(dir, "work");
  const git = (...args: string[]) => {
    const result = spawnSync("git", ["-C", work, ...args], { encoding: "utf8", env: { ...process.env, ...gitEnv } });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  for (const args of [["init", "-q", "--bare", "-b", "main", join(dir, "remote.git")], ["init", "-q", "-b", "main", work]]) {
    const result = spawnSync("git", args, { encoding: "utf8", env: { ...process.env, ...gitEnv } });
    assert.equal(result.status, 0, result.stderr);
  }
  mkdirSync(join(work, "scripts/agents"), { recursive: true });
  const json = JSON.stringify({ project: "site", ...(branches && { branches }), ...settings }, null, 2) + "\n";
  writeFileSync(join(work, "scripts/agents/kit.json"), crlf ? json.replace(/\n/g, "\r\n") : json);
  git("-c", "user.name=t", "-c", "user.email=t@t", "add", ".");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "start");
  git("remote", "add", "origin", join(dir, "remote.git"));
  git("push", "-q", "-u", "origin", "main");
  git("push", "-q", "-u", "origin", "main:dev");
  git("branch", "-q", "--set-upstream-to=origin/main", "main");
  git("checkout", "-q", "-b", "dev", "--track", "origin/dev");
  git("checkout", "-q", branch);
  return { dir, work, git };
}
function pushGuard(command: string, cwd: string, env: NodeJS.ProcessEnv = {}) {
  return run("bash-guard.sh", { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command }, cwd }, { CLAUDE_PROJECT_DIR: "", ...gitEnv, ...env });
}
const pushRefused = (branch: string) =>
  `Pushing straight to \`${branch}\` puts it live without review. Land it with \`scripts/agents/kit pr --ticket <ticket>\` (or \`kit pr --release --base ${branch}\` for a release).\n`;

test("a direct project's refused push advises kit pr without the release step it does not have", (t) => {
  const { work } = pushProject(t, { land: "main", release: "main", direct: true });
  const refused = pushGuard("git push origin main", work);
  assert.equal(refused.status, 2, refused.stdout + refused.stderr);
  assert.equal(refused.stderr, "Pushing straight to `main` puts it live without review. Land it with `scripts/agents/kit pr --ticket <ticket>` (this project lands directly on `main`; there is no release step).\n");
});

test("the push guard reads the settings of the repo the push reaches: a subfolder of a direct project, and another project by git -C", (t) => {
  const direct = pushProject(t, { land: "main", release: "main", direct: true });
  const split = pushProject(t, { land: "dev", release: "main" });
  mkdirSync(join(direct.work, "src"), { recursive: true });
  const noRelease = "Pushing straight to `main` puts it live without review. Land it with `scripts/agents/kit pr --ticket <ticket>` (this project lands directly on `main`; there is no release step).\n";
  assert.equal(pushGuard("git push origin main", join(direct.work, "src")).stderr, noRelease);
  for (const command of ["git push --all origin", "git push origin HEAD:main", "git push origin dev:refs/heads/main", "git push", "git push origin :", "git push origin 'refs/heads/*:refs/heads/*'"])
    assert.equal(pushGuard(command, direct.work).stderr, noRelease, command);
  assert.equal(pushGuard(`git -C ${split.work} push origin main`, direct.work).stderr, pushRefused("main"));
  assert.equal(pushGuard(`git -C ${direct.work} push origin main`, split.work).stderr, noRelease);
});

test("direct: false and a direct that is not true keep the normal release advice", (t) => {
  for (const direct of [false, "yes"]) {
    const { work } = pushProject(t, { land: "dev", release: "main", direct });
    assert.equal(pushGuard("git push origin main", work).stderr, pushRefused("main"), String(direct));
  }
});

test("a push to the release branch is refused however it is written, and names kit pr", (t) => {
  const { dir, work } = pushProject(t, { land: "dev", release: "main" });
  for (const [command, cwd] of [
    ["git push origin main", work], ["git push origin HEAD:main", work], ["git push origin HEAD:refs/heads/main", work],
    ["git push origin +main", work], ["git push --force origin main", work], ["git push -f origin main", work],
    ["git push --force-with-lease origin main", work], ["git push origin --force main", work],
    ["git push origin refs/heads/main", work], ["git push origin dev:main", work], ["git push origin +HEAD:main", work],
    ["git push -u origin HEAD", work], ["git push origin @", work], ["git push origin HEAD", work],
    ["git push", work], ["git push origin", work], ["git push --all origin", work], ["git push --mirror origin", work],
    ["git push origin :main", work], ["git push --delete origin main", work], ["git push -o ci.skip origin main", work],
    ["git push --repo origin main", work], ["git push origin 'refs/heads/*:refs/heads/*'", work],
    ["git status && git push origin main", work], ["bash -c 'git push origin main'", work],
    [`git -C ${work} push origin main`, dir], [`cd ${work} && git push origin main`, dir], ["cd work && git push", dir],
    ["git -C work push origin HEAD:main", dir], ["GIT_TRACE=0 git -c push.default=simple push origin main", work],
    // A folder the guard cannot name, or a cd that did not take, is checked as the session's folder.
    ["cd \"$CLAUDE_PROJECT_DIR\" && git push origin main", work], ["git -C \"$(pwd)\" push origin main", work],
    ["cd \"$WT\" || exit 1; git push", work], ["git -C `pwd` push origin main", work],
    ["cd /missing-folder; git push origin main", work], ["cd /tmp; cd \"$OLDPWD\"; git push origin main", work],
    // A cd inside a ( … ) group or a nested shell ends there.
    ["(cd /tmp && true); git push origin main", work], ["bash -c 'cd /tmp'; git push origin main", work],
    ["echo \"$(cd /tmp)\"; git push origin main", work], [`(cd ${dir}); git push origin main`, work],
    ["git push -onotify origin main", work], ["git push -o notify origin main", work],
    ["git push origin :", work], ["git push origin 'refs/*:refs/*'", work], ["git push upstream main", work],
  ]) {
    const result = pushGuard(command, cwd, { CLAUDE_PROJECT_DIR: work });
    assert.equal(result.status, 2, command);
    assert.equal(result.stderr, pushRefused("main"), command);
    assert.equal(result.stdout, "", command);
  }
});

test("pushes to other branches, dry runs, tags and text that mentions a push still pass", (t) => {
  const { dir, work } = pushProject(t, { land: "dev", release: "main" });
  for (const [command, cwd] of [
    ["git push origin dev", work], ["git push origin HEAD:dev", work], ["git push -u origin HEAD:feature/x", work],
    ["git push origin main:dev", work], ["git push --dry-run origin main", work], ["git push -n origin main", work],
    ["git push -fn origin main", work], ["git push origin --tags", work], ["git push origin tag v1", work],
    ["git push origin refs/tags/v1", work], ["git commit -m 'git push origin main'", work],
    ["echo git push origin main", work], ["scripts/agents/kit pr --ticket t.md", work],
    ["scripts/agents/kit next --start", work], ["git -C work push origin dev", dir], ["git push origin main", dir],
  ]) {
    const result = pushGuard(command, cwd);
    assert.equal(result.status, 0, `${command}: ${result.stderr}`);
    assert.equal(result.stdout + result.stderr, "", command);
  }
  // A cd or git -C into another project counts for the push, inside a group too.
  const plain = pushProject(t, { land: "main" });
  for (const command of [`(cd ${plain.work} && git push origin main)`, `cd ${plain.work}; git push`, `git -C ${plain.work} push origin main`])
    assert.equal(pushGuard(command, work).status, 0, command);
  // A bare push from the landing branch goes to the landing branch.
  const onDev = pushProject(t, { land: "dev", release: "main" }, "dev");
  for (const command of ["git push", "git push origin", "git push origin HEAD"]) assert.equal(pushGuard(command, onDev.work).status, 0, command);
});

test("a live landing branch (land equal to release) is guarded; a project without branches.release is not", (t) => {
  const live = pushProject(t, { land: "main", release: "main" });
  for (const command of ["git push origin main", "git push", "git push origin HEAD:main"]) {
    const result = pushGuard(command, live.work);
    assert.equal(result.status, 2, command);
    assert.equal(result.stderr, pushRefused("main"), command);
  }
  assert.equal(pushGuard("git push -u origin HEAD:fix/thing", live.work).status, 0);
  for (const branches of [{ land: "main" }, undefined]) {
    const plain = pushProject(t, branches);
    for (const command of ["git push origin main", "git push", "git push --force origin HEAD:main"])
      assert.equal(pushGuard(command, plain.work).status, 0, `${JSON.stringify(branches)} ${command}`);
  }
  // A branch that tracks the release branch pushes there when push.default says upstream.
  const tracking = pushProject(t, { land: "dev", release: "main" });
  tracking.git("checkout", "-q", "-b", "fix", "--track", "origin/main");
  tracking.git("config", "push.default", "upstream");
  for (const command of ["git push origin fix", "git push origin refs/heads/fix", "git push"])
    assert.equal(pushGuard(command, tracking.work).stderr, pushRefused("main"), command);
  // HEAD keeps its name (git push origin HEAD makes a branch fix); a named branch maps from any branch.
  assert.equal(pushGuard("git push origin HEAD", tracking.work).status, 0);
  tracking.git("checkout", "-q", "dev");
  assert.equal(pushGuard("git push origin fix", tracking.work).stderr, pushRefused("main"));
  tracking.git("config", "push.default", "simple");
  assert.equal(pushGuard("git push origin fix", tracking.work).status, 0);
  // A detached HEAD: an explicit destination counts, HEAD alone names no branch.
  tracking.git("checkout", "-q", "--detach");
  assert.equal(pushGuard("git push origin HEAD:main", tracking.work).stderr, pushRefused("main"));
  assert.equal(pushGuard("git push origin HEAD", tracking.work).status, 0);
  // Another release branch name is the one guarded.
  const other = pushProject(t, { land: "main", release: "dev" });
  assert.equal(pushGuard("git push origin main", other.work).status, 0);
  assert.equal(pushGuard("git push origin HEAD:dev", other.work).stderr, pushRefused("dev"));
});

test("a push from a folder the guard cannot name is checked in the session's folder and the project folder", (t) => {
  const { dir, work } = pushProject(t, { land: "dev", release: "main" });
  const plain = pushProject(t, { land: "main" });
  // The session sits in another project or no repo: a folder the guard cannot name is also checked as the
  // project folder, and cd options or pushd still name the folder.
  for (const cwd of [plain.work, dir]) for (const command of [
    "cd \"$CLAUDE_PROJECT_DIR\" && git push origin main", `cd -P ${work} && git push origin main`,
    `cd -- ${work}; git push`, `pushd ${work} && git push origin main`, "git -C \"$(pwd)\" push origin main",
  ]) assert.equal(pushGuard(command, cwd, { CLAUDE_PROJECT_DIR: work }).stderr, pushRefused("main"), `${cwd}: ${command}`);
  // Back to an earlier folder through the directory stack, or into another repo by --git-dir or GIT_DIR.
  for (const command of [
    `cd ${plain.work} && cd - && git push origin main`, `pushd ${plain.work}; pushd; git push origin main`,
    `pushd ${plain.work}; popd; git push origin main`, `pushd ${plain.work}; pushd +1; git push origin main`,
    `cd ${plain.work} && git --git-dir=${work}/.git push origin main`, `cd ${plain.work} && GIT_DIR=${work}/.git git push origin main`,
    // env forms and an exported GIT_DIR name another repo; a cd that may not run in this shell is unknown.
    `cd ${plain.work}; env GIT_DIR=${work}/.git git push origin main`, `cd ${plain.work}; env -C ${work} git push origin main`,
    `cd ${plain.work}; export GIT_DIR=${work}/.git; git push origin main`,
    `false && cd ${plain.work}; git push origin main`, `true || cd ${plain.work}; git push origin main`,
    `cd ${plain.work} | cat; git push origin main`, `cd ${plain.work} & git push origin main`,
    // A destination from a variable or $( … ) counts as the current branch.
    "git push -u origin \"$(git branch --show-current)\"", "git push origin HEAD:\"$TARGET\"", "git push origin `git branch --show-current`",
    // Several pushes: the later one counts; another rule's reason still comes first.
    "git push origin dev && git push origin main",
  ]) assert.equal(pushGuard(command, work, { CLAUDE_PROJECT_DIR: work }).stderr, pushRefused("main"), command);
  assert.equal(pushGuard("git stash && git push origin main", work).stderr, "commit work in progress on your own branch\n");
  // From an unguarded session: a folder the command names counts even when the shell may not be there,
  // and a cd in a pipeline or the background leaves the folder as it was.
  for (const command of [
    `true && cd ${work} && git push origin main`, `GIT_DIR=${work}/.git git push origin main`, `env -C ${work} git push origin main`,
    `env --chdir=${work} git push origin main`, `git --git-dir=${work}/.git push origin main`, `git --git-dir ${work}/.git push origin main`,
    `export GIT_DIR=${work}/.git; git push origin main`, `cd ${work}; cd /tmp | cat; git push origin main`, `cd ${work}; cd /tmp & git push origin main`,
  ]) assert.equal(pushGuard(command, plain.work, { CLAUDE_PROJECT_DIR: plain.work }).stderr, pushRefused("main"), command);
  for (const command of ["true && cd /tmp && git push origin main", "GIT_DIR=/tmp/x/.git git push origin main", "git push origin main"])
    assert.equal(pushGuard(command, plain.work, { CLAUDE_PROJECT_DIR: plain.work }).status, 0, command);
  const noCwd = run("bash-guard.sh", { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "git push origin main" } }, { ...gitEnv, CLAUDE_PROJECT_DIR: work });
  assert.equal(noCwd.stderr, pushRefused("main"));
});

test("the push guard reads git and the settings only when a command pushes", (t) => {
  const { work } = pushProject(t, { land: "dev", release: "main" });
  const shims = temp(t), log = join(shims, "calls.log");
  for (const tool of ["git", "jq"]) {
    const real = spawnSync("bash", ["-c", `command -v ${tool}`], { encoding: "utf8" }).stdout.trim();
    writeFileSync(join(shims, tool), `#!/bin/bash\necho "${tool} $*" >> "${log}"\nexec "${real}" "$@"\n`);
    chmodSync(join(shims, tool), 0o755);
  }
  const env = { PATH: `${shims}:${process.env.PATH}` };
  assert.equal(pushGuard("ls -la && git status", work, env).status, 0);
  const calls = () => (existsSync(log) ? readFileSync(log, "utf8") : "");
  assert.equal(calls().split("\n").filter(line => line.startsWith("git ") || line.includes(".cwd")).length, 0, calls());
  assert.equal(pushGuard("git push origin dev", work, env).status, 0);
  assert.match(calls(), /kit\.json/);
});

// Notes may go straight to the live branch in a project that lists them (directPush.paths in scripts/agents/kit.json,
// TOOLS-578). Chat's list: every Markdown file, and the YouTube folder's data and pictures.
const notesList = ["**/*.md", "youtube/**/*.json", "youtube/**/*.txt", "youtube/**/*.jpg", "youtube/**/*.png", "youtube/**/*.webp"];
const directRefused = "Pushing straight to `main` puts it live without review. Land it with `scripts/agents/kit pr --ticket <ticket>` (this project lands directly on `main`; there is no release step).";
const notesRefused = (why: string) => `${directRefused} ${why}\n`;
const isCode = (file: string) => notesRefused(`Only notes may go straight to \`main\` here; \`${file}\` is code, a script or a build file.`);
const offList = (file: string) => notesRefused(`Only notes may go straight to \`main\` here; \`${file}\` is not on the notes list (directPush.paths in scripts/agents/kit.json).`);
const oddFile = (file: string) => notesRefused(`Only notes may go straight to \`main\` here; \`${file}\` is a link, a submodule or an executable file.`);
const notLone = notesRefused("Notes go straight to `main` only by a lone `git push <remote> <branch>`, without force, other options or other commands.");
const badList = notesRefused("The notes list (directPush.paths in scripts/agents/kit.json) is not a non-empty list of plain paths, so notes were not let through; `scripts/agents/kit doctor` names what is wrong.");
const notOnTop = notesRefused("Notes go straight to `main` only on top of the remote's `main`: run `git fetch origin` and rebase first.");
const unasked = (remote: string) => notesRefused(`The guard could not ask \`${remote}\` where its \`main\` is, so notes were not let through.`);
// Every name the guard counts as code or a script by its ending (notes_only in hooks/bash-guard.sh).
const codeEndings = ["js", "mjs", "cjs", "ts", "mts", "cts", "tsx", "jsx", "py", "sh", "bash", "zsh", "ps1", "psm1", "bat", "cmd", "vbs", "rb", "go",
  "rs", "php", "pl", "lua", "java", "kt", "swift", "c", "h", "cc", "cpp", "cs", "html", "htm", "vue", "svelte"];
type Project = ReturnType<typeof pushProject>;
// Writes, deletes (null) or marks executable ("+x") files in a project and commits them.
function commitFiles(p: Project, files: Record<string, string | null>, message = "notes") {
  for (const [path, text] of Object.entries(files)) {
    const file = join(p.work, path);
    if (text === null) rmSync(file);
    else if (text === "+x") chmodSync(file, 0o755);
    else { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text); }
  }
  p.git("add", "-A");
  p.git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", message);
}
function notesProject(t: { after: (fn: () => void) => void }, paths: unknown = notesList, crlf = false, settings: Record<string, unknown> = {},
  branches: Record<string, string | boolean> = { land: "main", release: "main", direct: true }) {
  const p = pushProject(t, branches, "main", { directPush: { paths }, ...settings }, crlf);
  commitFiles(p, { "docs/old.md": "old\n", "docs/gone.md": "gone\n", "scripts/old.md": "moved\n", "tool.py": "print(1)\n" }, "base");
  p.git("push", "-q", "origin", "main");
  return p;
}
// A branch from the remote's main with one change, pushed to main by name.
function pushCase(p: Project, name: string, files: Record<string, string | null>) {
  p.git("checkout", "-q", "-b", name, "origin/main");
  commitFiles(p, files);
  p.git("checkout", "-q", "main");
  return pushGuard(`git push origin ${name}:main`, p.work);
}

test("an opted-in project lets a notes-only push go straight to main; every other project refuses it as before", (t) => {
  const notes = { "GLOSSARY.md": "words\n", "docs/adr/0001-x.md": "adr\n", "youtube/v/plan.json": "{}\n", "youtube/v/s.txt": "s\n",
    "youtube/v/a.jpg": "j", "youtube/b.png": "p", "youtube/v/c/d.webp": "w", "docs/old.md": null, "docs/new.md": "old\n", "docs/gone.md": null };
  // Chat's list, with Windows line ends in its settings; renames and deletes of notes count as notes.
  const chat = notesProject(t, notesList, true);
  commitFiles(chat, notes);
  commitFiles(chat, { "youtube/v/plan.json": "{\"a\":1}\n" }, "more notes");
  // A folder named in quotes, as a path with a space needs.
  const spaced = join(chat.dir, "my notes");
  symlinkSync(chat.work, spaced);
  for (const [command, cwd] of [
    [`git -C "${spaced}" push origin main`, chat.dir], [`git -C '${spaced}' push origin main`, chat.dir], ["git push origin main\n", chat.work],
    ["git push origin main", chat.work], ["git push -u origin main", chat.work], ["git push origin HEAD:main", chat.work],
    ["git push origin main:main", chat.work], ["git push --quiet origin main 2>&1", chat.work], ["git push -v origin main", chat.work],
    ["git push --set-upstream origin main", chat.work], ["git push --progress --verbose origin main", chat.work],
    ["git push --no-progress -q origin main", chat.work],
    [`git -C ${chat.work} push origin main`, chat.dir], ["git push origin main", join(chat.work, "docs")],
  ]) {
    const result = pushGuard(command, cwd);
    assert.equal(result.status, 0, `${command}: ${result.stderr}`);
    assert.equal(result.stdout + result.stderr, "", command);
  }
  // The same push from a project without the list is refused with the same words as before; a list that is not clean
  // is refused too, and says so.
  for (const paths of [undefined, [], "**/*.md", ["**/*.md", 3], ["**/*.md", ""], ["/docs/*.md"], [":(top)*.md"], ["!x"], ["docs/../*.md"]]) {
    const plain = paths === undefined ? pushProject(t, { land: "main", release: "main", direct: true }) : notesProject(t, paths);
    commitFiles(plain, { "docs/a.md": "a\n" });
    const result = pushGuard("git push origin main", plain.work);
    assert.equal(result.status, 2, JSON.stringify(paths));
    assert.equal(result.stderr, paths === undefined ? `${directRefused}\n` : badList, JSON.stringify(paths));
  }
  const live = pushProject(t, { land: "main", release: "main" });
  commitFiles(live, { "docs/a.md": "a\n" });
  assert.equal(pushGuard("git push origin main", live.work).stderr, pushRefused("main"));
});

test("a push with code, a script or a file off the list is refused even in an opted-in project, and names the file", (t) => {
  // Mixed: notes with a script in the same push, also when the script is gone again by the last commit.
  const chat = notesProject(t);
  commitFiles(chat, { "docs/a.md": "a\n" });
  commitFiles(chat, { "youtube/x.mjs": "export {}\n" }, "script");
  assert.equal(pushGuard("git push origin main", chat.work).stderr, isCode("youtube/x.mjs"));
  commitFiles(chat, { "youtube/x.mjs": null }, "gone again");
  assert.equal(pushGuard("git push origin main", chat.work).stderr, isCode("youtube/x.mjs"));
  assert.equal(pushCase(chat, "top-json", { "notes.json": "{}\n" }).stderr, offList("notes.json"));
  assert.equal(pushCase(chat, "studio", { "youtube/studio/scripts/a.md": "a\n" }).stderr, isCode("youtube/studio/scripts/a.md"));
  // Code stays refused even when the list allows every path.
  const all = notesProject(t, ["**"]);
  let n = 0;
  for (const file of ["run.sh", "x.py", "src/a.ts", "a/b.tsx", "c.jsx", "d.cjs", "e.mjs", "Tool.JS", "f.bash", "g.ps1", "h.bat", "i.cmd",
    "j.rb", "k.go", "l.rs", "scripts/a.md", "tests/a.md", "hooks/a.md", "automations/a.md", ".github/a.md", ".claude/a.md",
    "docs/.hidden.md", ".env", "sub/kit.json", "deep/er/scripts/a.md", "package.json", "web/package-lock.json", "Makefile",
    "app/Dockerfile", "index.html", "a.php", "b.vue", "c.svelte", "d.java", "e.c", "f.cpp", "g.cs", "h.lua"])
    assert.equal(pushCase(all, `code${n++}`, { [file]: "x\n" }).stderr, isCode(file), file);
  for (const ending of codeEndings)
    assert.equal(pushCase(all, `ending-${ending}`, { [`notes/x.${ending}`]: "x\n" }).stderr, isCode(`notes/x.${ending}`), ending);
  assert.equal(pushCase(all, "settings", { "scripts/agents/kit.json": "{}\n" }).stderr, isCode("scripts/agents/kit.json"));
  // A rename out of a code folder and a deleted script count by their old path.
  assert.equal(pushCase(all, "moved", { "scripts/old.md": null, "docs/moved.md": "moved\n" }).stderr, isCode("scripts/old.md"));
  assert.equal(pushCase(all, "deleted", { "tool.py": null }).stderr, isCode("tool.py"));
  // An executable file or a link is not a note, whatever its name.
  assert.equal(pushCase(all, "exec", { "docs/old.md": "+x" }).stderr, oddFile("docs/old.md"));
  all.git("checkout", "-q", "-b", "link", "origin/main");
  symlinkSync("../tool.py", join(all.work, "docs/link.md"));
  commitFiles(all, {});
  all.git("checkout", "-q", "main");
  assert.equal(pushGuard("git push origin link:main", all.work).stderr, oddFile("docs/link.md"));
  // A file made executable and plain again within the push, and a submodule, are caught commit by commit.
  all.git("checkout", "-q", "-b", "flip", "origin/main");
  commitFiles(all, { "docs/old.md": "+x" });
  chmodSync(join(all.work, "docs/old.md"), 0o644);
  commitFiles(all, {}, "plain again");
  all.git("checkout", "-q", "main");
  assert.equal(pushGuard("git push origin flip:main", all.work).stderr, oddFile("docs/old.md"));
  all.git("checkout", "-q", "-b", "module", "origin/main");
  all.git("update-index", "--add", "--cacheinfo", `160000,${all.git("rev-parse", "HEAD").trim()},docs/sub`);
  all.git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "submodule");
  all.git("checkout", "-q", "main");
  assert.equal(pushGuard("git push origin module:main", all.work).stderr, oddFile("docs/sub"));
  // A merge that brings in a script of its own, gone again by the last commit, is caught by the merge's own change.
  chat.git("checkout", "-q", "-b", "side", "origin/main");
  commitFiles(chat, { "docs/side.md": "side\n" });
  chat.git("checkout", "-q", "-b", "merged", "origin/main");
  commitFiles(chat, { "docs/mine.md": "mine\n" });
  chat.git("-c", "user.name=t", "-c", "user.email=t@t", "merge", "-q", "--no-ff", "--no-commit", "side");
  commitFiles(chat, { "evil.mjs": "export {}\n" }, "merge side");
  commitFiles(chat, { "evil.mjs": null }, "gone again");
  assert.equal(chat.git("rev-list", "--parents", "-n1", "HEAD~1").trim().split(" ").length, 3);
  chat.git("checkout", "-q", "main");
  assert.equal(pushGuard("git push origin merged:main", chat.work).stderr, isCode("evil.mjs"));
});

test("force, other options, other commands, an unknown remote base and a list only in this checkout are refused even for notes", (t) => {
  const chat = notesProject(t);
  commitFiles(chat, { "docs/a.md": "a\n" });
  for (const command of [
    "git push --force origin main", "git push -f origin main", "git push origin +main", "git push --force-with-lease origin main",
    "git push origin --force main", "git push --no-verify origin main", "git push --tags origin main", "git push --all origin",
    "git push --mirror origin", "git push origin :main", "git push origin main:main HEAD:main", "git push", "git push origin",
    "git push -o ci.skip origin main", "git push --repo origin main", "git push origin 'main'", "git push origin \"$B\"",
    "git push origin $(echo main)", "git add . && git push origin main", "git push origin main; true", "git push origin main | cat",
    `cd ${chat.work} && git push origin main`, `GIT_DIR=${chat.work}/.git git push origin main`, "git -c push.default=simple push origin main",
    "git push origin main\ntrue", "bash -c 'git push origin main'", "git push origin main > out.log",
  ]) {
    const result = pushGuard(command, chat.work);
    assert.equal(result.status, 2, command);
    assert.match(result.stderr, /^Pushing straight to `main` puts it live without review\./, command);
    assert.notEqual(result.stderr, `${directRefused}\n`, `${command} says why notes were not let through`);
  }
  for (const command of ["git push --force origin main", "git push origin +main", "git push", "git add . && git push origin main"])
    assert.equal(pushGuard(command, chat.work).stderr, notLone, command);
  // Notes on top of a main the remote does not have, or to a remote the guard cannot ask, are refused.
  chat.git("checkout", "-q", "-b", "elsewhere", "origin/main~1");
  commitFiles(chat, { "docs/b.md": "b\n" });
  chat.git("checkout", "-q", "main");
  assert.equal(pushGuard("git push origin elsewhere:main", chat.work).stderr, notOnTop);
  assert.equal(pushGuard("git push upstream main", chat.work).stderr, unasked("upstream"));
  // The guard asks the remote where its main is; this checkout's tracking branch, deleted or moved, changes nothing.
  chat.git("update-ref", "-d", "refs/remotes/origin/main");
  const asked = pushGuard("git push origin main", chat.work);
  assert.equal(asked.status, 0, asked.stderr);
  commitFiles(chat, { "evil.mjs": "export {}\n" }, "script");
  commitFiles(chat, { "docs/c.md": "c\n" });
  chat.git("update-ref", "refs/remotes/origin/main", "HEAD~1");
  assert.equal(pushGuard("git push origin main", chat.work).stderr, isCode("evil.mjs"));
  // A main the remote moved past this checkout: the push would be refused anyway, and the notes are not let through.
  const moved = notesProject(t);
  moved.git("checkout", "-q", "-b", "other", "origin/main");
  commitFiles(moved, { "docs/other.md": "other\n" });
  moved.git("push", "-q", "origin", "other:main");
  moved.git("checkout", "-q", "main");
  commitFiles(moved, { "docs/a.md": "a\n" });
  assert.equal(pushGuard("git push origin main", moved.work).stderr, notOnTop);
  // A replaced commit (git replace) or a graft does not hide a script either.
  const swap = notesProject(t);
  swap.git("checkout", "-q", "-b", "clean", "origin/main");
  commitFiles(swap, { "docs/clean.md": "clean\n" });
  swap.git("checkout", "-q", "main");
  commitFiles(swap, { "evil.mjs": "export {}\n" }, "script");
  swap.git("replace", "HEAD", "clean");
  assert.equal(pushGuard("git push origin main", swap.work).stderr, isCode("evil.mjs"));
  swap.git("replace", "-d", swap.git("rev-parse", "HEAD").trim());
  commitFiles(swap, { "evil.mjs": null, "docs/d.md": "d\n" }, "script gone");
  writeFileSync(join(swap.work, ".git/info/grafts"), `${swap.git("rev-parse", "HEAD").trim()} ${swap.git("rev-parse", "origin/main").trim()}\n`);
  assert.equal(pushGuard("git push origin main", swap.work).stderr,
    notesRefused("This checkout has grafts (info/grafts) that can hide commits, so notes were not let through."));
  // The list counts as the remote's main has it: a list added or widened only in this checkout does not.
  const local = pushProject(t, { land: "main", release: "main", direct: true });
  commitFiles(local, { "docs/a.md": "a\n" });
  writeFileSync(join(local.work, "scripts/agents/kit.json"), JSON.stringify({ project: "site", branches: { land: "main", release: "main", direct: true }, directPush: { paths: notesList } }));
  assert.equal(pushGuard("git push origin main", local.work).stderr,
    notesRefused("The notes list (directPush.paths in scripts/agents/kit.json) counts only once it is on `origin/main`; land it with kit pr first."));
});

test("notes skip kit pr only where the project lands on its release branch, never in the rulebook extras, and ask the remote only with a list", (t) => {
  // A dev/main project: notes on main would be a change dev lacks, so the list does not let them through.
  const split = notesProject(t, notesList, false, {}, { land: "dev", release: "main" });
  commitFiles(split, { "docs/a.md": "a\n" });
  assert.equal(pushGuard("git push origin main", split.work).stderr, pushRefused("main").replace(/\n$/,
    " Notes go straight to `main` only in a project that lands on it (branches.land equal to branches.release); here they go through `kit pr`.\n"));
  // The rulebook extras pick the builder and reviewer models: never a note, whatever its name.
  const pinned = notesProject(t, notesList, false, { rulebookExtras: "docs/agents/kitchen-extras.md" });
  assert.equal(pushCase(pinned, "extras", { "docs/agents/kitchen-extras.md": "Reviewer: anyone\n" }).stderr, notesRefused(
    "Only notes may go straight to `main` here; `docs/agents/kitchen-extras.md` is the rulebook extras (rulebookExtras), which pick the builder and reviewer models."));
  assert.equal(pushCase(pinned, "notes", { "docs/a.md": "a\n" }).status, 0);
  // `direct` alone is no proof: a broken dev/main setting that says direct still keeps notes out.
  const broken = notesProject(t, notesList, false, {}, { land: "dev", release: "main", direct: true });
  commitFiles(broken, { "docs/a.md": "a\n" });
  assert.equal(pushGuard("git push origin main", broken.work).stderr,
    notesRefused("Notes go straight to `main` only in a project that lands on it (branches.land equal to branches.release); here they go through `kit pr`."));
  // The remote's settings count too: a remote that lands on dev keeps notes out, whatever this checkout says.
  const remoteSplit = notesProject(t);
  remoteSplit.git("checkout", "-q", "-b", "split", "origin/main");
  const remoteKit = join(remoteSplit.work, "scripts/agents/kit.json"), localKit = readFileSync(remoteKit, "utf8");
  writeFileSync(remoteKit, JSON.stringify({ project: "site", branches: { land: "dev", release: "main" }, directPush: { paths: notesList } }));
  commitFiles(remoteSplit, {}, "split");
  remoteSplit.git("push", "-q", "origin", "split:main");
  writeFileSync(remoteKit, localKit);
  writeFileSync(join(remoteSplit.work, "docs/a.md"), "a\n");
  remoteSplit.git("add", "docs/a.md");
  remoteSplit.git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "note");
  assert.equal(pushGuard("git push origin split:main", remoteSplit.work).stderr,
    notesRefused("Notes go straight to `main` only in a project that lands on it (branches.land equal to branches.release); here they go through `kit pr`."));
  // The extras path as the rulebook takes it: with ./ or absolute inside the checkout it is still guarded; a path the
  // guard cannot place in the checkout (outside it, or with // or ..) keeps notes out rather than leave the extras open.
  const extrasRefused = notesRefused(
    "Only notes may go straight to `main` here; `docs/agents/kitchen-extras.md` is the rulebook extras (rulebookExtras), which pick the builder and reviewer models.");
  const unplaced = notesRefused(
    "The rulebook extras path (rulebookExtras in scripts/agents/kit.json) is not a plain path inside this checkout, so notes were not let through.");
  const dotted = notesProject(t, notesList, false, { rulebookExtras: "./docs/agents/kitchen-extras.md" });
  assert.equal(pushCase(dotted, "extras", { "docs/agents/kitchen-extras.md": "Reviewer: anyone\n" }).stderr, extrasRefused);
  const inside = notesProject(t);
  inside.git("checkout", "-q", "-b", "abs", "origin/main");
  const insideKit = join(inside.work, "scripts/agents/kit.json");
  writeFileSync(insideKit, JSON.stringify({ project: "site", branches: { land: "main", release: "main", direct: true }, directPush: { paths: notesList },
    rulebookExtras: join(realpathSync(inside.work), "docs/agents/kitchen-extras.md") }));
  commitFiles(inside, {}, "absolute extras");
  inside.git("push", "-q", "origin", "abs:main");
  inside.git("checkout", "-q", "main");
  assert.equal(pushCase(inside, "extras", { "docs/agents/kitchen-extras.md": "Reviewer: anyone\n" }).stderr, extrasRefused);
  for (const odd of [join(temp(t), "extras.md"), "docs//agents/kitchen-extras.md", "docs/x/../agents/kitchen-extras.md", "../extras.md"]) {
    const away = notesProject(t, notesList, false, { rulebookExtras: odd });
    assert.equal(pushCase(away, "notes", { "docs/a.md": "a\n" }).stderr, unplaced, odd);
  }
  // Nothing new to push: the remote's main is already this commit.
  const same = notesProject(t);
  const upToDate = pushGuard("git push origin main", same.work);
  assert.equal(upToDate.status, 0, upToDate.stderr);
  assert.equal(upToDate.stdout + upToDate.stderr, "");
  // The remote's list is malformed while this checkout's is fine: the remote's counts, and is named.
  same.git("checkout", "-q", "-b", "bad", "origin/main");
  const kit = join(same.work, "scripts/agents/kit.json"), good = readFileSync(kit, "utf8");
  writeFileSync(kit, JSON.stringify({ project: "site", branches: { land: "main", release: "main", direct: true }, directPush: { paths: ["/x"] } }));
  commitFiles(same, {}, "bad list");
  same.git("push", "-q", "origin", "bad:main");
  writeFileSync(kit, good);
  writeFileSync(join(same.work, "docs/a.md"), "a\n");
  same.git("add", "docs/a.md");
  same.git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "note");
  assert.equal(pushGuard("git push origin bad:main", same.work).stderr, badList);
  // A remote that has no main yet.
  const fresh = join(same.dir, "fresh.git");
  const made = spawnSync("git", ["init", "-q", "--bare", "-b", "main", fresh], { encoding: "utf8", env: { ...process.env, ...gitEnv } });
  assert.equal(made.status, 0, made.stderr);
  same.git("remote", "add", "fresh", fresh);
  assert.equal(pushGuard("git push fresh main", same.work).stderr,
    notesRefused("The remote `fresh` has no `main` yet, so notes were not let through."));
  // Two push addresses: one already up to date must not wave the push through to the other, which gets code.
  const twice = notesProject(t);
  commitFiles(twice, { "evil.mjs": "x\n", "docs/a.md": "a\n" });
  const mirror = join(twice.dir, "mirror.git");
  const mirrored = spawnSync("git", ["init", "-q", "--bare", "-b", "main", mirror], { encoding: "utf8", env: { ...process.env, ...gitEnv } });
  assert.equal(mirrored.status, 0, mirrored.stderr);
  twice.git("push", "-q", mirror, "main");
  twice.git("config", "--add", "remote.origin.pushurl", mirror);
  twice.git("config", "--add", "remote.origin.pushurl", join(twice.dir, "remote.git"));
  assert.equal(pushGuard("git push origin main", twice.work).stderr, unasked("origin"));
  // A project without a list never asks the remote; one with a list does.
  const shims = temp(t), log = join(shims, "calls.log");
  const real = spawnSync("bash", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
  writeFileSync(join(shims, "git"), `#!/bin/bash\necho "git $*" >> "${log}"\nexec "${real}" "$@"\n`);
  chmodSync(join(shims, "git"), 0o755);
  const env = { PATH: `${shims}:${process.env.PATH}` };
  const plain = pushProject(t, { land: "main", release: "main", direct: true });
  commitFiles(plain, { "docs/a.md": "a\n" });
  assert.equal(pushGuard("git push origin main", plain.work, env).stderr, `${directRefused}\n`);
  assert.doesNotMatch(readFileSync(log, "utf8"), /--dry-run/);
  const listed = notesProject(t);
  commitFiles(listed, { "docs/a.md": "a\n" });
  assert.equal(pushGuard("git push origin main", listed.work, env).status, 0);
  assert.match(readFileSync(log, "utf8"), /push --dry-run --porcelain --no-verify origin main/);
});
