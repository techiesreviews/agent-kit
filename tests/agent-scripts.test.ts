import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs, { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
// @ts-expect-error The agent helper is plain JavaScript without declarations.
import { plainEnglish, reviewBrief, reviewComplete, reviewFormat } from "../review-brief.mjs";
import { nextTalkStyle, talkStyleLine } from "../brief-lib.mjs";
// @ts-expect-error The agent helper is plain JavaScript without declarations.
import { unitSummary } from "../unit-summary.mjs";
// @ts-expect-error The agent helper is plain JavaScript without declarations.
import { agentInvocation, buildContract, buildContractWithStyle, claudeResult, codexModelMatches, grokOutOfCredit, grokResult, liveRunner, opencodeAdapter, opencodeCommands, opencodeErrorProblem, opencodeExport, opencodeExportTimeout, opencodeReviewEnv, opencodeRunHelp, opencodeOutOfCredit, opencodeResult, opencodeReviewAgent, opencodeStartTimeout, opencodeReviewConfig, opencodeUsageLimit, modelRefusedProblem, outOfCreditProblem, parseAgentArgs, plainCode, refusedOutright, sessionObserver, reviewBase, usageLimitProblem } from "../agent-run.mjs";
// @ts-expect-error The agent helper is plain JavaScript without declarations.
import { inferCli, reviewFamily } from "../model-names.mjs";
// @ts-expect-error The agent helper is plain JavaScript without declarations.
import { checkReviewBudget, isoWeek, releaseReviewBudget, reserveReviewBudget } from "../review-budget.mjs";
// @ts-expect-error The agent helper is plain JavaScript without declarations.
import { durationMilliseconds, killGroup } from "../sol-run.mjs";
// @ts-expect-error The agent helper is plain JavaScript without declarations.
import { kitStateDir } from "../kit-lib.mjs";
// The test environment (a temporary HOME, no lock settings from the shell): this file starts agent runs or kit doctor.
import { insideKitPrLock } from "./support/kit-env.ts";
import { loadLimit } from "./support/machine-load.ts";
// The opt-in API route is read from the environment: these tests run with it off, whatever the shell exports.
delete process.env.KIT_API_KEY_FILE; delete process.env.KIT_API_CONFIG_DIR;

test("agent options preserve defaults, infer Claude aliases, and respect explicit overrides", () => {
  for (const kind of ["build", "review"]) {
    assert.deepEqual(parseAgentArgs([kind, "/work tree", "brief.md"]), {
      kind, worktree: "/work tree", brief: "brief.md", model: "claude-opus-5-5", cli: "claude", effort: kind === "review" ? "high" : "medium",
    });
  }
  for (const [kind, variable] of [["review", "ASE_REVIEW_MODEL"], ["build", "ASE_BUILD_MODEL"]]) {
    const options = parseAgentArgs([kind, ".", "brief"], { [variable]: "gpt-6.1-sol" });
    assert.equal(options.model, "gpt-6.1-sol");
    assert.equal(options.cli, "codex");
  }
  for (const model of ["claude-opus-5-5", "opus", "sonnet", "haiku", "fable"]) assert.equal(inferCli(model), "claude");
  for (const model of ["gpt-5.5", "gpt-6.1-sol", "o3", "o4-mini", "codex-mini"]) assert.equal(inferCli(model), "codex");
  assert.equal(parseAgentArgs(["build", ".", "brief", "--model", "opus"]).cli, "claude");
  assert.equal(parseAgentArgs(["build", ".", "brief"], { ASE_BUILD_MODEL: "haiku", ASE_REVIEW_MODEL: "gpt-5.5" }).cli, "claude");
  assert.equal(parseAgentArgs(["review", ".", "brief"], { ASE_BUILD_MODEL: "haiku", ASE_REVIEW_MODEL: "gpt-5.5" }).model, "gpt-5.5");
  const options = parseAgentArgs(["review", ".", "brief", "--cli", "codex", "--model", "gpt-5.5", "--effort", "high"], {
    ASE_AGENT_CLI: "claude", ASE_REVIEW_MODEL: "haiku",
  });
  assert.equal(options.cli, "codex");
  assert.equal(options.model, "gpt-5.5");
  assert.equal(options.effort, "high");
  assert.equal(parseAgentArgs(["build", ".", "brief"], { ASE_AGENT_CLI: "claude" }).cli, "claude");
  assert.equal(parseAgentArgs(["build", ".", "brief", "--effort", "ultra"]).effort, "ultra");
  // Reviews run at high effort by default (Lex, 2026-11-13); ASE_REVIEW_EFFORT overrides it, and --effort beats both. Builds keep medium.
  assert.equal(parseAgentArgs(["review", ".", "brief"]).effort, "high");
  assert.equal(parseAgentArgs(["review", ".", "brief"], { ASE_REVIEW_EFFORT: "xhigh" }).effort, "xhigh");
  assert.equal(parseAgentArgs(["review", ".", "brief", "--effort", "low"], { ASE_REVIEW_EFFORT: "xhigh" }).effort, "low");
  assert.equal(parseAgentArgs(["build", ".", "brief"], { ASE_REVIEW_EFFORT: "xhigh" }).effort, "medium");
  assert.throws(() => parseAgentArgs(["review", ".", "brief"], { ASE_REVIEW_EFFORT: "bad level" }), /Invalid effort/);
  for (const flags of [["--model"], ["--cli", "gemini"], ["--effort", "bad level"], ["--unknown", "x"], ["--model", "a", "--model", "b"]]) {
    assert.throws(() => parseAgentArgs(["build", ".", "brief", ...flags]));
  }
  assert.throws(() => parseAgentArgs(["unknown", ".", "brief"]), /Usage/);
  assert.equal(durationMilliseconds("90m"), 5_400_000);
  for (const duration of ["0", "-1", "1.5h", "2147484s"]) assert.throws(() => durationMilliseconds(duration));
});

test("Codex adapter grants build workspace and Git access, keeps review read-only, and trusts vetted hooks", () => {
  for (const kind of ["build", "review"]) {
    const options = parseAgentArgs([kind, "/work tree", "brief", "--model", "gpt-5.5", "--effort", "low"]);
    const call = agentInvocation(options, "/shared git", "/out file.md");
    assert.equal(call.command, "codex");
    assert.deepEqual(call.args, ["exec", "-m", "gpt-5.5", "-c", "model_reasoning_effort=low", "-s", kind === "build" ? "workspace-write" : "read-only",
      ...(kind === "build" ? ["-c", "sandbox_workspace_write.network_access=true", "--add-dir", "/shared git"] : []),
      "--dangerously-bypass-hook-trust", "-C", "/work tree", "-o", "/out file.md", "-"]);
    assert.equal(call.finish("", "model: gpt-5.5\n"), null);
    assert.throws(() => call.finish("", "model: gpt-6.1-sol\n"), /requested model/);
  }
});

test("Claude adapter allows build edits and Bash, denies spawning, and keeps review tools read-only", () => {
  for (const kind of ["build", "review"]) {
    const options = parseAgentArgs([kind, "/work tree", "brief", "--model", "claude-opus-5-5", "--effort", "low"]);
    const call = agentInvocation(options, "/shared git", "/out file.md");
    assert.equal(call.command, "claude");
    assert.equal(call.capture, true);
    assert.deepEqual(call.args, ["-p", "--model", "claude-opus-5-5", "--effort", "low", "--permission-mode", kind === "build" ? "acceptEdits" : "plan",
      ...(kind === "build" ? ["--allowedTools", "Bash", "--disallowedTools", "Task,Agent", "--add-dir", "/shared git"] : ["--tools", "Read,Grep,Glob", "--setting-sources", "", "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}']),
      "--output-format", "json"]);
    assert.deepEqual(call.resume("session"), [...call.args, "--resume", "session"]);
    assert.equal(call.finish(JSON.stringify({ modelUsage: { "claude-opus-5-5": {} }, result: "report" })), "report");
  }
});

test("Claude results require the requested model and permit only Haiku helpers alongside it", () => {
  const json = (models: string[], extra = {}) => JSON.stringify({
    result: "report", modelUsage: Object.fromEntries(models.map(model => [model, {}])), ...extra,
  });
  for (const requested of ["claude-opus-5-5", "opus", "claude-opus-5-5[1m]", "opus[1m]"]) {
    for (const opus of ["claude-opus-5-5", "claude-opus-5-5-20261001"]) {
      assert.equal(claudeResult(json([opus, "claude-haiku-4-5-20251001"]), requested), "report");
      assert.equal(claudeResult(json(["claude-haiku-4-5-20251001"], { model: opus }), requested), "report");
    }
    for (const models of [[], ["claude-haiku-4-5-20251001"], ["claude-sonnet-5-5"],
      ["claude-opus-5-5", "claude-sonnet-5-5"], ["claude-opus-5-5", "claude-haiku-4-5-20251001", "claude-sonnet-5-5"]]) {
      assert.throws(() => claudeResult(json(models), requested), /requested model/);
    }
    assert.throws(() => claudeResult(json(["claude-opus-5-5"], { model: "claude-sonnet-5-5" }), requested), /requested model/);
  }
});

test("Claude context variants retain CLI arguments while verifying the underlying model", () => {
  for (const model of ["claude-opus-4-6[1m]", "opus[1m]", "sonnet[1m]", "haiku[1m]", "fable[1m]"]) {
    const options = parseAgentArgs(["review", ".", "brief", "--model", model]);
    assert.equal(options.cli, "claude");
    const call = agentInvocation(options, "/git", "/out");
    assert.equal(call.args[call.args.indexOf("--model") + 1], model);
    const underlying = model.startsWith("claude-") ? model.slice(0, -4) : `claude-${model.slice(0, -4)}-4-6`;
    for (const actual of [underlying, `${underlying}-20261001`]) {
      assert.equal(call.finish(JSON.stringify({ modelUsage: { [actual]: {} }, result: "report" })), "report");
      assert.equal(call.finish(JSON.stringify({ model: actual, result: "report" })), "report");
    }
    const wrong = model.includes("opus") ? "claude-sonnet-4-5" : "claude-opus-4-5";
    for (const actual of model.startsWith("claude-") ? [wrong, "claude-opus-4-5"] : [wrong]) {
      assert.throws(() => call.finish(JSON.stringify({ model: actual, result: "report" })), /requested model/);
    }
  }
});

test("review bases resolve through git and missing scope is refused", (t) => {
  const wt = mkdtempSync(join(tmpdir(), "ase-review-base-"));
  t.after(() => rmSync(wt, { recursive: true, force: true }));
  const git = reviewRepository(wt);
  assert.throws(() => reviewBase("tiny brief", undefined, wt), /brief has no review scope/);
  assert.equal(reviewBase("Scope: git diff origin/dev...HEAD", undefined, wt), git("rev-parse", "origin/dev").trim());
  assert.equal(reviewBase("git diff origin/dev...HEAD", "HEAD^", wt), git("rev-parse", "HEAD^").trim());
  for (const ref of ["--output=x", "dev; rm -rf /", "-bad"]) assert.throws(() => reviewBase("", ref, wt), /cannot resolve commit ref/);
  assert.equal(parseAgentArgs(["review", wt, "brief", "--base", "HEAD~1", "--out", "/out dir"]).out, "/out dir");
  assert.throws(() => parseAgentArgs(["review", wt, "brief", "--base", "HEAD", "--commit", "HEAD"]), /mutually exclusive/);
});

function reviewRepository(wt: string) {
  const git = (...args: string[]) => {
    const result = spawnSync("git", ["-C", wt, ...args], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  git("init");
  git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-m", "base");
  git("update-ref", "refs/remotes/origin/dev", "HEAD");
  // The brief cites the standards file and the checks named in the reviewed checkout's settings, and its specs command.
  mkdirSync(join(wt, "scripts/agents/project.d"), { recursive: true });
  writeFileSync(join(wt, "scripts/agents/kit.json"), JSON.stringify({ project: "brief", branches: { land: "dev" }, standards: "CODING_STANDARDS.md",
    commands: "scripts/agents/project.d", checks: { check: "npm run check", test: "npm test", lint: "npm run lint" } }));
  writeFileSync(join(wt, "scripts/agents/project.d/specs"), "#!/bin/sh\n", { mode: 0o755 });
  writeFileSync(join(wt, "change.txt"), "reviewed change\n");
  git("add", "change.txt");
  git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "reviewed change");
  return git;
}

test("model verification rejects missing metadata, fallback models and unsuccessful Claude results", () => {
  assert.equal(codexModelMatches("\tmodel: gpt-5.5\n", "gpt-5.5"), true);
  assert.equal(codexModelMatches("model: gpt-5.5\r\n", "gpt-5.5"), true);
  for (const log of ["", "model: gpt-5.5-extra\n", "model: gpt-5.5\nmodel: another\n"]) assert.equal(codexModelMatches(log, "gpt-5.5"), false);
  // Only Codex header blocks name the model; file contents echoed later in the log do not.
  const header = (model: string) => `OpenAI Codex v0.163.0\n--------\nworkdir: /w\nmodel: ${model}\nsession id: 1\n--------\nuser\n`;
  assert.equal(codexModelMatches(`${header("gpt-6.1-sol")}exec\n  model: monaco.editor.ITextModel;\n`, "gpt-6.1-sol"), true);
  assert.equal(codexModelMatches(`${header("gpt-6.1-sol")}work\n${header("gpt-6.1-sol")}more\n`, "gpt-6.1-sol"), true);
  assert.equal(codexModelMatches(`${header("gpt-6.1-sol")}work\n${header("gpt-5.5")}more\n`, "gpt-6.1-sol"), false);
  assert.equal(codexModelMatches(`${header("gpt-5.5")}\n  model: gpt-6.1-sol\n`, "gpt-6.1-sol"), false);
  const json = (models: string[], extra = {}) => JSON.stringify({ result: "report", modelUsage: Object.fromEntries(models.map(model => [model, {}])), ...extra });
  assert.equal(claudeResult(json(["claude-haiku-5-5"]), "claude-haiku-5-5"), "report");
  assert.equal(claudeResult(json(["claude-haiku-5-5-20261001"]), "claude-haiku-5-5"), "report");
  assert.equal(claudeResult(json(["claude-opus-5-5"]), "opus"), "report");
  assert.equal(claudeResult(JSON.stringify({ model: "claude-haiku-5-5", result: "report" }), "claude-haiku-5-5"), "report");
  for (const stdout of ["not JSON", json([]), json(["claude-sonnet-5-5"]), json(["claude-haiku-5-5", "claude-opus-5-5"]),
    json(["claude-haiku-5-5"], { is_error: true }), json(["claude-haiku-5-5"], { subtype: "error_max_turns" }), json(["claude-haiku-5-5"], { result: "" })]) {
    assert.throws(() => claudeResult(stdout, "claude-haiku-5-5"));
  }
});

test("a review model name no rule knows is refused, not sent to Codex, unless the CLI is named", () => {
  for (const model of ["deepseek-v4.1", "opencod/x", "custom-model", "omni"]) {
    assert.equal(inferCli(model), null);
    assert.throws(() => parseAgentArgs(["review", ".", "brief"], { ASE_REVIEW_MODEL: model }),
      (error: Error) => error.message === `unknown review model ${model}; use claude-*, grok-*, gpt-* or opencode/<model>`);
  }
  // A blank model, one that looks like a flag, or one with a line break is invalid before it is named anywhere.
  // (An empty --model value is refused earlier, as an invalid option; an empty ASE_REVIEW_MODEL means the default.)
  assert.throws(() => parseAgentArgs(["review", ".", "brief", "--model", ""]), (error: Error) => error.message === "Invalid option: --model");
  for (const model of [" ", "-x", "foo\nbar", "foo\rbar"]) {
    assert.throws(() => parseAgentArgs(["review", ".", "brief"], { ASE_REVIEW_MODEL: model }), (error: Error) => error.message === "Invalid model", JSON.stringify(model));
  }
  assert.throws(() => parseAgentArgs(["review", ".", "brief", "--model", "-x"]), (error: Error) => error.message === "Invalid model");
  // Codex builds are allowed, so a build model no rule knows still runs there.
  assert.equal(parseAgentArgs(["build", ".", "brief", "--model", "custom-model"]).cli, "codex");
  assert.equal(parseAgentArgs(["review", ".", "brief"], { ASE_AGENT_CLI: "codex", ASE_REVIEW_MODEL: "custom-model" }).cli, "codex");
  assert.equal(parseAgentArgs(["review", ".", "brief", "--cli", "codex", "--model", "custom-model"]).cli, "codex");
});

test("OpenCode runs free models uncounted, counts openai/… as GPT and xai/… as Grok, and refuses other paid models", () => {
  const opencode = (model: string) => parseAgentArgs(["review", ".", "brief"], { ASE_AGENT_CLI: "opencode", ASE_REVIEW_MODEL: model });
  for (const [model, family] of [["opencode/deepseek-v4.1-flash-free", null], ["openrouter/qwen-coder-free", null],
    ["openai/gpt-6.1", "gpt"], ["xai/grok-4.7", "grok"]] as const) {
    assert.equal(opencode(model).cli, "opencode");
    assert.equal(reviewFamily("opencode", model), family);
  }
  for (const model of ["opencode/deepseek-v4.1-flash", "anthropic/claude-opus-5-5", "openrouter/free-tier"]) {
    assert.throws(() => opencode(model), (error: Error) => error.message === `OpenCode model ${model} is paid and has no weekly count; use a -free model, openai/… (counted as gpt) or xai/… (counted as grok)`);
  }
  assert.throws(() => parseAgentArgs(["review", ".", "brief", "--model", "opencode/big-pickle"]), /OpenCode model opencode\/big-pickle is paid/);
  assert.equal(reviewFamily("codex"), "gpt");
  assert.equal(reviewFamily("grok"), "grok");
  assert.equal(reviewFamily("claude"), null);
});

test("Grok adapter runs reviews only, read-only and headless, and resumes its own session", () => {
  for (const model of ["grok-4.7", "grok-4.6"]) assert.equal(inferCli(model), "grok");
  const options = parseAgentArgs(["review", "/work tree", "brief"], { ASE_REVIEW_MODEL: "grok-4.7", ASE_REVIEW_EFFORT: "medium" });
  assert.equal(options.cli, "grok");
  const call = agentInvocation({ ...options, sessionId: "id-1" }, "/shared git", "/out file.md");
  assert.equal(call.command, "grok");
  assert.equal(call.capture, true);
  const shared = ["--prompt-file", "/dev/stdin", "-m", "grok-4.7", "--reasoning-effort", "medium", "--output-format", "json",
    "--sandbox", "read-only", "--tools", "read_file,grep,list_dir", "--no-subagents", "--disable-web-search", "--cwd", "/work tree"];
  assert.deepEqual(call.args, [...shared, "-s", "id-1"]);
  assert.deepEqual(call.resume("id-1"), [...shared, "--resume", "id-1"]);
  assert.ok(!call.args.some((arg: string) => /always-approve|bypass|workspace|search_replace|run_terminal_cmd/.test(arg)));
  assert.equal(call.session(JSON.stringify({ sessionId: "id-1" })), "id-1");
  assert.throws(() => parseAgentArgs(["build", ".", "brief", "--model", "grok-4.7"]), /reviews only/);
  assert.throws(() => parseAgentArgs(["build", ".", "brief", "--cli", "grok"]), /reviews only/);
  assert.throws(() => agentInvocation({ ...options, kind: "build" }, "/git", "/out"), /reviews only/);
});

test("Grok results parse to their text and accept only the requested model with a variant suffix", () => {
  const sample = JSON.stringify({
    text: "REVIEW_STATUS: complete\nDefects: none", stopReason: "end_turn", sessionId: "01a16308-4fe2-7c13-9e28-c176565b915b",
    usage: { input_tokens: 8053, output_tokens: 69 }, num_turns: 1,
    modelUsage: { "grok-4.7-build": { inputTokens: 8053, outputTokens: 69, modelCalls: 1 } },
  });
  assert.equal(grokResult(sample, "grok-4.7"), "REVIEW_STATUS: complete\nDefects: none");
  const json = (models: string[], extra = {}) => JSON.stringify({ text: "report", modelUsage: Object.fromEntries(models.map(model => [model, {}])), ...extra });
  assert.equal(grokResult(json(["grok-4.7"]), "grok-4.7"), "report");
  assert.equal(grokResult(json(["grok-4.7-build"]), "GROK-4.7"), "report");
  assert.throws(() => grokResult(json(["grok-4.70"]), "GROK-4.7"), /requested model/);
  assert.equal(grokResult(json(["grok-4.7-build"], { text: "" }), "grok-4.7"), "");
  for (const models of [[], ["grok-4.6"], ["grok-4.70"], ["gpt-6.1-sol"], ["claude-opus-5-5"], ["grok-4.7-build", "grok-4.6-mini"]]) {
    assert.throws(() => grokResult(json(models), "grok-4.7"), /requested model/);
  }
  assert.throws(() => grokResult(JSON.stringify({ modelUsage: { "grok-4.7-build": {} } }), "grok-4.7"), /no final report/);
  assert.throws(() => grokResult("not JSON", "grok-4.7"));
});

// `opencode run --help`, cut down, from the real OpenCode 2.2.5 and 1.19.5 (2026-11-04).
const opencodeHelpV2 = [
  "USAGE", "  opencode run [flags] [<message...>]", "", "FLAGS",
  "  --session, -s string    Session ID to continue, or to create if it does not exist",
  "  --model, -m string      Model to use in the format provider/model#variant", "  --agent string          Agent to use",
  "  --format choice         Output format (choices: default, json)", "", "GLOBAL FLAGS",
  "  --standalone                                                        Run with a private server instead of the background service",
  "  --server string                                                     Connect to a server URL instead of the background service", ""].join("\n");
const opencodeHelpV1 = [
  "opencode run [message..]", "", "Options:",
  "      --pure         run without external plugins                                          [boolean]",
  "  -s, --session      session id to continue                                                 [string]",
  "      --agent        agent to use                                                           [string]",
  "      --dir          directory to run in, path on remote server if attaching                [string]", ""].join("\n");

test("OpenCode adapter runs reviews only, as a read-only agent, and resumes its own session", () => {
  const model = "opencode/deepseek-v4.1-flash-free";
  assert.equal(inferCli(model), "opencode");
  for (const other of ["opencode", "opencode/", "OpenCode/deepseek-v4.1-flash-free", "deepseek-v4.1-flash-free"]) assert.notEqual(inferCli(other), "opencode");
  const options = parseAgentArgs(["review", "/work tree", "brief"], { ASE_REVIEW_MODEL: model });
  assert.equal(options.cli, "opencode");
  // OpenCode 2 (2.2.5, 2026-11-04) has no --pure or --dir: it runs in the review's folder with a private server
  // (--standalone), so this call's read-only agent reaches it rather than a shared background service.
  const call = opencodeAdapter(options, "/shared git", "/out file.md", () => opencodeHelpV2);
  assert.equal(call.command, "opencode");
  assert.equal(call.capture, true);
  const args = ["run", "--standalone", "--agent", opencodeReviewAgent, "--format", "json", "-m", model];
  assert.deepEqual(call.args, args);
  assert.ok(!call.args.includes("--pure") && !call.args.includes("--dir"), "OpenCode 2 refuses --pure and --dir");
  assert.deepEqual(call.resume("ses_1"), [...args, "--session", "ses_1"]);
  assert.ok(!call.args.some((arg: string) => /auto|yolo|skip-permissions/.test(arg)));
  assert.deepEqual(opencodeCommands(opencodeHelpV2, model, "/work tree").export("ses_1"), ["session", "export", "--standalone", "ses_1"]);
  // An older OpenCode, whose run --help lists --pure and --dir, keeps the arguments it ran with before.
  const legacy = opencodeAdapter(options, "/shared git", "/out file.md", () => opencodeHelpV1);
  const legacyArgs = ["run", "--pure", "--agent", opencodeReviewAgent, "--format", "json", "-m", model, "--dir", "/work tree"];
  assert.deepEqual(legacy.args, legacyArgs);
  assert.deepEqual(legacy.resume("ses_1"), [...legacyArgs, "--session", "ses_1"]);
  assert.deepEqual(opencodeCommands(opencodeHelpV1, model, "/work tree").export("ses_1"), ["export", "--pure", "ses_1"]);
  // No help at all (no OpenCode to start) keeps the older arguments; the call itself then fails as a missing CLI did before.
  assert.deepEqual(opencodeAdapter(options, "/git", "/out", () => null).args, legacyArgs);
  assert.equal(opencodeRunHelp("/", {}, "/no/such/opencode"), null);
  // OpenCode 2 has no switch for plugins, so its run gets an empty config folder of its own, in the run's folder; OpenCode 1 keeps the machine's.
  assert.equal(call.env.XDG_CONFIG_HOME, "/opencode-config");
  assert.equal(legacy.env.XDG_CONFIG_HOME, undefined);
  for (const [key, value] of Object.entries(legacy.env)) assert.equal(call.env[key], value, key);
  // A config file or folder the caller's environment names is dropped on OpenCode 2 (undefined removes the variable).
  for (const key of ["OPENCODE_CONFIG", "OPENCODE_CONFIG_DIR"]) {
    assert.ok(key in call.env && call.env[key] === undefined, key);
    assert.ok(!(key in legacy.env), key);
  }
  // Help that names neither flag, or a probe that failed, stops the review in plain words rather than guessing.
  const neither = /^could not tell how to run this OpenCode read-only: `opencode run --help` lists neither --standalone \(OpenCode 2\) nor --pure \(OpenCode 1\); it said: /;
  assert.throws(() => opencodeAdapter(options, "/git", "/out", () => "Error: unknown command run\n"), (error: Error) => neither.test(error.message) && error.message.endsWith("it said: Error: unknown command run"));
  const failed = opencodeRunHelp("/", {}, "false");
  assert.equal(failed!.trim(), "(opencode run --help failed (exit 1))");
  assert.throws(() => opencodeCommands(failed, model, "/work tree"), (error: Error) => neither.test(error.message) && error.message.endsWith("(opencode run --help failed (exit 1))"));
  // Empty help (a clean exit that printed nothing) is not a missing CLI: it stops too.
  assert.throws(() => opencodeCommands("", model, "/work tree"), (error: Error) => neither.test(error.message) && error.message.endsWith("it said: nothing"));
  // The probe gets the review's folder and its OpenCode switches.
  let probed: unknown[] = [];
  opencodeAdapter(options, "/git", "/out", (...args: unknown[]) => { probed = args; return opencodeHelpV2; });
  assert.equal(probed[0], "/work tree");
  assert.deepEqual(probed[1], call.env);
  // The agent denies every tool but reading, searching and listing; project config and Claude Code files stay out.
  assert.equal(call.env.OPENCODE_CONFIG_CONTENT, opencodeReviewConfig);
  assert.deepEqual(JSON.parse(opencodeReviewConfig).agent[opencodeReviewAgent].permission, { "*": "deny", read: "allow", grep: "allow", glob: "allow", list: "allow" });
  assert.equal(call.env.OPENCODE_DISABLE_PROJECT_CONFIG, "1");
  assert.equal(call.env.OPENCODE_DISABLE_CLAUDE_CODE, "1");
  assert.equal(call.session('partial\n{"type":"step_start","sessionID":"ses_1"}\n'), "ses_1");
  assert.equal(call.session(""), undefined);
  assert.throws(() => parseAgentArgs(["build", ".", "brief", "--model", model]), /OpenCode runs reviews only/);
  // OpenCode is checked by provider/model, so a bare model is refused before any call; a given effort is ignored, none recorded.
  assert.throws(() => parseAgentArgs(["review", ".", "brief", "--cli", "opencode"]), /provider\/model/);
  assert.throws(() => parseAgentArgs(["review", ".", "brief"], { ASE_AGENT_CLI: "opencode", ASE_REVIEW_MODEL: "deepseek-v4.1-flash-free" }), /provider\/model/);
  assert.equal(options.effort, null);
  assert.equal(parseAgentArgs(["review", ".", "brief", "--model", model, "--effort", "medium"]).effort, null);
  assert.throws(() => parseAgentArgs(["build", ".", "brief", "--cli", "opencode"]), /reviews only/);
  assert.throws(() => agentInvocation({ ...options, kind: "build" }, "/git", "/out"), /reviews only/);
});

test("the OpenCode help probe reads stdout and stderr together, and a hung one stops at its own limit", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ase-opencode-help-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fake = (name: string, body: string) => { const file = join(dir, name); writeFileSync(file, `#!/usr/bin/env node\n${body}\n`); chmodSync(file, 0o755); return file; };
  const model = "opencode/deepseek-v4.1-flash-free";
  // Help on stderr only, with a clean exit, still picks OpenCode 2.
  const stderrOnly = opencodeRunHelp(dir, {}, fake("stderr", `process.stderr.write(${JSON.stringify(opencodeHelpV2)});`));
  assert.deepEqual(opencodeCommands(stderrOnly, model, dir).run, ["run", "--standalone", "--agent", opencodeReviewAgent, "--format", "json", "-m", model]);
  // A clean exit that printed nothing stops in plain words, never with --pure or --dir.
  const silent = opencodeRunHelp(dir, {}, fake("silent", ""));
  assert.equal(silent, "");
  assert.throws(() => opencodeCommands(silent, model, dir), /lists neither --standalone \(OpenCode 2\) nor --pure \(OpenCode 1\); it said: nothing$/);
  // A probe that hangs is stopped at its limit and named so.
  const hung = opencodeRunHelp(dir, {}, fake("hang", "setTimeout(() => {}, 30_000);"), 300);
  assert.match(hung!, /\(opencode run --help timed out after 0\.3s\)$/);
  assert.throws(() => opencodeCommands(hung, model, dir), /it said: \(opencode run --help timed out after 0\.3s\)$/);
  // A CLI that leaves a child holding its output (as a wrapper starting the real binary would) is stopped with it.
  const started = Date.now();
  const pidFile = join(dir, "child.pid");
  const wrapped = opencodeRunHelp(dir, {}, fake("wrapper", `const child = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 30_000)"], { stdio: "inherit" });
require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
setTimeout(() => {}, 30_000);`), 300);
  // The child the wrapper started is stopped with it.
  const orphan = Number(readFileSync(pidFile, "utf8"));
  const gone = () => { try { process.kill(orphan, 0); return false; } catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; } };
  for (let i = 0; i < 50 && !gone(); i++) spawnSync("sleep", ["0.05"]);
  assert.ok(gone(), `the wrapper's child ${orphan} is still running`);
  assert.ok(Date.now() - started < 5_000, `the probe took ${Date.now() - started} ms`);
  assert.match(wrapped!, /\(opencode run --help timed out after 0\.3s\)$/);
  // One that exits but leaves such a child behind still answers with its help.
  const leaver = opencodeRunHelp(dir, {}, fake("leaver", `require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 30_000)"], { stdio: "inherit" }).unref();
process.stdout.write(${JSON.stringify(opencodeHelpV2)});`), 5_000);
  assert.equal(opencodeCommands(leaver, model, dir).version, 2);
  // Help that names --standalone still picks OpenCode 2 when the CLI then exits with an error.
  const failing = opencodeRunHelp(dir, {}, fake("failing", `process.stdout.write(${JSON.stringify(opencodeHelpV2)}); process.exitCode = 1;`));
  assert.match(failing!, /\(opencode run --help failed \(exit 1\)\)$/);
  assert.equal(opencodeCommands(failing, model, dir).version, 2);
  // A worktree folder that does not exist gives no help at all, like a missing CLI.
  assert.equal(opencodeRunHelp(join(dir, "no such folder"), {}, "true"), null);
  // A CLI stopped by a signal, and a helper that gives no report, both stop in plain words.
  const killed = opencodeRunHelp(dir, {}, fake("killed", 'process.kill(process.pid, "SIGTERM");'));
  assert.match(killed!, /\(opencode run --help was stopped \(SIGTERM\)\)$/);
  assert.throws(() => opencodeCommands(killed, model, dir), /lists neither .*was stopped \(SIGTERM\)\)$/);
  const noReport = opencodeRunHelp(dir, {}, "");
  assert.match(noReport!, /\(opencode run --help: the probe failed: exit 1\)$/);
  assert.throws(() => opencodeCommands(noReport, model, dir), /lists neither .*the probe failed: exit 1\)$/);
  // A CLI file that is not executable stops in plain words, naming the cause.
  const plain = fake("plain", "");
  chmodSync(plain, 0o644);
  assert.throws(() => opencodeCommands(opencodeRunHelp(dir, {}, plain), model, dir), /lists neither .*it said: \(opencode run --help could not be run: not executable \(EACCES\)\)$/);
});

