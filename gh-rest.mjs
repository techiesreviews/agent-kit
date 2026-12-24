#!/usr/bin/env node
/**
 * The gh commands the kit uses, over GitHub's own API, for a machine without gh (LexTop: Windows, Git Bash, no gh).
 * kitGhCommand (kit-lib.mjs) starts this with the running Node when PATH has no gh, or with KIT_GH=rest.
 *
 * It takes the same arguments as gh and prints what gh prints, for these commands only: api (REST and graphql), repo
 * view, pr list/create/view/comment/merge, workflow list, run list and run view (--json jobs, --log-failed). --jq takes
 * a plain path (.a.b) with an optional // fallback. Anything else fails with "unsupported".
 *
 * The repo is --repo, else GH_REPO (OWNER/NAME or HOST/OWNER/NAME), else origin's. The token is GH_TOKEN or
 * GITHUB_TOKEN (GH_ENTERPRISE_TOKEN or GITHUB_ENTERPRISE_TOKEN off github.com), else the one git's credential helper
 * keeps for that host: the one git pushes with. The token is never printed. With no token it says so and exits 4.
 * KIT_GH_API sets the API's address (tests); graphql is under it at /graphql. KIT_GH_TIMEOUT: the limit in seconds
 * for each request (default 60).
 */
import { spawnSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { kitGhRepo } from "./kit-lib.mjs";

/** The exit code when there is no token: the caller can tell it from a failed request. */
export const ghRestNoToken = 4;

/**
 * The token for host: the environment's first, then git's credential helper's, asked without any prompt (no terminal,
 * no askpass, no Git Credential Manager window) and from the temp folder, so no repo's own settings take part. "" when
 * there is none. git and gitArgs let a caller start git its own way (kit pr's guard).
 */
export function ghRestToken(env = process.env, host = "github.com", { git = "git", gitArgs = [] } = {}) {
  const names = host === "github.com" ? ["GH_TOKEN", "GITHUB_TOKEN"] : ["GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"];
  for (const name of names) if (env[name]) return env[name];
  const asked = spawnSync(git, [...gitArgs, "credential", "fill"], {
    cwd: tmpdir(), input: `protocol=https\nhost=${host}\n\n`, encoding: "utf8", timeout: 20_000, stdio: ["pipe", "pipe", "ignore"],
    env: { ...env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never", GIT_ASKPASS: "", SSH_ASKPASS: "" },
  });
  if (asked.status !== 0) return "";
  return /^password=(.+)$/m.exec(asked.stdout ?? "")?.[1].trim() ?? "";
}

/** { host, owner, name } of repo (OWNER/NAME or HOST/OWNER/NAME); a two-part name is on GH_HOST, else github.com. */
export function ghRestRepo(env = process.env, repo = "") {
  const parts = repo.split("/");
  if (parts.length === 3 && parts.every(Boolean)) return { host: parts[0].toLowerCase(), owner: parts[1], name: parts[2] };
  if (parts.length === 2 && parts.every(Boolean)) return { host: (env.GH_HOST || "github.com").toLowerCase(), owner: parts[0], name: parts[1] };
  throw new Error(`no GitHub repo: ${repo || "none"} (set GH_REPO=OWNER/NAME or pass --repo)`);
}

/** The REST and graphql addresses for host. */
export function ghRestUrls(env = process.env, host = "github.com") {
  if (env.KIT_GH_API) { const api = env.KIT_GH_API.replace(/\/+$/, ""); return { api, graphql: `${api}/graphql` }; }
  return host === "github.com" ? { api: "https://api.github.com", graphql: "https://api.github.com/graphql" }
    : { api: `https://${host}/api/v3`, graphql: `https://${host}/api/graphql` };
}

/** gh's --jq for a plain path: .a.b, or . for all, with an optional "// <JSON>" fallback for null or false. */
export function ghRestJq(value, expression) {
  const found = /^\s*(\.|(?:\.[A-Za-z_][\w]*)+)\s*(?:\/\/\s*(.+?))?\s*$/.exec(expression);
  if (!found) throw new Error(`unsupported --jq without gh: ${expression}`);
  let result = value;
  if (found[1] !== ".") for (const key of found[1].slice(1).split(".")) result = result == null ? null : result[key];
  if ((result == null || result === false) && found[2] !== undefined) {
    try { result = JSON.parse(found[2]); } catch { throw new Error(`unsupported --jq without gh: ${expression}`); }
  }
  return typeof result === "string" ? result : JSON.stringify(result ?? null);
}

// The flags that take a value. Only the long names, and gh api's -X, -f and -F: gh's one-letter names mean different
// things in different commands (-s is --state for pr list, --squash for pr merge), and the kit always writes them out.
const valued = new Set(["--json", "--jq", "--repo", "--method", "-X", "-f", "--raw-field", "-F", "--field", "--head", "--base", "--state", "--title",
  "--body-file", "--body", "--limit", "--workflow", "--branch", "--commit", "--match-head-commit", "--header"]);

// gh's arguments as { words, flag(...names): the last value given (true for a flag without one), fields: [[raw, "name=value"]] }.
function parse(argv, command) {
  const words = [], flags = new Map(), fields = [];
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    if (!argument.startsWith("-") || argument === "-") { words.push(argument); continue; }
    const equals = argument.startsWith("--") ? argument.indexOf("=") : -1;
    const name = equals > 0 ? argument.slice(0, equals) : argument;
    const takes = valued.has(name);
    const value = !takes ? true : equals > 0 ? argument.slice(equals + 1) : argv[++index];
    if (takes && value === undefined) throw new Error(`${name} needs a value`);
    if (command === "api" && ["-f", "--raw-field"].includes(name)) fields.push([true, value]);
    else if (command === "api" && ["-F", "--field"].includes(name)) fields.push([false, value]);
    else flags.set(name, value);
  }
  return { words, fields, flag: (...names) => names.map(name => flags.get(name)).find(value => value !== undefined) };
}

function fail(message, code = 1) {
  const error = new Error(message);
  error.exit = code;
  return error;
}

function client(env, repoName) {
  const repo = ghRestRepo(env, repoName);
  const urls = ghRestUrls(env, repo.host);
  const limit = Number(env.KIT_GH_TIMEOUT) > 0 ? Number(env.KIT_GH_TIMEOUT) : 60;
  let token;
  const headers = () => {
    token ??= ghRestToken(env, repo.host);
    if (!token) throw fail(`no gh and no GitHub token on this machine: set GH_TOKEN, or let git's credential helper keep one for ${repo.host}`, ghRestNoToken);
    return { accept: "application/vnd.github+json", authorization: `Bearer ${token}`, "user-agent": "agent-kit", "x-github-api-version": "2022-11-28" };
  };
  const fill = text => text.replaceAll("{owner}", repo.owner).replaceAll("{repo}", repo.name);
  const address = path => /^https?:\/\//.test(path) ? path : `${urls.api}/${fill(path).replace(/^\/+/, "")}`;
  async function call(method, path, body, { raw = false } = {}) {
    const response = await fetch(address(path), {
      method, headers: { ...headers(), ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(limit * 1000), redirect: "follow",
    });
    const text = await response.text();
    let data = null;
    if (!raw && text) try { data = JSON.parse(text); } catch { data = null; }
    if (!response.ok) {
      const said = data?.message ? [data.message, ...(data.errors ?? []).map(item => item?.message || item?.code).filter(Boolean)].join("; ") : text.trim().slice(0, 300);
      throw fail(`${said || response.statusText} (HTTP ${response.status})`);
    }
    return { data, text, link: response.headers.get("link") ?? "" };
  }
  // Every page of a list (GitHub's Link: rel="next"), up to ten.
  async function all(path, key) {
    const items = [];
    let next = path;
    for (let page = 0; next && page < 10; page++) {
      const { data, link } = await call("GET", next);
      items.push(...(key ? data?.[key] ?? [] : data ?? []));
      next = /<([^>]+)>;\s*rel="next"/.exec(link)?.[1];
    }
    return items;
  }
  async function graphql(query, variables) {
    const { data } = await call("POST", urls.graphql, { query, variables });
    if (data?.errors?.length) throw fail(`GraphQL: ${data.errors.map(error => error.message).join("; ")}`);
    return data;
  }
  return { repo, call, all, graphql, fill, path: tail => `repos/${repo.owner}/${repo.name}/${tail}` };
}

// The --json fields asked for, out of a record with gh's field names.
function pick(record, fields) {
  const out = {};
  for (const field of String(fields).split(",").map(name => name.trim()).filter(Boolean)) {
    if (!(field in record)) throw new Error(`unsupported --json field without gh: ${field}`);
    out[field] = record[field];
  }
  return out;
}

function print(value, options) {
  const jq = options.flag("--jq");
  return `${jq ? ghRestJq(value, jq) : JSON.stringify(value)}\n`;
}

function json(value, options) {
  const fields = options.flag("--json");
  if (!fields || fields === true) throw new Error("unsupported without gh: this command needs --json");
  return print(Array.isArray(value) ? value.map(item => pick(item, fields)) : pick(value, fields), options);
}

const pullState = pull => pull.merged_at || pull.merged ? "MERGED" : String(pull.state ?? "").toUpperCase();
const pullRecord = pull => ({
  number: pull.number, url: pull.html_url, state: pullState(pull), title: pull.title, body: pull.body ?? "", isDraft: Boolean(pull.draft),
  headRefName: pull.head?.ref, headRefOid: pull.head?.sha, baseRefName: pull.base?.ref,
  mergeCommit: pull.merged_at || pull.merged ? { oid: pull.merge_commit_sha } : null,
});
const runRecord = run => ({
  workflowName: run.name, status: run.status, conclusion: run.conclusion ?? "", headSha: run.head_sha, headBranch: run.head_branch,
  createdAt: run.created_at, url: run.html_url, databaseId: run.id, event: run.event, displayTitle: run.display_title,
});
const jobRecord = job => ({
  name: job.name, status: job.status, conclusion: job.conclusion ?? "", databaseId: job.id, url: job.html_url,
  steps: (job.steps ?? []).map(step => ({ name: step.name, status: step.status, conclusion: step.conclusion ?? "", number: step.number })),
});

function bodyText(options) {
  const file = options.flag("--body-file");
  if (typeof file === "string") return readFileSync(file === "-" ? 0 : file, "utf8");
  const body = options.flag("--body", "-b");
  return typeof body === "string" ? body : "";
}

const merges = { "--merge": "merge", "-m": "merge", "--rebase": "rebase", "-r": "rebase", "--squash": "squash", "-s": "squash" };

async function api(options, github) {
  const [endpoint] = options.words;
  if (!endpoint) throw new Error("gh api needs an endpoint");
  const values = {};
  for (const [raw, field] of options.fields) {
    const at = field.indexOf("=");
    if (at < 1) throw new Error(`bad field: ${field}`);
    const name = field.slice(0, at);
    let value = github.fill(field.slice(at + 1));
    if (!raw) {
      if (value.startsWith("@")) value = readFileSync(value === "@-" ? 0 : value.slice(1), "utf8");
      else if (value === "true" || value === "false") value = value === "true";
      else if (value === "null") value = null;
      else if (/^-?\d+$/.test(value)) value = Number(value);
    }
    values[name] = value;
  }
  if (endpoint === "graphql") {
    const { query, ...variables } = values;
    const data = await github.graphql(query, variables);
    return options.flag("--jq") ? print(data, options) : `${JSON.stringify(data)}\n`;
  }
  const method = String(options.flag("--method", "-X") || (Object.keys(values).length ? "POST" : "GET")).toUpperCase();
  let path = endpoint;
  if (method === "GET" && Object.keys(values).length) path += `${path.includes("?") ? "&" : "?"}${new URLSearchParams(Object.entries(values).map(([key, value]) => [key, String(value)]))}`;
  const { data, text } = await github.call(method, path, method === "GET" || !Object.keys(values).length ? undefined : values);
  if (options.flag("--jq")) return print(data, options);
  return text ? `${text}\n` : "";
}

async function pr(options, github) {
  const [action, number] = options.words;
  const { owner } = github.repo;
  if (action === "list") {
    const query = new URLSearchParams();
    const head = options.flag("--head", "-H"), base = options.flag("--base", "-B");
    if (typeof head === "string") query.set("head", head.includes(":") ? head : `${owner}:${head}`);
    if (typeof base === "string") query.set("base", base);
    // GitHub's API has no merged state: merged PRs are the closed ones with a merge time.
    const state = String(options.flag("--state", "-s") || "open").toLowerCase(), merged = state === "merged";
    query.set("state", merged ? "closed" : state);
    query.set("per_page", "100");
    const pulls = (await github.all(github.path(`pulls?${query}`))).filter(pull => !merged || pull.merged_at);
    return json(pulls.map(pullRecord).slice(0, Number(options.flag("--limit", "-L") || 30)), options);
  }
  if (action === "create") {
    const { data } = await github.call("POST", github.path("pulls"), {
      base: options.flag("--base", "-B"), head: options.flag("--head", "-H"), title: options.flag("--title", "-t"), body: bodyText(options),
      ...(options.flag("--draft", "-d") ? { draft: true } : {}),
    });
    return `${data.html_url}\n`;
  }
  if (!/^\d+$/.test(number ?? "")) throw new Error(`gh pr ${action} needs a PR number`);
  if (action === "view") {
    const fields = String(options.flag("--json") || "").split(",").filter(Boolean);
    if (!fields.length) throw new Error("unsupported without gh: pr view needs --json");
    let record = {};
    if (fields.some(field => field !== "comments")) record = pullRecord((await github.call("GET", github.path(`pulls/${number}`))).data);
    if (fields.includes("comments")) {
      const comments = await github.all(github.path(`issues/${number}/comments?per_page=100`));
      record.comments = comments.map(comment => ({ author: { login: comment.user?.login }, body: comment.body ?? "", createdAt: comment.created_at, url: comment.html_url }));
    }
    return json(record, options);
  }
  if (action === "comment") {
    const { data } = await github.call("POST", github.path(`issues/${number}/comments`), { body: bodyText(options) });
    return `${data.html_url}\n`;
  }
  if (action === "merge") {
    const method = Object.entries(merges).find(([flag]) => options.flag(flag))?.[1];
    if (!method) throw new Error("gh pr merge needs --merge, --rebase or --squash");
    const head = options.flag("--match-head-commit");
    const { data: pull } = await github.call("GET", github.path(`pulls/${number}`));
    if (options.flag("--auto")) {
      const variables = { id: pull.node_id, method: method.toUpperCase(), ...(typeof head === "string" ? { head } : {}) };
      try {
        await github.graphql("mutation($id:ID!,$method:PullRequestMergeMethod!,$head:GitObjectID){enablePullRequestAutoMerge(input:{pullRequestId:$id,mergeMethod:$method,expectedHeadOid:$head}){clientMutationId}}", variables);
      } catch (error) {
        // A PR that may merge now takes no auto-merge; one whose base has a merge queue goes into the queue instead.
        if (!/clean status/i.test(error.message)) throw error;
        await github.graphql("mutation($id:ID!,$head:GitObjectID){enqueuePullRequest(input:{pullRequestId:$id,expectedHeadOid:$head}){mergeQueueEntry{id}}}",
          { id: pull.node_id, ...(typeof head === "string" ? { head } : {}) });
      }
      return "";
    }
    await github.call("PUT", github.path(`pulls/${number}/merge`), { merge_method: method, ...(typeof head === "string" ? { sha: head } : {}) });
    const same = pull.head?.repo?.full_name?.toLowerCase() === `${owner}/${github.repo.name}`.toLowerCase();
    if (options.flag("--delete-branch", "-d") && same) {
      try { await github.call("DELETE", github.path(`git/refs/heads/${pull.head.ref.split("/").map(encodeURIComponent).join("/")}`)); }
      catch (error) { if (!/\(HTTP (404|422)\)$/.test(error.message)) throw error; }
    }
    return "";
  }
  throw new Error(`unsupported without gh: pr ${action}`);
}

async function workflow(options, github) {
  if (options.words[0] !== "list") throw new Error(`unsupported without gh: workflow ${options.words[0] ?? ""}`);
  const workflows = await github.all(github.path("actions/workflows?per_page=100"), "workflows");
  const shown = options.flag("--all", "-a") ? workflows : workflows.filter(item => item.state === "active");
  return json(shown.map(item => ({ id: item.id, name: item.name, state: item.state, path: item.path })), options);
}

async function run(options, github) {
  const [action, id] = options.words;
  if (action === "list") {
    const query = new URLSearchParams();
    const branch = options.flag("--branch", "-b"), commit = options.flag("--commit", "-c"), chosen = options.flag("--workflow", "-w");
    if (typeof branch === "string") query.set("branch", branch);
    if (typeof commit === "string") query.set("head_sha", commit);
    query.set("per_page", String(Math.min(100, Number(options.flag("--limit", "-L") || 20))));
    const at = typeof chosen === "string" ? `actions/workflows/${encodeURIComponent(chosen)}/runs` : "actions/runs";
    const { data } = await github.call("GET", github.path(`${at}?${query}`));
    return json((data?.workflow_runs ?? []).map(runRecord), options);
  }
  if (action === "view" && /^\d+$/.test(id ?? "")) {
    const jobs = (await github.all(github.path(`actions/runs/${id}/jobs?per_page=100`), "jobs")).map(job => ({ job, record: jobRecord(job) }));
    if (options.flag("--log-failed")) {
      let out = "";
      for (const { job } of jobs.filter(({ record }) => ["failure", "timed_out", "startup_failure"].includes(record.conclusion))) {
        const { text } = await github.call("GET", github.path(`actions/jobs/${job.id}/logs`), undefined, { raw: true });
        for (const line of text.replace(/^﻿/, "").split(/\r?\n/).filter((line, index, lines) => line || index < lines.length - 1)) out += `${job.name}\tUNKNOWN STEP\t${line}\n`;
      }
      return out;
    }
    return json({ jobs: jobs.map(({ record }) => record) }, options);
  }
  throw new Error(`unsupported without gh: run ${action ?? ""}`);
}

async function repoView(options, github) {
  const { data } = await github.call("GET", github.path("").replace(/\/$/, ""));
  return json({ nameWithOwner: data.full_name, url: data.html_url, visibility: String(data.visibility ?? "").toUpperCase() }, options);
}

/** Run one gh command line; resolves to what gh would print on stdout, or rejects with gh's message (exit on .exit). */
export async function ghRest(argv, env = process.env, cwd = process.cwd()) {
  const [command, ...rest] = argv;
  const options = parse(command === "repo" || command === "pr" || command === "run" || command === "workflow" ? rest.slice(1) : rest, command);
  if (command !== "api") options.words.unshift(rest[0]);
  const named = options.flag("--repo", "-R") ?? (command === "repo" && rest[0] === "view" ? options.words[1] : undefined);
  const github = client(env, typeof named === "string" ? named : env.GH_REPO || kitGhRepo(cwd, env));
  if (command === "api") return api(options, github);
  if (command === "pr") return pr(options, github);
  if (command === "run") return run(options, github);
  if (command === "workflow") return workflow(options, github);
  if (command === "repo" && rest[0] === "view") return repoView(options, github);
  throw new Error(`unsupported without gh: ${[command, rest[0]].filter(Boolean).join(" ")}`);
}

function main() {
  ghRest(process.argv.slice(2)).then(text => { process.stdout.write(text); }, error => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = error.exit ?? 1;
  });
}

let started = "";
try { started = pathToFileURL(realpathSync(process.argv[1] ?? "")).href; } catch { /* Imported, not started. */ }
if (started === import.meta.url) main();