test("the real OpenCode help probe gets OpenCode 2's environment, a dropped variable included", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ase-opencode-help-env-")), saved = [process.env.OPENCODE_CONFIG, process.env.OPENCODE_CONFIG_DIR];
  t.after(() => {
    for (const [key, value] of [["OPENCODE_CONFIG", saved[0]], ["OPENCODE_CONFIG_DIR", saved[1]]] as const) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  });
  process.env.OPENCODE_CONFIG = join(dir, "elsewhere.json");
  process.env.OPENCODE_CONFIG_DIR = join(dir, "elsewhere");
  const fake = join(dir, "opencode");
  writeFileSync(fake, `#!/usr/bin/env node
console.log("OPENCODE_CONFIG=" + (process.env.OPENCODE_CONFIG ?? "unset") + "\\nOPENCODE_CONFIG_DIR=" + (process.env.OPENCODE_CONFIG_DIR ?? "unset") +
  "\\nXDG_CONFIG_HOME=" + process.env.XDG_CONFIG_HOME + "\\nCWD=" + process.cwd());
process.stdout.write(${JSON.stringify(opencodeHelpV2)});
`);
  chmodSync(fake, 0o755);
  const help = opencodeRunHelp(dir, opencodeReviewEnv(2, join(dir, "out.md")), fake)!;
  assert.match(help, /^OPENCODE_CONFIG=unset$/m);
  assert.match(help, /^OPENCODE_CONFIG_DIR=unset$/m);
  // The probe runs in the review's folder.
  assert.ok(help.includes(`CWD=${dir}\n`), help);
  assert.ok(help.includes(`XDG_CONFIG_HOME=${join(dir, "opencode-config")}\n`), help);
  assert.equal(opencodeCommands(help, "opencode/deepseek-v4.1-flash-free", dir).version, 2);
});

test("a real OpenCode 2.2.5 run transcript names its session and gives the last answer's text", () => {
  // `opencode run --standalone --format json` on 2026-11-04, cut down; the answer's text is replaced by a review's.
  const stdout = [
    '{"type":"step_start","timestamp":1793801148105,"sessionID":"ses_e591eb2afffeoV1ExfQZXk6iOk","part":{"id":"prt_1a6e156c9001SuXG3geuMEmdqD","sessionID":"ses_e591eb2afffeoV1ExfQZXk6iOk","messageID":"msg_1a6e14e08001OgUXLOXYafc7ro","type":"step-start"}}',
    '{"type":"tool_use","timestamp":1793801150783,"sessionID":"ses_e591eb2afffeoV1ExfQZXk6iOk","part":{"partID":"prt_1a6e1606b001fY8J0d4eSXt3DQ","sessionID":"ses_e591eb2afffeoV1ExfQZXk6iOk","messageID":"msg_1a6e14e08001OgUXLOXYafc7ro","type":"tool","id":"chatcmpl-tool-b30c9292cdd8836b","tool":"read","state":{"status":"completed","input":{"path":"hello.txt"},"output":"Read file hello.txt, lines 1-1\\n1: the secret word is pumpkin"}}}',
    '{"type":"step_finish","timestamp":1793801150820,"sessionID":"ses_e591eb2afffeoV1ExfQZXk6iOk","part":{"id":"prt_1a6e16164001VdWlrToqiMI92q","sessionID":"ses_e591eb2afffeoV1ExfQZXk6iOk","messageID":"msg_1a6e14e08001OgUXLOXYafc7ro","type":"step-finish","reason":"tool-calls","cost":0}}',
    '{"type":"text","timestamp":1793801168289,"sessionID":"ses_e591eb2afffeoV1ExfQZXk6iOk","part":{"id":"prt_1a6e183c2001VSddHvD8l9tlC1","sessionID":"ses_e591eb2afffeoV1ExfQZXk6iOk","messageID":"msg_1a6e180ba001rM3vUldtAqcKAK","type":"text","text":"REVIEW_STATUS: complete\\nDefects: none","time":{"start":1793801159618,"end":1793801168289}}}',
  ].join("\n");
  const model = "opencode/deepseek-v4.1-flash-free";
  const call = opencodeAdapter(parseAgentArgs(["review", ".", "brief", "--model", model]), "/git", "/out", () => opencodeHelpV2);
  assert.equal(call.session(stdout), "ses_e591eb2afffeoV1ExfQZXk6iOk");
  const exported = () => JSON.stringify({ messages: [{ type: "user" }, { type: "assistant", model: { id: "deepseek-v4.1-flash-free", providerID: "opencode", variant: "default" } }] });
  assert.equal(opencodeResult(stdout, model, exported), "REVIEW_STATUS: complete\nDefects: none");
});

test("OpenCode's start limit defaults to five minutes and refuses a value that is not a positive integer", () => {
  assert.equal(opencodeStartTimeout({}), 300_000);
  assert.equal(opencodeStartTimeout({ ASE_OPENCODE_START_TIMEOUT_MS: "500" }), 500);
  for (const value of ["0", "abc", "-5", "1.5"]) {
    assert.throws(() => opencodeStartTimeout({ ASE_OPENCODE_START_TIMEOUT_MS: value }), /ASE_OPENCODE_START_TIMEOUT_MS must be a positive integer/);
  }
});

test("a bad OpenCode export limit is refused when the adapter is made, before opencode run starts", () => {
  assert.equal(opencodeExportTimeout({}), 60_000);
  assert.equal(opencodeExportTimeout({ ASE_OPENCODE_EXPORT_TIMEOUT_MS: "500" }), 500);
  for (const value of ["0", "abc", "-5", "1.5"]) {
    assert.throws(() => opencodeExportTimeout({ ASE_OPENCODE_EXPORT_TIMEOUT_MS: value }), /ASE_OPENCODE_EXPORT_TIMEOUT_MS must be a positive integer/);
  }
  const options = parseAgentArgs(["review", ".", "brief"], { ASE_REVIEW_MODEL: "opencode/deepseek-v4.1-flash-free" });
  const saved = process.env.ASE_OPENCODE_EXPORT_TIMEOUT_MS;
  try {
    process.env.ASE_OPENCODE_EXPORT_TIMEOUT_MS = "abc";
    assert.throws(() => agentInvocation(options, "/git", "/out"), /ASE_OPENCODE_EXPORT_TIMEOUT_MS must be a positive integer/);
  } finally {
    if (saved === undefined) delete process.env.ASE_OPENCODE_EXPORT_TIMEOUT_MS;
    else process.env.ASE_OPENCODE_EXPORT_TIMEOUT_MS = saved;
  }
});

test("the session observer records a session only when its id changes", () => {
  const watch = (adapter: { capture: boolean; lines?: boolean; session: (stdout: string, log?: string) => string | undefined }, chunks: [string, boolean][]) => {
    const updates: string[] = [];
    const observe = sessionObserver(adapter, (session: string) => updates.push(session));
    for (const [chunk, isStdout] of chunks) observe(chunk, isStdout);
    return updates;
  };
  const codex = agentInvocation(parseAgentArgs(["review", ".", "brief", "--model", "gpt-6.1-sol"]), "/git", "/out");
  // Codex repeats its session line on stderr; the same id in later chunks writes nothing new.
  assert.deepEqual(watch(codex, [["session id: s1\nwork", false], ["\nsession id: s1\n", false], ["session id: s2\n", false]]), ["s1", "s2"]);
  const claude = agentInvocation(parseAgentArgs(["review", ".", "brief"]), "/git", "/out");
  // Claude's one JSON result may span chunks.
  assert.deepEqual(watch(claude, [['{"session_id":', true], ['"c1"}', true], ["ignored", false]]), ["c1"]);
  // Given help, so no real OpenCode is asked.
  const opencode = opencodeAdapter(parseAgentArgs(["review", ".", "brief", "--model", "opencode/deepseek-v4.1-flash-free"]), "/git", "/out", () => opencodeHelpV2);
  // OpenCode's first event names the session, split across chunks; later lines are not read for it.
  const first = JSON.stringify({ type: "step_start", sessionID: "ses_1" }), later = JSON.stringify({ type: "text", sessionID: "ses_2" });
  assert.deepEqual(watch(opencode, [[first.slice(0, 10), true], [`${first.slice(10)}\n`, true], [`${later}\n`, true]]), ["ses_1"]);
});

test("OpenCode results take the last message's text and accept only the requested provider and model", () => {
  const model = "opencode/deepseek-v4.1-flash-free";
  const event = (type: string, extra = {}) => JSON.stringify({ type, timestamp: 1, sessionID: "ses_1", ...extra });
  const text = (messageID: string, value: string) => event("text", { part: { type: "text", messageID, text: value } });
  const stdout = [event("step_start"), text("m1", "Reading the diff."), event("tool_use"), text("m2", "REVIEW_STATUS: complete"), text("m2", "Defects: none"), event("step_finish")].join("\n");
  const exported = (...models: string[]) => () => "Exporting session: ses_1\n" + JSON.stringify({ messages: [{ info: { role: "user", model: { providerID: "x", modelID: "y" } } },
    ...models.map(name => ({ info: { role: "assistant", providerID: name.split("/")[0], modelID: name.split("/").slice(1).join("/") } }))] });
  assert.equal(opencodeResult(stdout, model, exported(model, model)), "REVIEW_STATUS: complete\nDefects: none");
  const exported2 = (...models: string[]) => () => JSON.stringify({ info: { id: "ses_1" }, messages: [{ type: "agent-switched" }, { type: "user", text: "brief" },
    ...models.map(name => ({ type: "assistant", model: { providerID: name.split("/")[0], id: name.split("/").slice(1).join("/"), variant: "default" } })), { type: "idle" }] });
  assert.equal(opencodeResult(stdout, model, exported2(model, model)), "REVIEW_STATUS: complete\nDefects: none");
  for (const models of [[], ["opencode/deepseek-v4.1-flash"], [model, "opencode/other-free"]]) {
    assert.throws(() => opencodeResult(stdout, model, exported2(...models)), /requested model/);
  }
  // A real OpenCode 2.2.5 `session export`, cut down (2026-11-04): an agent switch, the brief, one answer, the idle mark.
  const real = JSON.stringify({ info: { id: "ses_e591eb2afffeoV1ExfQZXk6iOk", agent: "ase-review", model: { id: "deepseek-v4.1-flash-free", providerID: "opencode", variant: "default" } },
    messages: [{ id: "msg_1a6e14d91001RcM0hOjpPA5ZRR", type: "agent-switched", agent: "ase-review", previous: "ase-review" }, { id: "msg_1a6e14d8e001SAxA0HPWlbyyBd", type: "user" },
      { id: "msg_1a6e14e08001OgUXLOXYafc7ro", type: "assistant", agent: "ase-review", model: { id: "deepseek-v4.1-flash-free", providerID: "opencode", variant: "default" }, finish: "tool-calls", rawFinish: "tool_calls", cost: 0 },
      { id: "msg_1a6e1a5d2001WzLEidVB6moQPk", type: "idle", outcome: "succeeded" }] });
  assert.equal(opencodeResult(stdout, model, () => real), "REVIEW_STATUS: complete\nDefects: none");
  // An answer that names no model is "missing", in either shape.
  assert.throws(() => opencodeResult(stdout, model, () => JSON.stringify({ messages: [{ type: "assistant" }] })), /\(actual: missing\)$/);
  assert.throws(() => opencodeResult(stdout, model, () => JSON.stringify({ messages: [{ info: { role: "assistant" } }] })), /\(actual: missing\)$/);
  assert.equal(opencodeResult(event("step_finish"), model, exported(model)), "");
  // Parts without a message id: the last part alone is the report.
  const bare = (value: string) => event("text", { part: { type: "text", text: value } });
  assert.equal(opencodeResult([bare("Reading the diff."), bare("REVIEW_STATUS: complete")].join("\n"), model, exported(model)), "REVIEW_STATUS: complete");
  for (const models of [[], ["opencode/deepseek-v4.1-flash"], ["openrouter/deepseek-v4.1-flash-free"], [model, "opencode/other-free"]]) {
    assert.throws(() => opencodeResult(stdout, model, exported(...models)), /requested model/);
  }
  const limit = event("error", { error: { name: "APIError", data: { message: "Rate limit exceeded. Please try again later.", statusCode: 429 } } });
  // A failed run never reaches the export.
  const unreachable = () => { throw new Error("exported"); };
  assert.throws(() => opencodeResult(`${stdout}\n${limit}`, model, unreachable), /OpenCode reported an error: Rate limit exceeded/);
  assert.throws(() => opencodeResult("not JSON", model, unreachable), /OpenCode printed no session/);
  // A call that failed (non-zero exit or timeout) leaves no report to verify, so it is not exported either.
  assert.equal(opencodeResult(stdout, model, unreachable, true), null);
  assert.throws(() => opencodeResult(stdout, model, () => "Exporting session: ses_1\n"), /OpenCode export for ses_1 printed no JSON/);
  assert.throws(() => opencodeResult(stdout, model, () => "{ broken"), /OpenCode export for ses_1 is not JSON/);
  assert.equal(opencodeUsageLimit(limit), "problem: opencode usage limit: Rate limit exceeded. Please try again later.");
  assert.equal(opencodeUsageLimit(event("error", { error: { name: "FreeUsageLimitError", data: { message: "Free usage exceeded" } } })), "problem: opencode usage limit: Free usage exceeded");
  // Other errors, and limit phrases the model merely wrote, are not refusals.
  assert.equal(opencodeUsageLimit(event("error", { error: { name: "APIError", data: { message: "Bad gateway", statusCode: 502 } } })), null);
  assert.equal(opencodeUsageLimit(text("m1", "You've hit your usage limit")), null);
  const bad = event("error", { error: { name: "APIError", data: { message: "Bad gateway", statusCode: 502 } } });
  assert.equal(opencodeErrorProblem(`${stdout}\n${bad}`), "problem: OpenCode reported an error: Bad gateway");
  assert.equal(opencodeErrorProblem(stdout), null);
  // An empty account is HTTP 402 or its message; a 402 the model wrote is not one.
  assert.equal(opencodeOutOfCredit(event("error", { error: { name: "APIError", data: { message: "balance exhausted", statusCode: 402 } } })), "problem: opencode out of credit: balance exhausted");
  assert.equal(opencodeOutOfCredit(event("error", { error: { name: "APIError", data: { message: "Payment Required" } } })), "problem: opencode out of credit: Payment Required");
  assert.equal(opencodeOutOfCredit(event("error", { error: { name: "UnknownError", data: { message: "402" } } })), "problem: opencode out of credit: 402");
  // A status other than 402 is never credit, even when the message names 402.
  const gateway = event("error", { error: { name: "APIError", data: { message: "Bad gateway (request 402)", statusCode: 502 } } });
  for (const other of [limit, bad, gateway, text("m1", "402 Payment Required"),
    event("error", { error: { name: "UnknownError", data: { message: "upstream request 402 failed" } } })]) assert.equal(opencodeOutOfCredit(other), null);
  // The last error event, the one that ended the call, is named.
  assert.equal(opencodeErrorProblem(`${limit}\n${bad}`), "problem: OpenCode reported an error: Bad gateway");
  assert.throws(() => opencodeResult(`${stdout}\n${limit}\n${bad}`, model, unreachable), /OpenCode reported an error: Bad gateway/);
  assert.equal(opencodeErrorProblem(event("error")), "problem: OpenCode reported an error: unknown error");
});

test("review allowance reads both ledgers without spending or moving counts and checks again on reservation", t => {
  const dir = mkdtempSync(join(tmpdir(), "ase-review-allowance-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "machine.json"), legacy = join(dir, "old.json"), ledger = { path, project: "a", legacy };
  const date = new Date("2026-10-19T08:00:00Z"), run = { cli: "grok" }, env = { ASE_REVIEW_BUDGET_GROK: "4" };
  const old = JSON.stringify({ "2026-W43": { grok: 1 } });
  writeFileSync(legacy, old);
  assert.throws(() => checkReviewBudget(ledger, run, { ASE_REVIEW_BUDGET_GROK: "1" }, date), /budget used up: 1\/1/);
  checkReviewBudget(ledger, run, env, date);
  assert.ok(!existsSync(path));
  assert.equal(readFileSync(legacy, "utf8"), old);
  // A second landing uses the project's last review while this one runs its tests.
  assert.equal(reserveReviewBudget(ledger, run, env, date).mine, 2);
  assert.throws(() => reserveReviewBudget(ledger, run, env, date), /review share used up/);
  assert.throws(() => checkReviewBudget(ledger, run, env, date), /review share used up/);
});

test("review budgets count outside families per ISO week, refuse at the limit and never count Claude", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ase-review-budget-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "agent-kit/review-budget.json"), ledger = { path, project: "a" };
  const monday = new Date("2026-10-19T08:00:00Z"), sunday = new Date("2026-10-25T20:00:00Z"), next = new Date("2026-10-26T01:00:00Z");
  assert.equal(isoWeek(monday), "2026-W43");
  assert.equal(isoWeek(sunday), "2026-W43");
  assert.equal(isoWeek(next), "2026-W44");
  assert.equal(isoWeek(new Date("2027-01-01T12:00:00Z")), "2026-W53");
  const env = { ASE_REVIEW_BUDGET_GROK: "4" };
  assert.equal(reserveReviewBudget(ledger, { cli: "claude" }, env, monday), null);
  assert.ok(!existsSync(path));
  assert.deepEqual(reserveReviewBudget(ledger, { cli: "grok" }, env, monday), { family: "grok", week: "2026-W43", used: 1, limit: 4, project: "a", mine: 1, share: 2 });
  assert.deepEqual(reserveReviewBudget(ledger, { cli: "codex" }, env, monday), { family: "gpt", week: "2026-W43", used: 1, limit: 12, project: "a", mine: 1, share: 6 });
  assert.equal(reserveReviewBudget(ledger, { cli: "grok" }, env, sunday).used, 2);
  // A project alone still gets only its share: the week is split into at least two (TOOLS-572).
  assert.throws(() => reserveReviewBudget(ledger, { cli: "grok" }, env, sunday),
    /^Error: grok review share used up: a used 2 of its 2 in 2026-W43 \(4 a week split into 2 equal shares: 1 active project, never fewer than two shares\); it resets in 2026-W44; raise ASE_REVIEW_BUDGET_GROK to override$/);
  // Raising the limit raises the share.
  assert.equal(reserveReviewBudget(ledger, { cli: "grok" }, { ASE_REVIEW_BUDGET_GROK: "6" }, sunday).used, 3);
  assert.equal(reserveReviewBudget(ledger, { cli: "grok" }, env, next).used, 1);
  assert.equal(reserveReviewBudget(ledger, { cli: "claude" }, { ASE_REVIEW_BUDGET_GROK: "0" }, next), null);
  // A new week starts from zero; last week stays for the sweep.
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { "2026-W43": { grok: { a: 3 }, gpt: { a: 1 } }, "2026-W44": { grok: { a: 1 } } });
  releaseReviewBudget(path, { family: "grok", week: "2026-W44", project: "a" });
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8"))["2026-W44"], { grok: { a: 0 } });
  // Two weeks on, the week before last goes.
  assert.equal(reserveReviewBudget(ledger, { cli: "grok" }, env, new Date("2026-11-02T09:00:00Z")).used, 1);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(path, "utf8"))), ["2026-W44", "2026-W45"]);
  assert.throws(() => reserveReviewBudget(ledger, { cli: "grok" }, { ASE_REVIEW_BUDGET_GROK: "0" }, next), /0\/0/);
  assert.throws(() => reserveReviewBudget(ledger, { cli: "codex" }, { ASE_REVIEW_BUDGET_GPT: "many" }, next), /ASE_REVIEW_BUDGET_GPT must be a whole number/);
  assert.throws(() => reserveReviewBudget({ path }, { cli: "grok" }, env, next), /review budget needs the project name/);
  assert.ok(!existsSync(`${path}.lock`));
  // A held lock times out without touching the ledger.
  const before = readFileSync(path, "utf8");
  mkdirSync(`${path}.lock`);
  assert.throws(() => reserveReviewBudget(ledger, { cli: "grok" }, { ...env, ASE_REVIEW_BUDGET_LOCK_MS: "100" }, next), /review budget lock .* is held; remove it/);
  assert.equal(readFileSync(path, "utf8"), before);
  rmSync(`${path}.lock`, { recursive: true });
  for (const shape of ["[]", "null", "3"]) {
    writeFileSync(path, shape);
    assert.throws(() => reserveReviewBudget(ledger, { cli: "grok" }, env, next), /review budget ledger .* is not a JSON object; fix or delete it/);
    assert.equal(readFileSync(path, "utf8"), shape);
  }
  writeFileSync(path, "{ broken");
  assert.throws(() => reserveReviewBudget(ledger, { cli: "grok" }, env, next), /review budget ledger .* is not valid JSON: .*; fix or delete it/);
  // An old-shape count in the machine ledger is named, not silently ignored.
  writeFileSync(path, JSON.stringify({ "2026-W44": { grok: 4 } }));
  assert.throws(() => reserveReviewBudget(ledger, { cli: "grok" }, env, next), (error: Error) => error.message === `review budget ledger ${path} 2026-W44 grok is not { "<project>": <count> }; fix or delete it`);
  writeFileSync(path, JSON.stringify({ "2026-W44": 4 }));
  assert.throws(() => reserveReviewBudget(ledger, { cli: "grok" }, env, next), (error: Error) => error.message.startsWith(`review budget ledger ${path} 2026-W44 is not {`));
  // A count that is not a whole number, and a null week or family, stop the review, named; the file is left as it was.
  for (const [shape, problem] of [[{ "2026-W44": { grok: { a: "3" } } }, "2026-W44 grok a is not a count"], [{ "2026-W44": { grok: { a: -1 } } }, "2026-W44 grok a is not a count"],
    [{ "2026-W44": { grok: { a: 1.5 } } }, "2026-W44 grok a is not a count"], [{ "2026-W43": { gpt: { b: null } }, "2026-W44": {} }, "2026-W43 gpt b is not a count"],
    [{ "2026-W44": null }, "2026-W44 is not {"], [{ "2026-W44": { grok: null } }, "2026-W44 grok is not {"]] as const) {
    const text = JSON.stringify(shape);
    writeFileSync(path, text);
    for (const reserve of [() => reserveReviewBudget(ledger, { cli: "grok" }, env, next), () => releaseReviewBudget(path, { family: "grok", week: "2026-W44", project: "a" }, env)]) {
      assert.throws(reserve, (error: Error) => error.message.startsWith(`review budget ledger ${path} ${problem}`) && error.message.endsWith("; fix or delete it"));
      assert.equal(readFileSync(path, "utf8"), text);
    }
  }
  assert.ok(!existsSync(`${path}.lock`));
});

test("two projects share one count, and a project's old ledger moves in once", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ase-review-budget-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "state/agent-kit/review-budget.json"), legacy = join(dir, "editor/.scratch/review-budget.json");
  const monday = new Date("2026-10-26T08:00:00Z"), env = { ASE_REVIEW_BUDGET_GROK: "8" };
  mkdirSync(dirname(legacy), { recursive: true });
  writeFileSync(legacy, JSON.stringify({ "2026-W43": { grok: 2 }, "2026-W44": { grok: 3, gpt: 1 } }));
  const editor = { path, project: "editor", legacy }, other = { path, project: "other", legacy: join(dir, "other/.scratch/review-budget.json") };
  assert.equal(reserveReviewBudget(editor, { cli: "grok" }, env, monday).used, 4);
  assert.ok(!existsSync(legacy), "moved, not copied");
  for (const used of [5, 6, 7, 8]) assert.equal(reserveReviewBudget(other, { cli: "grok" }, env, monday).used, used);
  assert.throws(() => reserveReviewBudget(editor, { cli: "grok" }, env, monday), /grok review budget used up: 8\/8 in 2026-W44/);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { "2026-W43": { grok: { editor: 2 } }, "2026-W44": { grok: { editor: 4, other: 4 }, gpt: { editor: 1 } } });
  // An older kit that wrote the old file again after the move: only its new counts move in.
  writeFileSync(legacy, JSON.stringify({ "2026-W44": { grok: 1 } }));
  releaseReviewBudget(path, { family: "grok", week: "2026-W44", project: "other" });
  assert.throws(() => reserveReviewBudget(editor, { cli: "grok" }, env, monday), /used up: 8\/8/);
  assert.ok(!existsSync(legacy));
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8"))["2026-W44"].grok, { editor: 5, other: 3 });
  // A held lock on the old file (an older kit, or a stale lock) is tried briefly, not for the machine
  // lock's full wait: the review counts as usual and the old file waits for the next review.
  writeFileSync(legacy, JSON.stringify({ "2026-W44": { gpt: 1 } }));
  mkdirSync(`${legacy}.lock`);
  const started = Date.now();
  assert.equal(reserveReviewBudget(editor, { cli: "codex" }, env, monday).used, 2);
  assert.ok(Date.now() - started < 5_000, "the old file's lock is not waited on for ASE_REVIEW_BUDGET_LOCK_MS");
  assert.equal(readFileSync(legacy, "utf8"), JSON.stringify({ "2026-W44": { gpt: 1 } }));
  assert.ok(existsSync(`${legacy}.lock`));
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8"))["2026-W44"].gpt, { editor: 2 });
  rmSync(`${legacy}.lock`, { recursive: true });
  assert.equal(reserveReviewBudget(editor, { cli: "codex" }, env, monday).used, 4);
  assert.ok(!existsSync(legacy));
  // A broken old file stops the review, names the file and is kept; the machine ledger is untouched.
  writeFileSync(legacy, "{ broken");
  const before = readFileSync(path, "utf8");
  assert.throws(() => reserveReviewBudget(editor, { cli: "grok" }, env, monday),
    (error: Error) => error.message.includes(`review budget ledger ${legacy} is not valid JSON`));
  assert.equal(readFileSync(path, "utf8"), before);
  assert.equal(readFileSync(legacy, "utf8"), "{ broken");
  // So does a week or a count of the wrong shape: nothing merges and nothing is deleted.
  for (const [shape, problem] of [[{ "2026-W44": 5 }, `${legacy} 2026-W44 is not { "<family>": <count> }`], [{ "2026-W44": null }, `${legacy} 2026-W44 is not`],
    [{ "2026-W43": { grok: 1 }, "2026-W44": { grok: "3" } }, `${legacy} 2026-W44 grok is not a count`], [{ "2026-W44": { gpt: -1 } }, `${legacy} 2026-W44 gpt is not a count`]] as const) {
    writeFileSync(legacy, JSON.stringify(shape));
    assert.throws(() => reserveReviewBudget(editor, { cli: "grok" }, env, monday), (error: Error) => error.message.includes(`review budget ledger ${problem}`));
    assert.equal(readFileSync(path, "utf8"), before);
    assert.equal(readFileSync(legacy, "utf8"), JSON.stringify(shape));
  }
  assert.ok(!existsSync(`${legacy}.lock`) && !existsSync(`${path}.lock`));
});

test("each active project gets a fair share of the week, so one project cannot use it all (TOOLS-572)", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ase-review-budget-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "state/agent-kit/review-budget.json"), env = { ASE_REVIEW_BUDGET_GROK: "8" };
  const monday = new Date("2026-10-26T08:00:00Z"), nextMonday = new Date("2026-11-02T08:00:00Z");
  const [a, b, c] = ["a", "b", "c"].map(project => ({ path, project }));
  // A project that had a review last week still counts as active this week.
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({ "2026-W43": { gpt: { c: 1 } } }));
  assert.equal(reserveReviewBudget(b, { cli: "grok" }, env, monday).used, 1);
  // 8 split into 3 shares for a, b and c: 3 each, rounded up.
  for (const used of [2, 3, 4]) assert.equal(reserveReviewBudget(a, { cli: "grok" }, env, monday).used, used);
  assert.throws(() => reserveReviewBudget(a, { cli: "grok" }, env, monday),
    /^Error: grok review share used up: a used 3 of its 3 in 2026-W44 \(8 a week split into 3 equal shares: 3 active projects, never fewer than two shares\); it resets in 2026-W45; raise ASE_REVIEW_BUDGET_GROK to override$/);
  // The refusal took nothing from the week, and another project still has room.
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8"))["2026-W44"].grok, { a: 3, b: 1 });
  assert.equal(reserveReviewBudget(b, { cli: "grok" }, env, monday).used, 5);
  // Each family has its own share: a's Grok share does not stop its GPT look.
  assert.equal(reserveReviewBudget(a, { cli: "codex" }, env, monday).used, 1);
  // A skipped look runs when the week turns over.
  assert.equal(reserveReviewBudget(a, { cli: "grok" }, env, nextMonday).used, 1);
  // A project whose only count was given back (a refused call) is not active: two shares of 4, not three of 3.
  writeFileSync(path, JSON.stringify({ "2026-W44": { grok: { a: 0, b: 3 } } }));
  assert.deepEqual(reserveReviewBudget(b, { cli: "grok" }, env, monday), { family: "grok", week: "2026-W44", used: 4, limit: 8, project: "b", mine: 4, share: 4 });
  assert.throws(() => reserveReviewBudget(b, { cli: "grok" }, env, monday), /b used 4 of its 4 in 2026-W44 \(8 a week split into 2 equal shares: 1 active project,/);
});

test("weeks moved in from an old ledger are pruned like any other", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ase-review-budget-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "state/review-budget.json"), legacy = join(dir, "old/review-budget.json");
  mkdirSync(dirname(legacy), { recursive: true });
  writeFileSync(legacy, JSON.stringify({ "2026-W40": { grok: 3 }, "2026-W44": { grok: 1 } }));
  assert.equal(reserveReviewBudget({ path, project: "editor", legacy }, { cli: "grok" }, {}, new Date("2026-10-26T08:00:00Z")).used, 2);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { "2026-W44": { grok: { editor: 2 } } });
});

test("a machine ledger write that fails after the move puts the old counts back", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ase-review-budget-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "state/review-budget.json"), legacy = join(dir, "old/review-budget.json"), text = '{"2026-W44":{"grok":3}}';
  mkdirSync(dirname(legacy), { recursive: true });
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "{}");
  writeFileSync(legacy, text);
  const monday = new Date("2026-10-26T08:00:00Z"), editor = { path, project: "editor", legacy };
  // The ledger is written to a temporary file and renamed over the old one; fail that rename only.
  const rename = fs.renameSync;
  const failRename = (fail: () => void) => {
    fs.renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
      if (to === path) fail();
      rename(from, to);
    }) satisfies typeof fs.renameSync;
    syncBuiltinESMExports();
  };
  t.after(() => { fs.renameSync = rename; syncBuiltinESMExports(); });
  // A second review in the gap before the restore cannot start: the machine lock is held until the counts are back.
  let inner: unknown;
  failRename(() => {
    try { reserveReviewBudget(editor, { cli: "grok" }, { ASE_REVIEW_BUDGET_LOCK_MS: "100" }, monday); } catch (error) { inner = error; }
    throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
  });
  assert.throws(() => reserveReviewBudget(editor, { cli: "grok" }, {}, monday), /ENOSPC/);
  assert.match(String(inner), /review budget lock .* is held/);
  assert.deepEqual(JSON.parse(readFileSync(legacy, "utf8")), JSON.parse(text));
  assert.equal(readFileSync(path, "utf8"), "{}");
  // An older kit that wrote the old file meanwhile keeps its count; the moved one is added back.
  failRename(() => { writeFileSync(legacy, '{"2026-W44":{"grok":1,"gpt":2}}'); throw new Error("EIO: i/o error"); });
  assert.throws(() => reserveReviewBudget(editor, { cli: "grok" }, {}, monday), /EIO/);
  assert.deepEqual(JSON.parse(readFileSync(legacy, "utf8")), { "2026-W44": { grok: 4, gpt: 2 } });
  // An old file an older kit left with a count that is not a whole number is named and kept, never read as 0.
  const before = readFileSync(legacy, "utf8");
  failRename(() => { writeFileSync(legacy, '{"2026-W44":{"grok":"3"}}'); throw new Error("EIO: i/o error"); });
  assert.throws(() => reserveReviewBudget(editor, { cli: "grok" }, {}, monday),
    (error: Error) => error.message.includes(`the moved counts could not be put back in ${legacy}: review budget ledger ${legacy} 2026-W44 grok is not a count; fix or delete it`));
  assert.equal(readFileSync(legacy, "utf8"), '{"2026-W44":{"grok":"3"}}');
  assert.equal(readFileSync(path, "utf8"), "{}");
  writeFileSync(legacy, before);
  // A restore that fails itself says the moved counts were not put back; the machine ledger is unchanged.
  failRename(() => { mkdirSync(`${legacy}.lock`); throw new Error("EIO: i/o error"); });
  assert.throws(() => reserveReviewBudget(editor, { cli: "grok" }, { ASE_REVIEW_BUDGET_LOCK_MS: "100" }, monday),
    (error: Error) => error.message.startsWith("EIO: i/o error; ") && error.message.includes(`the moved counts could not be put back in ${legacy}: review budget lock ${legacy}.lock is held`));
  assert.equal(readFileSync(path, "utf8"), "{}");
  rmSync(`${legacy}.lock`, { recursive: true });
  fs.renameSync = rename;
  syncBuiltinESMExports();
  assert.ok(!existsSync(`${legacy}.lock`) && !existsSync(`${path}.lock`));
});

test("a lock that cannot be removed after the ledger is saved is a warning, and the moved counts stay only in the machine ledger", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ase-review-budget-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "state/review-budget.json"), legacy = join(dir, "old/review-budget.json");
  mkdirSync(dirname(legacy), { recursive: true });
  writeFileSync(legacy, '{"2026-W44":{"grok":3}}');
  const remove = fs.rmSync;
  fs.rmSync = ((target: fs.PathLike, options?: fs.RmOptions) => {
    if (target === `${path}.lock`) throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
    remove(target, options);
  }) satisfies typeof fs.rmSync;
  syncBuiltinESMExports();
  t.after(() => { fs.rmSync = remove; syncBuiltinESMExports(); });
  const warnings = t.mock.method(console, "error", () => {});
  assert.equal(reserveReviewBudget({ path, project: "editor", legacy }, { cli: "grok" }, {}, new Date("2026-10-26T08:00:00Z")).used, 4);
  fs.rmSync = remove;
  syncBuiltinESMExports();
  assert.ok(!existsSync(legacy), "the old file is not put back");
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { "2026-W44": { grok: { editor: 4 } } });
  assert.deepEqual(warnings.mock.calls.map(call => call.arguments[0]),
    [`warning: review budget lock ${path}.lock could not be removed: EBUSY: resource busy or locked; remove it if no review is starting`]);
  assert.ok(existsSync(`${path}.lock`));
});

test("the kit's state folder is XDG_STATE_HOME/agent-kit when absolute, else ~/.local/state/agent-kit, with one copy of the rule in Node", () => {
  // The shell asks kit-lib.mjs (kitQuietLock reads the quiet lock there) rather than keeping a second copy.
  const lib = resolve("kit-lib.sh");
  assert.notEqual(spawnSync("bash", ["-c", `source "${lib}"; declare -F kit_state_dir`], { encoding: "utf8" }).status, 0);
  for (const [env, expected] of [
    [{ HOME: "/home/x", XDG_STATE_HOME: "/var/state" }, "/var/state/agent-kit"],
    [{ HOME: "/home/x", XDG_STATE_HOME: "" }, "/home/x/.local/state/agent-kit"],
    [{ HOME: "/home/x", XDG_STATE_HOME: "relative/state" }, "/home/x/.local/state/agent-kit"],
    [{ HOME: "/home/x" }, "/home/x/.local/state/agent-kit"],
  ] as [NodeJS.ProcessEnv, string][]) {
    assert.equal(kitStateDir(env), expected);
  }
});

test("provider usage-limit messages become a family usage-limit problem", () => {
  const openai = "ERROR: You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), or try again at Oct 25th, 2026 3:14 PM.";
  assert.equal(usageLimitProblem(`model: gpt-6.1-sol\n${openai}\n`, "codex"), "problem: gpt usage limit until Oct 25th, 2026 3:14 PM");
  assert.equal(usageLimitProblem("You’ve hit your usage limit. Try again at 9:00 AM", "grok"), "problem: grok usage limit until 9:00 AM");
  for (const text of ["", "model: gpt-6.1-sol\nERROR: stream disconnected", "try again at 9:00 AM"]) assert.equal(usageLimitProblem(text, "codex"), null);
  // Quoted text the agent read earlier, or a phrase inside a line, is not the CLI's error.
  const quoted = `exec\n${openai}\n  const openai = "${openai}";\n${"read more\n".repeat(6)}ERROR: stream disconnected before completion\n`;
  assert.equal(usageLimitProblem(quoted, "codex"), null);
  assert.equal(usageLimitProblem(`{\n  "text": "${openai}"\n}`, "grok"), null);
});

test("a model the provider will not run on this account becomes a family model-refused problem (TOOLS-572)", () => {
  const refused = "ERROR: The 'gpt-6.1-sol' model is not supported when using Codex with a ChatGPT account.";
  const metadata = "warning: Model metadata for `gpt-6.1-sol` not found. Defaulting to fallback metadata; this can degrade performance and cause issues.";
  assert.equal(modelRefusedProblem(`${metadata}\n${refused}\n${refused}\n`, "codex"),
    "problem: gpt model refused: The 'gpt-6.1-sol' model is not supported when using Codex with a ChatGPT account.");
  // Quoted text the agent read earlier, or the phrase inside a line, is not the CLI's error.
  assert.equal(modelRefusedProblem(`${refused}\n${"read more\n".repeat(6)}ERROR: stream disconnected\n`, "codex"), null);
  assert.equal(modelRefusedProblem(`  const line = "${refused}";\n`, "codex"), null);
  assert.equal(modelRefusedProblem("", "codex"), null);
});

test("Grok's JSON error event is out of credit only for HTTP 402 or, without a status, a payment or balance message", () => {
  const event = (message: string) => JSON.stringify({ type: "error", message });
  const api = (status: number, message: string) => `Internal error: {\n  "message": "${message}",\n  "http_status": ${status}\n}`;
  const empty = "API error (status 402 Payment Required): Grok Build usage balance exhausted";
  assert.equal(grokOutOfCredit(`${event(api(402, empty))}\n`), `problem: grok out of credit: ${empty}`);
  assert.equal(grokOutOfCredit(event("Payment Required")), "problem: grok out of credit: Payment Required");
  for (const stdout of ["", event(api(502, "Bad gateway (balance exhausted upstream)")), event("Bad gateway (request 402)"),
    JSON.stringify({ text: empty, modelUsage: {} }), `Error: Internal error: ${api(402, empty)}`]) assert.equal(grokOutOfCredit(stdout), null, stdout);
});

test("an HTTP 402 closing line becomes an out-of-credit problem; tool traces, quoted, indented or JSON 402s do not", () => {
  const grok = "402 Payment Required: Grok Build usage balance exhausted";
  assert.equal(outOfCreditProblem(`read_file file.txt\n${grok}\n`, "grok"), `problem: grok out of credit: ${grok}`);
  assert.equal(outOfCreditProblem("ERROR: 402\n", "opencode"), "problem: opencode out of credit: 402");
  assert.equal(outOfCreditProblem("Error: usage balance exhausted", "opencode"), "problem: opencode out of credit: usage balance exhausted");
  for (const text of ["", "read_file src/a.ts:402", "tests 402.5 passed", "grep 402 file.txt", "402:const x = 1", "402.5 tests passed", "402 files read", "grep -n 'Payment Required' a.mjs", `  const message = "${grok}";`, `{"text": "${grok}"}`,
    `${grok}\n${"read more\n".repeat(5)}`]) assert.equal(outOfCreditProblem(text, "grok"), null, text);
});

test("an OpenCode export stopped with its review, or left behind by it, takes its children down; a missing CLI is named", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ase-opencode-export-stop-")), bin = join(dir, "bin");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(bin);
  assert.throws(() => opencodeExport("ses_1", dir, 1000, undefined, ["session", "export", "ses_1"], { PATH: bin }),
    /^Error: OpenCode export for ses_1 failed: could not be run: not found \(ENOENT\)$/);
  // An export that says far more on stderr than the helper keeps, in control characters (sixfold in JSON), still reads.
  writeFileSync(join(bin, "opencode"), `#!/usr/bin/env node
process.stderr.write("\\u0001".repeat(300 * 1024));
process.stdout.write('{"messages":[]}');
`);
  chmodSync(join(bin, "opencode"), 0o755);
  assert.equal(opencodeExport("ses_1", dir, 5000, undefined, ["session", "export", "ses_1"], { PATH: `${bin}:${process.env.PATH}` }), '{"messages":[]}');
  // An export that leaves a child holding its stderr, as a private server would, then hangs.
  writeFileSync(join(bin, "opencode"), `#!/usr/bin/env node
const child = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 30_000)"], { stdio: ["ignore", "ignore", "inherit"] });
require("node:fs").writeFileSync(${JSON.stringify(join(dir, "child-"))} + process.argv.at(-1), String(child.pid));
setTimeout(() => {}, 30_000);
`);
  chmodSync(join(bin, "opencode"), 0o755);
  const agentRun = new URL("../agent-run.mjs", import.meta.url).href;
  // The review's runner, in a process group of its own, as kit bg and supervise start it.
  const runner = (session: string) => spawn(process.execPath, ["--input-type=module", "-e",
    `import { opencodeExport } from ${JSON.stringify(agentRun)}; opencodeExport(${JSON.stringify(session)}, ${JSON.stringify(dir)}, 30000, undefined, ["session", "export", ${JSON.stringify(session)}], {});`],
  // Killed on purpose, it leaves its export folder behind: TMPDIR keeps that inside this test's folder.
  { cwd: dir, detached: true, stdio: "ignore", env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, TMPDIR: dir } });
  const until = async (ready: () => boolean, what: string) => {
    for (let i = 0; i < 100 && !ready(); i++) await new Promise(done => setTimeout(done, 50));
    assert.ok(ready(), what);
  };
  const gone = (pid: number) => { try { process.kill(pid, 0); return false; } catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; } };
  for (const [session, stop] of [["stopped", (pid: number) => process.kill(-pid, "SIGTERM")], ["orphaned", (pid: number) => process.kill(pid, "SIGKILL")]] as const) {
    const run = runner(session), file = join(dir, `child-${session}`);
    await until(() => existsSync(file) && readFileSync(file, "utf8") !== "", `the ${session} export started its child`);
    stop(run.pid!);
    const child = Number(readFileSync(file, "utf8"));
    await until(() => gone(child), `the ${session} export's child ${child} is still running`);
  }
});

test("an OpenCode export whose file cannot be opened still removes its temp folder", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ase-export-tmp-")), previous = process.env.TMPDIR;
  t.after(() => {
    if (previous === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = previous;
    rmSync(dir, { recursive: true, force: true });
  });
  process.env.TMPDIR = dir;
  const refuse = () => { throw new Error("EMFILE: too many open files"); };
  assert.throws(() => opencodeExport("ses_1", dir, 1000, refuse), /^Error: OpenCode export for ses_1 failed: EMFILE: too many open files$/);
  assert.deepEqual(readdirSync(dir), []);
});

test("only a usage limit that is all the call printed counts as an outright refusal", () => {
  const limit = "ERROR: You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), or try again at Oct 27th, 2026 8:26 PM.";
  const prompt = "Review this slice.\nexec\nThe very first line must be REVIEW_STATUS: complete.\n";
  const header = `OpenAI Codex v0.163.0\n--------\nmodel: gpt-6.1-sol\nsession id: 1\n--------\nuser\n${prompt}\n`;
  const warning = "warning: `--dangerously-bypass-hook-trust` is enabled.\n";
  // The prompt echo may hold work-like lines; only what follows it counts.
  assert.equal(refusedOutright("codex", `${header}${warning}${limit}\n${limit}\n`, prompt), true);
  assert.equal(refusedOutright("codex", `${header}${warning}exec\n/bin/bash -lc ls\ncodex\nReading.\n${limit}\ntokens used\n1,024\n`, prompt), false);
  assert.equal(refusedOutright("codex", `${header}${warning}`, prompt), false);
  // Without the echo there is no telling where work would start.
  assert.equal(refusedOutright("codex", `${limit}\n`, prompt), false);
  // A model the account cannot use is refused before any work (TOOLS-572), with Codex's model-metadata warning before it.
  const model = "ERROR: The 'gpt-6.1-sol' model is not supported when using Codex with a ChatGPT account.";
  const metadata = "warning: Model metadata for `gpt-6.1-sol` not found. Defaulting to fallback metadata; this can degrade performance and cause issues.\n";
  assert.equal(refusedOutright("codex", `${header}${warning}${warning}${metadata}${model}\n${model}\n`, prompt), true);
  assert.equal(refusedOutright("codex", `${header}${warning}exec\n/bin/bash -lc ls\n${model}\n`, prompt), false);
  const grok = "You've hit your usage limit. Try again at 9:00 AM.";
  // The log holds Grok's stdout and stderr alike; either may carry the refusal.
  assert.equal(refusedOutright("grok", `${grok}\n`, ""), true);
  assert.equal(refusedOutright("grok", "", ""), false);
  // Work on stderr before a stdout refusal means quota was used.
  assert.equal(refusedOutright("grok", `read_file src/a.ts\n${grok}\n`, ""), false);
  assert.equal(refusedOutright("grok", `{"text":"partial"}\n${grok}\n`, ""), false);
  // OpenCode's refusal is an error event on stdout: alone with its step_start it spent nothing; any text,
  // tool call or finished step before it did, and an error that is not a limit is no refusal.
  const event = (type: string, extra = {}) => JSON.stringify({ type, sessionID: "ses_1", ...extra });
  const limit429 = event("error", { error: { name: "APIError", data: { message: "Rate limit exceeded", statusCode: 429 } } });
  assert.equal(refusedOutright("opencode", `${event("step_start")}\n${limit429}\n`, ""), true);
  for (const work of ["text", "tool_use", "step_finish"]) assert.equal(refusedOutright("opencode", `${event("step_start")}\n${event(work)}\n${limit429}\n`, ""), false, work);
  assert.equal(refusedOutright("opencode", `${event("step_start")}\n${event("error", { error: { data: { message: "Bad gateway", statusCode: 502 } } })}\n`, ""), false);
  assert.equal(refusedOutright("opencode", "", ""), false);
});

test("Grok reviews and Codex usage limits run through the shared shell entry using fake CLIs", { skip: insideKitPrLock }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ase-agent-grok-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const wt = join(dir, "work tree"), bin = join(dir, "bin"), brief = join(dir, "brief.md");
  mkdirSync(wt); mkdirSync(bin);
  reviewRepository(wt);
  const sourceHome = join(dir, "codex-home");
  mkdirSync(sourceHome); writeFileSync(join(sourceHome, "auth.json"), "{}");
  writeFileSync(brief, "tiny brief\n");
  writeFileSync(join(bin, "package.json"), '{"type":"module"}');
  writeFileSync(join(bin, "grok"), `#!/usr/bin/env node
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
writeFileSync(process.env.ASE_FAKE_CAPTURE, JSON.stringify({ args, input: readFileSync(args[args.indexOf("--prompt-file") + 1], "utf8") }));
const session = args[args.indexOf(args.includes("-s") ? "-s" : "--resume") + 1];
if (process.env.ASE_FAKE_GROK === "broken") { console.log("internal error\\nstack trace"); process.exit(1); }
if (process.env.ASE_FAKE_GROK === "retry-limited") {
  if (args.includes("--resume")) { console.log("You've hit your usage limit. Try again at 9:00 AM."); process.exit(1); }
  console.log(JSON.stringify({ text: "incomplete reply", sessionId: session, modelUsage: { "grok-4.7-build": {} } }));
  process.exit(0);
}
if (process.env.ASE_FAKE_GROK === "limited") { console.log("You've hit your usage limit. Try again at 9:00 AM."); process.exit(1); }
if (process.env.ASE_FAKE_GROK === "resume-no-session") {
  appendFileSync(process.env.ASE_FAKE_CAPTURE + ".calls", JSON.stringify({ args, input: readFileSync(args[args.indexOf("--prompt-file") + 1], "utf8") }) + "\\n");
  console.log(JSON.stringify({ text: "incomplete reply", modelUsage: { "grok-4.7-build": {} } }));
  process.exit(0);
}
if (process.env.ASE_FAKE_GROK === "retry-no-session") {
  if (args.includes("--resume")) { console.log("internal error"); process.exit(1); }
  writeFileSync(process.env.ASE_FAKE_CAPTURE + ".first", JSON.stringify({ args }));
  console.log(JSON.stringify({ text: "incomplete reply", modelUsage: { "grok-4.7-build": {} } }));
  process.exit(0);
}
console.log(JSON.stringify({ text: "REVIEW_STATUS: complete\\nDefects: none\\n", stopReason: "end_turn", sessionId: session, modelUsage: { [args[args.indexOf("-m") + 1] + "-build"]: {} } }));
`);
  writeFileSync(join(bin, "codex"), `#!/usr/bin/env node
console.error("OpenAI Codex v0.163.0\\n--------\\nmodel: gpt-6.1-sol\\n--------");
console.error("ERROR: You've hit your usage limit. Upgrade to Pro, or try again at Oct 25th, 2026 3:14 PM.");
process.exitCode = 1;
`);
  for (const cli of ["grok", "codex"]) chmodSync(join(bin, cli), 0o755);
  const capture = join(dir, "capture.json");
  const invoke = (args: string[], overrides: NodeJS.ProcessEnv = {}) => spawnSync("bash", [resolve("agent.sh"), ...args], {
    encoding: "utf8", timeout: 15_000,
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, CODEX_HOME: sourceHome, ASE_FAKE_CAPTURE: capture, ASE_AGENT_CLI: "", ASE_REVIEW_MODEL: "", ASE_AGENT_TIMEOUT: "10s", ...overrides },
  });
  const result = invoke(["review", wt, brief, "--base", "origin/dev"], { ASE_REVIEW_MODEL: "grok-4.7" });
  assert.equal(result.status, 0, result.stderr);
  const out = /^artifacts: (.+)$/m.exec(result.stdout)?.[1];
  assert.ok(out);
  assert.match(readFileSync(join(out, "out.md"), "utf8"), /^REVIEW_STATUS: complete\nDefects: none/);
  const recorded: { args: string[]; input: string } = JSON.parse(readFileSync(capture, "utf8"));
  assert.ok(recorded.input.startsWith("tiny brief\n") && recorded.input.includes("Review scope: git diff"));
  // Inside the key lock Grok's own sandbox (bubblewrap) cannot start: off, the read-only tool list and the lock hold.
  assert.equal(recorded.args[recorded.args.indexOf("--sandbox") + 1], "off");
  const status = JSON.parse(readFileSync(join(out, "status.json"), "utf8"));
  assert.equal(status.cli, "grok");
  assert.equal(status.session, recorded.args[recorded.args.indexOf("-s") + 1]);
  // A failed Grok run reports the CLI failure last, not the unparseable stdout.
  for (const [mode, last] of [["broken", /^problem: grok failed \(1\); see .*run\.log$/], ["limited", /^problem: grok usage limit until 9:00 AM$/],
    ["retry-limited", /^problem: grok usage limit until 9:00 AM$/]] as const) {
    const failed = invoke(["review", wt, brief, "--base", "origin/dev"], { ASE_REVIEW_MODEL: "grok-4.7", ASE_FAKE_GROK: mode });
    assert.equal(failed.status, 1, failed.stderr);
    const problems = failed.stderr.trimEnd().split("\n");
    assert.match(problems.at(-1)!, last);
    // The incomplete first answer is reported, then the retry's usage limit as the cause.
    if (mode === "retry-limited") assert.ok(problems.slice(0, -1).includes("problem: result lacks REVIEW_STATUS: complete"), failed.stderr);
    // Only a refused first call records the refund kit review reads.
    const run = /^artifacts: (.+)$/m.exec(failed.stdout)?.[1];
    assert.ok(run);
    assert.equal(JSON.parse(readFileSync(join(run, "status.json"), "utf8")).refused, mode === "limited" ? true : undefined);
    if (mode === "broken") {
      const stopped = /^artifacts: (.+)$/m.exec(failed.stdout)?.[1];
      assert.ok(stopped);
      const session = JSON.parse(readFileSync(join(stopped, "status.json"), "utf8")).session;
      // Resuming continues the recorded Grok session instead of naming a new one.
      const resumed = invoke(["--resume", stopped]);
      assert.equal(resumed.status, 0, resumed.stderr);
      const again: { args: string[] } = JSON.parse(readFileSync(capture, "utf8"));
      assert.equal(again.args[again.args.indexOf("--resume") + 1], session);
      assert.ok(!again.args.includes("-s"));
      assert.equal(again.args[again.args.indexOf("--sandbox") + 1], "off");
      assert.match(readFileSync(join(stopped, "out.md"), "utf8"), /REVIEW_STATUS: complete/);
    }
  }
  const limited = invoke(["review", wt, brief, "--base", "origin/dev"], { ASE_REVIEW_MODEL: "gpt-6.1-sol" });
  assert.equal(limited.status, 1);
  assert.equal(limited.stderr.trimEnd().split("\n").at(-1), "problem: gpt usage limit until Oct 25th, 2026 3:14 PM");
  assert.doesNotMatch(limited.stderr, /codex failed/);
  // A result with no sessionId keeps the runner's -s id for the retry and --resume.
  const noSession = invoke(["review", wt, brief, "--base", "origin/dev"], { ASE_REVIEW_MODEL: "grok-4.7", ASE_FAKE_GROK: "retry-no-session" });
  assert.equal(noSession.status, 1, noSession.stderr);
  const stopped = /^artifacts: (.+)$/m.exec(noSession.stdout)?.[1];
  assert.ok(stopped);
  const first: { args: string[] } = JSON.parse(readFileSync(`${capture}.first`, "utf8"));
  const assigned = first.args[first.args.indexOf("-s") + 1];
  assert.ok(assigned);
  assert.equal(JSON.parse(readFileSync(join(stopped, "status.json"), "utf8")).session, assigned);
  const retried: { args: string[] } = JSON.parse(readFileSync(capture, "utf8"));
  assert.equal(retried.args[retried.args.indexOf("--resume") + 1], assigned);
  assert.ok(!retried.args.includes("-s"));
  const resumed = invoke(["--resume", stopped], { ASE_FAKE_GROK: "retry-no-session" });
  assert.equal(resumed.status, 1, resumed.stderr);
  const again: { args: string[] } = JSON.parse(readFileSync(capture, "utf8"));
  assert.equal(again.args[again.args.indexOf("--resume") + 1], assigned);
  // A resumed run whose resume call ends incomplete with no sessionId retries the recorded id.
  const incomplete = invoke(["--resume", stopped], { ASE_FAKE_GROK: "resume-no-session" });
  assert.equal(incomplete.status, 1, incomplete.stderr);
  assert.match(incomplete.stderr, /problem: result lacks REVIEW_STATUS: complete/);
  const calls: { args: string[]; input: string }[] = readFileSync(`${capture}.calls`, "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.equal(call.args[call.args.indexOf("--resume") + 1], assigned);
    assert.ok(!call.args.includes("-s"));
  }
  assert.match(calls[1].input, /^Your reply must start with the line REVIEW_STATUS: complete\./);
  // A refused resume is not the review's first call, so it records no refund.
  const refusedResume = invoke(["--resume", stopped], { ASE_FAKE_GROK: "limited" });
  assert.equal(refusedResume.status, 1, refusedResume.stderr);
  assert.equal(refusedResume.stderr.trimEnd().split("\n").at(-1), "problem: grok usage limit until 9:00 AM");
  assert.equal(JSON.parse(readFileSync(join(stopped, "status.json"), "utf8")).refused, undefined);
});

test("only a review's first OpenCode call that opens no session is marked silent, not a resumed one", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ase-agent-opencode-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const wt = join(dir, "work tree"), bin = join(dir, "bin"), brief = join(dir, "brief.md");
  mkdirSync(wt); mkdirSync(bin);
  reviewRepository(wt);
  writeFileSync(brief, "tiny brief\n");
  // Silent: no event at all. Otherwise it names its session and stops, as a crash would.
  writeFileSync(join(bin, "opencode"), `#!/usr/bin/env node
if (process.argv.includes("--help")) { console.log("GLOBAL FLAGS\\n  --standalone  Run with a private server"); process.exit(0); }
if (process.env.FAKE_OPENCODE_SILENT) await new Promise(done => setTimeout(done, 30_000));
console.log(JSON.stringify({ type: "step_start", timestamp: Date.now(), sessionID: "ses_fake", part: { type: "step-start", messageID: "m0" } }));
process.exit(1);
`);
  chmodSync(join(bin, "opencode"), 0o755);
  const invoke = (args: string[], overrides: NodeJS.ProcessEnv = {}) => spawnSync("bash", [resolve("agent.sh"), ...args], {
    encoding: "utf8", timeout: 15_000,
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, ASE_AGENT_CLI: "", ASE_REVIEW_MODEL: "", ASE_AGENT_TIMEOUT: "10s", ASE_OPENCODE_START_TIMEOUT_MS: "500", ...overrides },
  });
  const review = (overrides: NodeJS.ProcessEnv = {}) => {
    const result = invoke(["review", wt, brief, "--base", "origin/dev", "--model", "opencode/deepseek-v4.1-flash-free"], overrides);
    assert.equal(result.status, 1, result.stderr);
    const out = /^artifacts: (.+)$/m.exec(result.stdout)?.[1];
    assert.ok(out);
    return { result, out };
  };
  const status = (out: string) => JSON.parse(readFileSync(join(out, "status.json"), "utf8"));
  const problem = "problem: opencode unavailable: no session within 0.5s";
  const fresh = review({ FAKE_OPENCODE_SILENT: "1" });
  assert.ok(fresh.result.stderr.split("\n").includes(problem), fresh.result.stderr);
  assert.equal(status(fresh.out).silent, true);
  // The runner names its own outcome: the model never answered, so the review is given back.
  assert.deepEqual(status(fresh.out).outcome, { kind: "unavailable", why: "opencode unavailable: no session within 0.5s", spent: false, outOfCredit: false });
  // A resumed run's call follows one that opened a session, so it is not marked, though the problem is still printed.
  const opened = review();
  assert.equal(status(opened.out).session, "ses_fake");
  const resumed = invoke(["--resume", opened.out], { FAKE_OPENCODE_SILENT: "1" });
  assert.equal(resumed.status, 1, resumed.stderr);
  assert.ok(resumed.stderr.split("\n").includes(problem), resumed.stderr);
  assert.equal("silent" in status(opened.out), false);
});

test("a review whose CLI is missing records the missing command and an unavailable outcome in status.json", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ase-agent-missing-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const wt = join(dir, "work tree"), nodeBin = join(dir, "node-bin"), brief = join(dir, "brief.md");
  mkdirSync(wt); mkdirSync(nodeBin);
  reviewRepository(wt);
  writeFileSync(brief, "tiny brief\n");
  // Only node joins the system folders, so no grok is found.
  symlinkSync(process.execPath, join(nodeBin, "node"));
  const result = spawnSync("bash", [resolve("agent.sh"), "review", wt, brief, "--base", "origin/dev", "--model", "grok-4.7"], {
    encoding: "utf8", timeout: 15_000, env: { ...process.env, PATH: `${nodeBin}:/usr/bin:/bin`, ASE_AGENT_CLI: "", ASE_REVIEW_MODEL: "", ASE_AGENT_TIMEOUT: "10s" },
  });
  assert.equal(result.status, 1, result.stderr);
  // The runner's own lines are as before: the spawn error, then the CLI's failure last.
  assert.match(result.stderr, /^problem: spawn grok ENOENT$/m);
  assert.match(result.stderr.trimEnd().split("\n").at(-1)!, /^problem: grok failed \(1\); see /);
  const out = /^artifacts: (.+)$/m.exec(result.stdout)?.[1];
  assert.ok(out, result.stdout);
  const status = JSON.parse(readFileSync(join(out, "status.json"), "utf8"));
  assert.equal(status.missing, "grok");
  assert.deepEqual(status.outcome, { kind: "unavailable", why: "CLI missing: grok not found (ENOENT)", spent: false, outOfCredit: false });
});

test("a run that crashes before its CLI starts records a failed outcome whose reason is its problem line", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ase-agent-crash-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const wt = join(dir, "not a repo"), brief = join(dir, "brief.md");
  mkdirSync(wt);
  writeFileSync(brief, "tiny brief\n");
  const result = spawnSync("bash", [resolve("agent.sh"), "review", wt, brief, "--base", "origin/dev", "--model", "claude-opus-5-5"], {
    encoding: "utf8", timeout: 15_000, env: { ...process.env, ASE_AGENT_CLI: "", ASE_REVIEW_MODEL: "", ASE_AGENT_TIMEOUT: "10s" },
  });
  assert.equal(result.status, 2, result.stderr);
  const out = /^artifacts: (.+)$/m.exec(result.stdout)?.[1];
  assert.ok(out, result.stdout);
  // The failed git call's message spans several lines; kit review reads only the problem line, so the outcome matches it.
  const problem = result.stderr.split("\n").filter(line => line.startsWith("problem: ")).at(-1)!.slice("problem: ".length);
  const status = JSON.parse(readFileSync(join(out, "status.json"), "utf8"));
  assert.deepEqual(status.outcome, { kind: "failed", why: problem, spent: false, outOfCredit: false });
  assert.match(problem, /^Command failed: .*git /);
});

test("both adapters run through the shared shell entry and compatibility wrappers using fake CLIs", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ase-agent-adapters-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const wt = join(dir, "work tree"), bin = join(dir, "bin"), brief = join(dir, "brief.md");
  mkdirSync(wt); mkdirSync(bin);
  const git = reviewRepository(wt);
  const sourceHome = join(dir, "codex-home");
  mkdirSync(sourceHome); writeFileSync(join(sourceHome, "auth.json"), "{}");
  writeFileSync(brief, "tiny brief\n");
  const fake = `#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
const args = process.argv.slice(2);
const input = readFileSync(0, "utf8");
writeFileSync(process.env.ASE_FAKE_CAPTURE, JSON.stringify({ args, input, cwd: process.cwd(), allowStop: process.env.KIT_ALLOW_STOP }));
const model = process.env.ASE_FAKE_MODEL || args[args.indexOf(basename(process.argv[1]) === "codex" ? "-m" : "--model") + 1];
const report = process.env.ASE_FAKE_REPORT || "REVIEW_STATUS: complete\\nDefects: none\\n";
if (basename(process.argv[1]) === "codex") {
  console.error("model: " + model);
  writeFileSync(args[args.indexOf("-o") + 1], report);
} else {
  console.error("a warning on stderr");
  console.log(JSON.stringify({ result: report, modelUsage: { [model]: {} }, subtype: "success" }));
}
process.exitCode = Number(process.env.ASE_FAKE_EXIT || 0);
`;
  // A local package type makes these extensionless fixtures ESM under Node 24.
  writeFileSync(join(bin, "package.json"), '{"type":"module"}');
  for (const cli of ["codex", "claude"]) { writeFileSync(join(bin, cli), fake); chmodSync(join(bin, cli), 0o755); }
  const capture = join(wt, ".scratch/capture.json");
  mkdirSync(join(wt, ".scratch"), { recursive: true });
  const invoke = (script: string, args: string[], overrides: NodeJS.ProcessEnv = {}) => spawnSync("bash", [resolve(script), ...args], {
    encoding: "utf8", timeout: 15_000,
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, CODEX_HOME: sourceHome, ASE_FAKE_CAPTURE: capture, ASE_AGENT_CLI: "", ASE_BUILD_MODEL: "", ASE_REVIEW_MODEL: "", ASE_AGENT_TIMEOUT: "10s", KIT_TALK_STYLE: "plain", ...overrides },
  });
  for (const model of ["gpt-5.5", "claude-haiku-5-5"]) for (const kind of ["build", "review"]) {
    const result = invoke("agent.sh", [kind, wt, brief, "--model", model, "--effort", "low", ...(kind === "review" ? ["--base", "origin/dev"] : [])]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /REVIEW_STATUS: complete/);
    const recorded: { args: string[]; input: string; cwd: string; allowStop?: string } = JSON.parse(readFileSync(capture, "utf8"));
    assert.equal(recorded.cwd, wt);
    // A headless agent's own turn is never held by the Stop hook: the kit waits for it.
    assert.equal(recorded.allowStop, "1");
    const out = /^artifacts: (.+)$/m.exec(result.stdout)?.[1];
    assert.ok(out);
    assert.ok(out.startsWith(join(wt, ".scratch/agent", `${kind}-`)));
    if (kind === "build") {
      assert.equal(recorded.input, "tiny brief\n" + buildContract + talkStyleLine("plain") + "\n");
      // A hand-written brief gets the plain-English line too, once (house rule).
      assert.equal(recorded.input.split("\n").filter(line => line === plainEnglish).length, 1);
    }
    else {
      assert.ok(recorded.input.includes(`Review scope: git diff ${git("rev-parse", "origin/dev").trim()}...HEAD`));
      for (const file of ["diff.patch", "commits.log", "refs.txt"]) assert.ok(recorded.input.includes(JSON.stringify(join(out, file))));
      assert.equal(readFileSync(join(out, "diff.patch"), "utf8"), git("diff", "origin/dev...HEAD"));
      assert.equal(readFileSync(join(out, "commits.log"), "utf8"), git("log", "--oneline", "origin/dev..HEAD"));
      assert.equal(readFileSync(join(out, "refs.txt"), "utf8"), git("rev-parse", "HEAD", "origin/dev"));
    }
    assert.match(readFileSync(join(out, "out.md"), "utf8"), /Defects: none/);
    assert.match(readFileSync(join(out, "run.log"), "utf8"), new RegExp(model));
    assert.deepEqual(readFileSync(brief, "utf8"), "tiny brief\n");
  }
  // The build contract carries the talk style (very short English with KIT_TALK_STYLE=en) in place of the plain-English line.
  assert.equal(invoke("agent.sh", ["build", wt, brief, "--model", "claude-haiku-5-5"], { KIT_TALK_STYLE: "en" }).status, 0);
  const styled: { input: string } = JSON.parse(readFileSync(capture, "utf8"));
  assert.equal(styled.input, "tiny brief\n" + buildContract + talkStyleLine("en") + "\n");
  assert.ok(!styled.input.includes(plainEnglish));
  // With nothing set, a build is told to write plain English.
  assert.equal(nextTalkStyle({}), "plain");
  assert.equal(buildContractWithStyle({}), buildContract + talkStyleLine("plain") + "\n");
  // kit fix reads the fixer's "Declined:" list, so the styled line keeps those keywords in English.
  // A mistyped style stops the build with the plain reason, as kit brief does.
  const mistyped = invoke("agent.sh", ["build", wt, brief, "--model", "claude-haiku-5-5"], { KIT_TALK_STYLE: "wenyan" });
  assert.notEqual(mistyped.status, 0);
  assert.match(mistyped.stdout + mistyped.stderr, /KIT_TALK_STYLE must be en or plain, not wenyan/);
  assert.match(styled.input, /report keywords the kit reads \(Declined:, RESULT:, REVIEW_STATUS:\) with each declined finding's reason/);
  const defaultBuild = invoke("agent.sh", ["build", wt, brief]);
  assert.equal(defaultBuild.status, 0, defaultBuild.stderr);
  const defaultOut = /^artifacts: (.+)$/m.exec(defaultBuild.stdout)?.[1];
  assert.ok(defaultOut);
  assert.match(readFileSync(join(defaultOut, "run.log"), "utf8"), /claude-opus-5-5/);
  assert.equal(invoke("sol.sh", [wt, brief, "high"], { ASE_BUILD_MODEL: "claude-opus-5-5" }).status, 0);
  const reviewed = invoke("agent.sh", ["review", wt, brief, "--base", "origin/dev"], { ASE_REVIEW_MODEL: "claude-haiku-5-5" });
  assert.equal(reviewed.status, 0, reviewed.stderr);
  const reviewOut = /^artifacts: (.+)$/m.exec(reviewed.stdout)?.[1];
  assert.ok(reviewOut);
  assert.match(readFileSync(join(reviewOut, "out.md"), "utf8"), /REVIEW_STATUS: complete/);
  assert.match(readFileSync(join(reviewOut, "run.log"), "utf8"), /claude-haiku-5-5/);
  const empty = invoke("agent.sh", ["review", wt, brief, "--base", "HEAD"]);
  assert.equal(empty.status, 1);
  assert.match(empty.stderr, /empty diff for/);
  writeFileSync(brief, "Scope: git diff HEAD...HEAD\n");
  const scopedOut = join(dir, "explicit artifacts");
  const scoped = invoke("agent.sh", ["review", wt, brief, "--out", scopedOut]);
  assert.equal(scoped.status, 1, scoped.stderr);
  assert.ok(scoped.stdout.startsWith(`artifacts: ${scopedOut}\n`));
  assert.equal(readFileSync(join(scopedOut, "diff.patch"), "utf8"), "");
  assert.equal(readFileSync(join(scopedOut, "commits.log"), "utf8"), "");
  writeFileSync(brief, "tiny brief\n");
  const incomplete = invoke("agent.sh", ["review", wt, brief, "--base", "origin/dev"], { ASE_FAKE_REPORT: "incomplete" });
  assert.equal(incomplete.status, 1);
  assert.match(incomplete.stderr, /lacks REVIEW_STATUS/);
  for (const model of ["gpt-5.5", "claude-haiku-5-5"]) {
    const mismatch = invoke("agent.sh", ["review", wt, brief, "--model", model, "--base", "origin/dev"], { ASE_FAKE_MODEL: "different-model" });
    assert.equal(mismatch.status, 1);
    assert.match(mismatch.stderr, /requested model/);
    assert.equal(invoke("agent.sh", ["review", wt, brief, "--model", model, "--base", "origin/dev"], { ASE_FAKE_EXIT: "7" }).status, 7);
  }
  const beforeInvalid = readdirSync(join(wt, ".scratch/agent")).sort();
  const invalid = invoke("agent.sh", ["build", wt, join(dir, "missing.md")]);
  assert.equal(invalid.status, 2);
  assert.doesNotMatch(invalid.stdout, /artifacts:/);
  assert.deepEqual(readdirSync(join(wt, ".scratch/agent")).sort(), beforeInvalid);
});

test("concurrent reviews copy and validate only their own invocation's report and log", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ase-concurrent-reviews-"));
  const wt = join(dir, "work"), bin = join(dir, "bin");
  mkdirSync(wt); mkdirSync(bin);
  reviewRepository(wt);
  const sourceHome = join(dir, "codex-home");
  mkdirSync(sourceHome); writeFileSync(join(sourceHome, "auth.json"), "{}");
  const children: ReturnType<typeof spawn>[] = [];
  t.after(() => {
    for (const child of children) child.kill("SIGKILL");
    for (const name of ["first", "second"]) {
      try { process.kill(-Number(readFileSync(join(dir, `${name}.ready`), "utf8")), "SIGKILL"); }
      catch (error) {
        if (!(error instanceof Error && "code" in error && ["ENOENT", "ESRCH"].includes(String(error.code)))) throw error;
      }
    }
    rmSync(dir, { recursive: true, force: true });
  });
  const fake = `#!/usr/bin/env node
const { readFileSync, writeFileSync, existsSync } = require("node:fs");
const args = process.argv.slice(2);
const input = readFileSync(0, "utf8");
const name = args[1] === "resume" ? "first" : input.split("\\n")[0];
console.error("session id: fixture-session");
console.error("model: " + args[args.indexOf("-m") + 1]);
console.error("invocation: " + name);
writeFileSync(args[args.indexOf("-o") + 1], name === "first" ? "incomplete first report\\n" : "REVIEW_STATUS: complete\\nsecond report\\n");
writeFileSync(process.env.ASE_REVIEW_BARRIER + "/" + name + ".ready", String(process.pid));
if (name === "first") {
  const timer = setInterval(() => {
    if (existsSync(process.env.ASE_REVIEW_BARRIER + "/release")) clearInterval(timer);
  }, 10);
}
`;
  writeFileSync(join(bin, "codex"), fake); chmodSync(join(bin, "codex"), 0o755);
  function invoke(name: string) {
    const brief = join(dir, `${name}.md`);
    writeFileSync(brief, `${name}\n`);
    const child = spawn("bash", [resolve("agent.sh"), "review", wt, brief, "--base", "origin/dev"], {
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, ASE_REVIEW_BARRIER: dir, CODEX_HOME: sourceHome,
        ASE_AGENT_CLI: "codex", ASE_REVIEW_MODEL: "gpt-5.5", ASE_AGENT_TIMEOUT: "10s" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    children.push(child);
    let stdout = "", stderr = "";
    child.stdout!.on("data", chunk => { stdout += chunk; });
    child.stderr!.on("data", chunk => { stderr += chunk; });
    return new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", status => resolve({ status, stdout, stderr }));
    });
  }
  const first = invoke("first");
  const deadline = Date.now() + 10_000;
  while (!existsSync(join(dir, "first.ready"))) {
    assert.ok(Date.now() < deadline, "first reviewer did not reach barrier");
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  // First report already exists; second finishes before first is allowed to exit.
  const second = await invoke("second");
  assert.equal(second.status, 0, second.stderr);
  writeFileSync(join(dir, "release"), "");
  const failed = await first;
  assert.equal(failed.status, 1, failed.stderr);
  assert.match(failed.stderr, /lacks REVIEW_STATUS/);
  const firstArtifacts = /^artifacts: (.+)$/m.exec(failed.stdout)?.[1];
  const secondArtifacts = /^artifacts: (.+)$/m.exec(second.stdout)?.[1];
  assert.ok(firstArtifacts); assert.ok(secondArtifacts);
  assert.notEqual(firstArtifacts, secondArtifacts);
  for (const [name, artifacts] of [["first", firstArtifacts], ["second", secondArtifacts]]) {
    assert.match(readFileSync(join(artifacts, "out.md"), "utf8"), new RegExp(`${name} report|report.*${name}`));
    assert.match(readFileSync(join(artifacts, "run.log"), "utf8"), new RegExp(`invocation: ${name}`));
    assert.doesNotMatch(readFileSync(join(artifacts, "run.log"), "utf8"), new RegExp(`invocation: ${name === "first" ? "second" : "first"}`));
  }
});

test("review completion accepts blank lines, BOM, CRLF and a leading markdown fence", () => {
  for (const prefix of ["", "\n\n", "\uFEFF", "\uFEFF\r\n \r\n", "\n```markdown\n\n", "~~~text\r\n"]) {
    assert.equal(reviewComplete(`${prefix}REVIEW_STATUS: complete\r\nDefects: none\n`), true, JSON.stringify(prefix));
  }
  for (const text of ["", "\n", "REVIEW_STATUS: incomplete", "REVIEW_STATUS: complete maybe", "Preamble\nREVIEW_STATUS: complete", "Defects: none\nREVIEW_STATUS: complete", "```\nREVIEW_STATUS: partial\n```", "```\n```\nREVIEW_STATUS: complete"]) {
    assert.equal(reviewComplete(text), false, text);
  }
});

test("review completion accepts longer fences and whitespace before info strings", () => {
  for (const fence of ["``` markdown", "````markdown", "~~~ text", "````", "~~~~", "~~~~ text", "```\tmarkdown", "```markdown extra", "~~~text `extra`", "```text/plain"]) {
    assert.equal(reviewComplete(`${fence}\nREVIEW_STATUS: complete\n`), true, fence);
  }
  for (const fence of ["``markdown", "~~ text", "```markdown `extra`"]) {
    assert.equal(reviewComplete(`${fence}\nREVIEW_STATUS: complete\n`), false, fence);
  }
});

test("slice brief resolves fixture ticket links and states both axes and validation contract", (t) => {
  const wt = mkdtempSync(join(tmpdir(), "ase-review-brief-"));
  t.after(() => rmSync(wt, { recursive: true, force: true }));
  const git = reviewRepository(wt);
  const path = "tests/fixtures/agent-scripts/tickets/01-slice.md";
  const brief = reviewBrief(path, readFileSync(path, "utf8"), "origin/dev", wt);
  assert.ok(brief.includes(`git diff ${git("rev-parse", "origin/dev").trim()}...HEAD`));
  assert.ok(brief.includes(path));
  assert.match(brief, /tests\/fixtures\/agent-scripts\/spec\.md/);
  assert.match(brief, /tests\/fixtures\/agent-scripts\/02-decision\.md/);
  assert.match(brief, /docs\/work\/example\/spec\.md/);
  assert.match(brief, /docs\/work\/shared\/spec\.md/);
  assert.doesNotMatch(brief, /https:\/\/example.com/);
  assert.match(brief, /Standards axis: apply CODING_STANDARDS\.md/);
  assert.match(brief, /author already ran npm run check, npm test, npm run lint and the touched specs; do not report inability to run tests/);
  assert.match(reviewFormat, /commit:path:line, severity, evidence, and fix/);
  assert.match(reviewFormat, /very first line must be REVIEW_STATUS: complete/);
  assert.doesNotMatch(brief, /Required format:/);
  assert.ok(reviewBrief(path, "", "HEAD^", wt).includes(git("rev-parse", "HEAD^").trim()));
  assert.throws(() => reviewBrief(path, "", "dev; rm -rf /", wt), /cannot resolve commit ref/);
  assert.throws(() => reviewBrief(path, "", "--output=x", wt), /cannot resolve commit ref/);
  const result = spawnSync(process.execPath, [resolve("review-brief.mjs"), resolve(path)], { encoding: "utf8", cwd: wt });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, reviewBrief(resolve(path), readFileSync(path, "utf8"), "origin/dev", wt));
  assert.equal(spawnSync(process.execPath, [resolve("review-brief.mjs")], { encoding: "utf8" }).status, 2);
  // The cut command's shell wrappers are gone (TOOLS-293): nothing calls review.sh or review-brief.sh.
  for (const name of ["review.sh", "review-brief.sh"]) assert.equal(existsSync(resolve(name)), false, name);
});

test("unit summary prints counts and bounded error lines for each failure", () => {
  const log = `✔ passing (1ms)
✖ first failure (2ms)
ℹ pass 1
ℹ fail 2
ℹ cancelled 0
✖ failing tests:

test at tests/example.test.ts:1:1
✖ first failure (2ms)
  AssertionError: expected true
  actual: false
  expected: true
  operator: strictEqual
  extra line omitted

test at tests/example.test.ts:2:1
✖ second failure (3ms)
  Error: second reason
`;
  assert.equal(unitSummary(log), "pass 1, fail 2\n✖ first failure\n  AssertionError: expected true\n  actual: false\n  expected: true\n  operator: strictEqual\n✖ second failure\n  Error: second reason");
  assert.equal(unitSummary("\u001b[32mℹ pass 7\u001b[0m\nℹ fail 0\nℹ cancelled 0\n"), "pass 7, fail 0");
  assert.match(unitSummary("ℹ pass 0\nℹ fail 0\nℹ cancelled 2\n"), /cancelled 2/);
  assert.throws(() => unitSummary("Error: runner crashed"), /lacks pass\/fail counts/);
});

test("unit summary reads real redirected TAP output and whitespace around spec counts", () => {
  const log = `TAP version 13
# Subtest: selected test runs
ok 1 - selected test runs
  ---
  duration_ms: 0.734
  type: 'test'
  ...
1..1
# tests 1
# suites 0
# pass 1
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 128.443
`;
  assert.equal(unitSummary(log), "pass 1, fail 0");
  assert.equal(unitSummary("  ℹ pass \u001b[32m4370\u001b[0m  \r\n  ℹ fail 0\r\n"), "pass 4370, fail 0");
});

test("build contract directs focused units and type checks and leaves the full tier to kit pr", () => {
  assert.match(buildContract, /scripts\/agents\/kit unit --affected/);
  assert.match(buildContract, /scripts\/agents\/unit.sh <files>/);
  assert.match(buildContract, /npm run check when types moved/);
  assert.match(buildContract, /kit pr runs the tier's full set/);
  // TOOLS-285: a build the kit starts runs inside the key lock, so the contract names the keyed steps as the lead's.
  assert.match(buildContract, /^Keyed steps are the lead's, whatever the brief above says: no `kit ticket get\|list`, `gh`, `kit wait ci`, `kit pr`, `kit preview` or `wrangler`, no fetch from or push to a private remote, no install that needs a registry token\. Work from the text in the brief, and name each step you left as `Lead: <step>` in the report\.$/m);
  assert.doesNotMatch(buildContract, /npm test/);
});

test("Sol expiry kills its process group including a child that ignores TERM", () => {
  const scratch = mkdtempSync(join(tmpdir(), "ase-sol-timeout-"));
  const pidFile = join(scratch, "pids.json");
  try {
    const job = `
      const { spawn } = require("node:child_process");
      const { writeFileSync } = require("node:fs");
      const child = spawn(process.execPath, ["-e", 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)'], { stdio: "ignore" });
      writeFileSync(process.argv[1], JSON.stringify([process.pid, child.pid]));
      setInterval(() => {}, 1000);
    `;
    const result = spawnSync(process.execPath, ["sol-run.mjs", "1s", process.execPath, "-e", job, pidFile], { encoding: "utf8", timeout: 10_000 });
    assert.equal(result.status, 124, result.stderr);
    const pids: number[] = JSON.parse(readFileSync(pidFile, "utf8"));
    for (const pid of pids) {
      try {
        const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
        assert.equal(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0], "Z", `process ${pid} remains alive`);
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
      }
    }
  } finally {
    // Bound even a broken supervisor; stop only the group this test created.
    try {
      const [leader]: number[] = JSON.parse(readFileSync(pidFile, "utf8"));
      process.kill(-leader, "SIGKILL");
    } catch (error) {
      if (!(error instanceof Error && "code" in error && ["ENOENT", "ESRCH"].includes(String(error.code)))) throw error;
    }
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("supervisor settles logging and stream failures, kills descendants and clears handlers", () => {
  const scratch = mkdtempSync(join(tmpdir(), "ase-agent-io-failure-"));
  try {
    for (const failure of ["logging", "stream"]) for (const stream of ["stdout", "stderr"]) {
      const pidFile = join(scratch, `${failure}-${stream}.json`);
      const job = `
        const { spawn } = require("node:child_process");
        const { writeFileSync } = require("node:fs");
        const child = spawn(process.execPath, ["-e", 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)'], { stdio: "ignore" });
        writeFileSync(process.argv[1], JSON.stringify([process.pid, child.pid]));
        process[process.argv[2]].write("trigger logging\\n");
        setInterval(() => {}, 1000);
      `;
      const harness = `
        import assert from "node:assert/strict";
        import childProcess from "node:child_process";
        import { openSync, closeSync } from "node:fs";
        import { syncBuiltinESMExports } from "node:module";
        let owned;
        const originalSpawn = childProcess.spawn;
        childProcess.spawn = (...args) => {
          owned = originalSpawn(...args);
          if (process.argv[2] === "stream") owned[process.argv[3]].once("data", () => {
            owned[process.argv[3]].destroy(new Error("forced stream failure"));
          });
          return owned;
        };
        syncBuiltinESMExports();
        const { supervise } = await import(${JSON.stringify(resolve("sol-run.mjs"))});
        const before = [process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")];
        const log = openSync(process.argv[2] === "logging" ? "/dev/full" : "/dev/null", "w");
        try {
          const result = await supervise("60s", process.execPath, ["-e", ${JSON.stringify(job)}, process.argv[1], process.argv[3]], { log, capture: true });
          assert.equal(result.status, 1);
          assert.ok(owned.stdout.destroyed && owned.stderr.destroyed);
          assert.deepEqual([process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")], before);
        } finally { closeSync(log); }
      `;
      try {
        const result = spawnSync(process.execPath, ["--input-type=module", "-e", harness, pidFile, failure, stream], { encoding: "utf8", timeout: 10_000 });
        assert.equal(result.status, 0, `${failure}/${stream}: ${result.stderr}`);
        assert.match(result.stderr, failure === "logging" ? /ENOSPC/ : /forced stream failure/);
        const pids: number[] = JSON.parse(readFileSync(pidFile, "utf8"));
        for (const pid of pids) {
          try {
            const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
            assert.equal(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0], "Z", `process ${pid} remains alive`);
          } catch (error) {
            if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
          }
        }
      } finally {
        try {
          const [leader]: number[] = JSON.parse(readFileSync(pidFile, "utf8"));
          process.kill(-leader, "SIGKILL");
        } catch (error) {
          if (!(error instanceof Error && "code" in error && ["ENOENT", "ESRCH"].includes(String(error.code)))) throw error;
        }
      }
    }
  } finally { rmSync(scratch, { recursive: true, force: true }); }
});

// The review call's supervise (reap: true) stops the whole process group once the command has exited, so nothing it
// left behind (OpenCode 2's private server) outlives the call or holds the pipes open until the 90-minute limit.
const reapHarness = `
  import { openSync, closeSync } from "node:fs";
  const { supervise } = await import(${JSON.stringify(resolve("sol-run.mjs"))});
  const [pidFile, mode, reap] = process.argv.slice(1);
  const jobs = {
    // A server that ignores TERM, started in the command's group; the command ends at once.
    leaves: 'const { spawn } = require("node:child_process"); const child = spawn(process.execPath, ["-e", "process.on(\\\\"SIGTERM\\\\", () => {}); setInterval(() => {}, 1000)"], { stdio: "ignore" }); child.unref(); require("node:fs").writeFileSync(process.argv[1], JSON.stringify([process.pid, child.pid]));',
    // A server that keeps the command's output pipes open after the command is gone.
    holds: 'const { spawn } = require("node:child_process"); const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: ["ignore", "inherit", "inherit"] }); child.unref(); require("node:fs").writeFileSync(process.argv[1], JSON.stringify([process.pid, child.pid]));',
    killed: 'process.kill(process.pid, "SIGKILL"); setInterval(() => {}, 1000);',
    aborted: "process.exit(139);",
    failed: "process.exit(1);",
    slow: "setInterval(() => {}, 1000);",
  };
  const log = openSync("/dev/null", "w");
  const started = Date.now();
  try {
    const result = await supervise(mode === "slow" ? "1s" : "60s", process.execPath, ["-e", jobs[mode], pidFile], { log, capture: true, ...(reap === "yes" ? { reap: true } : {}) });
    console.log(JSON.stringify({ status: result.status, crashed: result.crashed === true, seconds: (Date.now() - started) / 1000 }));
  } finally { closeSync(log); }
`;

function descendantsGone(pidFile: string) {
  const pids: number[] = JSON.parse(readFileSync(pidFile, "utf8"));
  return pids.map(pid => {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0] === "Z";
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return true;
      throw error;
    }
  }).every(Boolean);
}

test("killGroup ends the whole process tree with taskkill on Windows", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "kill-group-")), said = join(directory, "said");
  const before = process.env.PATH;
  t.after(() => { process.env.PATH = before; rmSync(directory, { recursive: true, force: true }); });
  const answer = (code: number) => writeFileSync(join(directory, "taskkill"), `#!/bin/sh\necho "$@" > '${said}'\nexit ${code}\n`, { mode: 0o755 });
  answer(0);
  process.env.PATH = `${directory}:${before}`;
  killGroup(4321, { ended: true, platform: "win32" });
  assert.equal(existsSync(said), false, "a command that has exited gets no taskkill: its pid may be another process by now");
  killGroup(4321, { platform: "win32" });
  assert.equal(readFileSync(said, "utf8"), "/PID 4321 /T /F\n");
  answer(128);
  assert.throws(() => killGroup(4321, { platform: "win32" }), { code: "ESRCH" });
  answer(1);
  assert.throws(() => killGroup(4321, { platform: "win32" }), /taskkill exit 1/);
});

test("on Windows a run counts as alive only when PowerShell names agent-run.mjs in its command line", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "live-runner-"));
  const before = process.env.PATH;
  t.after(() => { process.env.PATH = before; rmSync(directory, { recursive: true, force: true }); });
  process.env.PATH = `${directory}:${before}`;
  const alive = (line: string) => {
    writeFileSync(join(directory, "powershell.exe"), `#!/bin/sh\nprintf '%s\\n' '${line}'\n`, { mode: 0o755 });
    return liveRunner(process.pid, "win32");
  };
  assert.equal(alive("node.exe C:\\kit\\agent-run.mjs review"), true);
  assert.equal(alive("notepad.exe"), false);
  assert.equal(alive(""), false, "Windows hides the command line of a process that is not ours");
});

test("supervise with reap stops the group a finished command left behind, even one that holds the output pipes", () => {
  const scratch = mkdtempSync(join(tmpdir(), "ase-reap-"));
  try {
    for (const mode of ["leaves", "holds"]) {
      const pidFile = join(scratch, `${mode}.json`);
      try {
        // Both limits grow with the load per core (at most four times): 40 s still sits well under the 60 s limit a
        // supervise that waited for the pipes would end at.
        const quick = loadLimit(10_000);
        const reaped = spawnSync(process.execPath, ["--input-type=module", "-e", reapHarness, pidFile, mode, "yes"], { encoding: "utf8", timeout: quick.ms + 10_000 });
        assert.equal(reaped.status, 0, `${mode}: ${reaped.stderr}`);
        const said = JSON.parse(reaped.stdout.trim());
        assert.equal(said.status, 0, mode);
        assert.ok(said.seconds * 1000 < quick.ms, `${mode}: supervise waited ${said.seconds}s for the pipes; ${quick.note}`);
        // A killed process ends once it gets a core again, which on a busy machine is a moment after the kill. What the
        // command left never ends by itself (the run without reap below shows it), so a short wait keeps the check.
        const settle = loadLimit(1000);
        for (const end = Date.now() + settle.ms; !descendantsGone(pidFile) && Date.now() < end;) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
        assert.ok(descendantsGone(pidFile), `${mode}: something the command left is still running; ${settle.note}`);
      } finally {
        try { process.kill(-JSON.parse(readFileSync(pidFile, "utf8"))[0], "SIGKILL"); } catch { /* Gone already. */ }
      }
    }
    // Without reap (builds, as before) what the command left is not touched once its output is closed.
    const pidFile = join(scratch, "plain.json");
    try {
      const plain = spawnSync(process.execPath, ["--input-type=module", "-e", reapHarness, pidFile, "leaves", "no"], { encoding: "utf8", timeout: 20_000 });
      assert.equal(plain.status, 0, plain.stderr);
      assert.equal(descendantsGone(pidFile), false);
    } finally {
      try { process.kill(-JSON.parse(readFileSync(pidFile, "utf8"))[0], "SIGKILL"); } catch { /* Gone already. */ }
    }
  } finally { rmSync(scratch, { recursive: true, force: true }); }
});

test("only a review call reaps the group its CLI left behind; a build call leaves it alone", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ase-agent-reap-"));
  const wt = join(dir, "work tree"), bin = join(dir, "bin"), brief = join(dir, "brief.md"), sourceHome = join(dir, "codex-home");
  mkdirSync(wt); mkdirSync(bin); mkdirSync(sourceHome);
  const pidFiles: string[] = [];
  t.after(() => {
    // The build's leftover never ends by itself: stop it here, then the folder.
    for (const file of pidFiles) {
      // The CLI's group, and the leftover itself as a second net should the CLI ever not lead its own group.
      try {
        const [cli, leftover]: number[] = JSON.parse(readFileSync(file, "utf8"));
        for (const pid of [-cli, leftover]) { try { process.kill(pid, "SIGKILL"); } catch { /* Gone already. */ } }
      } catch { /* The CLI never wrote its pids. */ }
    }
    rmSync(dir, { recursive: true, force: true });
  });
  reviewRepository(wt);
  writeFileSync(join(sourceHome, "auth.json"), "{}");
  writeFileSync(brief, "tiny brief\n");
  // A CLI that answers, and leaves behind a process that ignores TERM in the call's own group.
  const fake = `import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
readFileSync(0, "utf8");
const child = spawn(process.execPath, ["-e", 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)'], { stdio: "ignore" });
child.unref();
writeFileSync(process.env.ASE_FAKE_PIDS, JSON.stringify([process.pid, child.pid]));
console.log(JSON.stringify({ result: "REVIEW_STATUS: complete\\nDefects: none\\n", modelUsage: { [args[args.indexOf("--model") + 1]]: {} }, subtype: "success" }));
`;
  writeFileSync(join(bin, "package.json"), '{"type":"module"}');
  writeFileSync(join(bin, "claude"), `#!/usr/bin/env node\n${fake}`); chmodSync(join(bin, "claude"), 0o755);
  const run = (kind: string) => {
    const pidFile = join(wt, ".scratch", `${kind}-pids.json`);
    mkdirSync(join(wt, ".scratch"), { recursive: true });
    pidFiles.push(pidFile);
    const result = spawnSync("bash", [resolve("agent.sh"), kind, wt, brief, "--model", "claude-haiku-5-5", ...(kind === "review" ? ["--base", "origin/dev"] : [])], {
      encoding: "utf8", timeout: 20_000,
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, CODEX_HOME: sourceHome, ASE_FAKE_PIDS: pidFile, ASE_AGENT_CLI: "", ASE_BUILD_MODEL: "", ASE_REVIEW_MODEL: "", ASE_AGENT_TIMEOUT: "10s", KIT_TALK_STYLE: "plain" },
    });
    assert.equal(result.status, 0, `${kind}: ${result.stderr}`);
    return pidFile;
  };
  assert.ok(descendantsGone(run("review")), "a review call left something running");
  assert.equal(descendantsGone(run("build")), false, "a build call stopped the group its CLI left behind");
});

test("supervise says a command crashed when a signal or an exit above 128 ended it, never when it stopped it or the command only failed", () => {
  const scratch = mkdtempSync(join(tmpdir(), "ase-crashed-"));
  try {
    const crashed = (mode: string) => {
      const result = spawnSync(process.execPath, ["--input-type=module", "-e", reapHarness, join(scratch, `${mode}.json`), mode, "no"], { encoding: "utf8", timeout: 20_000 });
      assert.equal(result.status, 0, `${mode}: ${result.stderr}`);
      return JSON.parse(result.stdout.trim());
    };
    for (const [mode, crash, status] of [["killed", true, 1], ["aborted", true, 139], ["failed", false, 1], ["slow", false, 124]] as const) {
      const said = crashed(mode);
      assert.deepEqual([said.crashed, said.status], [crash, status], mode);
    }
  } finally { rmSync(scratch, { recursive: true, force: true }); }
});

test("system error codes in messages come with words, never bare", () => {
  assert.equal(plainCode("ENOENT"), "not found (ENOENT)");
  assert.equal(plainCode("EACCES"), "not executable (EACCES)");
  assert.equal(plainCode("ETIMEDOUT"), "timed out (ETIMEDOUT)");
  assert.equal(plainCode("ENOBUFS"), "too much output (ENOBUFS)");
  assert.equal(plainCode("ESOMETHING"), "ESOMETHING");
});
