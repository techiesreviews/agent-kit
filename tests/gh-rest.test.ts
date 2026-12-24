import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
// @ts-expect-error The kit's helpers are plain JavaScript without declarations.
import { ghRestJq, ghRestToken } from "../gh-rest.mjs";
// @ts-expect-error The kit's helpers are plain JavaScript without declarations.
import { kitGhCommand } from "../kit-lib.mjs";
import { githubStub } from "./support/github-stub.ts";
import { kitEnv } from "./support/kit-env.ts";

// gh-rest.mjs: the gh commands the kit uses, over GitHub's API, for a machine without gh (LexTop, Windows).
const script = resolve("gh-rest.mjs");
const token = "test-token-not-real-123";

function temp(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "gh-rest-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}
// No user git settings, so no real credential helper is ever asked.
const quietGit = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
function env(api: string, extra: Record<string, string | undefined> = {}) {
  const base: Record<string, string | undefined> = { ...kitEnv(), ...quietGit, GH_REPO: "test/repo", GH_TOKEN: token, KIT_GH_API: api, ...extra };
  for (const key of ["GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN", "GH_HOST"]) if (!(key in extra)) delete base[key];
  return base as NodeJS.ProcessEnv;
}
function gh(args: string[], environment: NodeJS.ProcessEnv, cwd?: string) {
  return new Promise<{ status: number | null; stdout: string; stderr: string }>((accept, reject) => {
    const child = spawn(process.execPath, [script, ...args], { env: environment, cwd, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8").on("data", (text: string) => { stdout += text; });
    child.stderr.setEncoding("utf8").on("data", (text: string) => { stderr += text; });
    child.on("error", reject);
    child.on("close", status => accept({ status, stdout, stderr }));
  });
}

test("kitGhCommand runs gh when PATH has it, and gh-rest.mjs with this Node when it does not or KIT_GH=rest", t => {
  const dir = temp(t), withGh = join(dir, "with"), without = join(dir, "without"), windows = join(dir, "windows");
  for (const folder of [withGh, without, windows]) mkdirSync(folder);
  writeFileSync(join(withGh, "gh"), "#!/bin/sh\n");
  chmodSync(join(withGh, "gh"), 0o755);
  writeFileSync(join(windows, "gh.exe"), "");
  const rest = { command: process.execPath, args: [script], rest: true };
  assert.deepEqual(kitGhCommand({ PATH: withGh }, "linux"), { command: "gh", args: [], rest: false });
  assert.deepEqual(kitGhCommand({ PATH: without }, "linux"), rest);
  assert.deepEqual(kitGhCommand({ PATH: withGh, KIT_GH: "rest" }, "linux"), rest);
  // Windows starts only a .exe or .com by its bare name, so a gh script does not count there.
  assert.deepEqual(kitGhCommand({ PATH: withGh }, "win32"), rest);
  assert.deepEqual(kitGhCommand({ PATH: `${without}:${windows}` }, "win32"), { command: "gh", args: [], rest: false });
  // KIT_BG_PLATFORM=win32 is the platform it takes by default, as the kit's other Windows paths do.
  assert.deepEqual(kitGhCommand({ PATH: withGh, KIT_BG_PLATFORM: "win32" }), rest);
});

test("ghRestToken takes GH_TOKEN, then GITHUB_TOKEN, the enterprise ones off github.com, then git's credential helper", t => {
  const dir = temp(t);
  assert.equal(ghRestToken({ ...quietGit, GH_TOKEN: "a", GITHUB_TOKEN: "b" }, "github.com"), "a");
  assert.equal(ghRestToken({ ...quietGit, GITHUB_TOKEN: "b", GH_ENTERPRISE_TOKEN: "c" }, "github.com"), "b");
  assert.equal(ghRestToken({ ...quietGit, GH_TOKEN: "a", GH_ENTERPRISE_TOKEN: "c" }, "git.example.com"), "c");
  assert.equal(ghRestToken({ ...quietGit, GH_TOKEN: "a", GITHUB_ENTERPRISE_TOKEN: "d" }, "git.example.com"), "d");
  // A helper that answers only for github.com: the one git would use for a push there.
  const helper = join(dir, "helper.sh");
  writeFileSync(helper, `#!/bin/sh\ntest "$1" = get || exit 0\ngrep -q '^host=github.com$' && printf 'username=x\\npassword=from-helper\\n'\n`);
  chmodSync(helper, 0o755);
  const helped = { ...quietGit, PATH: process.env.PATH, HOME: dir, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "credential.helper", GIT_CONFIG_VALUE_0: helper };
  assert.equal(ghRestToken(helped, "github.com"), "from-helper");
  // No helper answers and nothing may prompt: no token, at once.
  const started = Date.now();
  assert.equal(ghRestToken({ ...quietGit, PATH: process.env.PATH, HOME: dir }, "github.com"), "");
  assert.equal(ghRestToken(helped, "git.example.com"), "");
  assert.ok(Date.now() - started < 15000);
});

test("ghRestJq reads a path, with a // fallback, as gh --jq prints it", () => {
  assert.equal(ghRestJq({ sha: "abc" }, ".sha"), "abc");
  assert.equal(ghRestJq({ data: { repository: { mergeQueue: null } } }, '.data.repository.mergeQueue.id // ""'), "");
  assert.equal(ghRestJq({ data: { repository: { mergeQueue: { id: "Q1" } } } }, '.data.repository.mergeQueue.id // ""'), "Q1");
  assert.equal(ghRestJq({ mergeCommit: null }, ".mergeCommit.oid"), "null");
  assert.equal(ghRestJq({ n: 3 }, ".n"), "3");
  assert.throws(() => ghRestJq({}, ".a | length"), /unsupported --jq/);
});

test("pr list --state merged lists only the closed PRs that were merged", async t => {
  const stub = await githubStub(t, {
    "GET /repos/test/repo/pulls": { body: [{ number: 5, state: "closed", merged_at: null }, { number: 6, state: "closed", merged_at: "2026-12-10T00:00:00Z" }] },
  });
  const listed = await gh(["pr", "list", "--head", "feature", "--state", "merged", "--json", "number,state"], env(stub.url));
  assert.equal(listed.status, 0, listed.stderr);
  assert.deepEqual(JSON.parse(listed.stdout), [{ number: 6, state: "MERGED" }]);
  assert.match(stub.requests()[0].path, /[?&]state=closed(&|$)/);
});

test("pr list, pr create, pr view and pr comment go to the REST API with the token, and print what gh prints", async t => {
  const dir = temp(t);
  const stub = await githubStub(t, {
    "GET /repos/test/repo/pulls": { body: [{ number: 7, html_url: "https://github.com/test/repo/pull/7", head: { ref: "feature", sha: "a".repeat(40) } }] },
    "POST /repos/test/repo/pulls": { status: 201, body: { number: 8, html_url: "https://github.com/test/repo/pull/8" } },
    "GET /repos/test/repo/pulls/8": { body: { number: 8, html_url: "https://github.com/test/repo/pull/8", head: { ref: "feature", sha: "b".repeat(40) },
      base: { ref: "dev" }, state: "open", merged: false, merge_commit_sha: "c".repeat(40) } },
    "GET /repos/test/repo/issues/8/comments": { body: [{ user: { login: "lex" }, body: "hello", created_at: "2026-12-10T00:00:00Z", html_url: "u" }] },
    "POST /repos/test/repo/issues/8/comments": { status: 201, body: { html_url: "https://github.com/test/repo/pull/8#issuecomment-1" } },
  });
  const environment = env(stub.url);
  const listed = await gh(["pr", "list", "--head", "feature", "--base", "dev", "--state", "open", "--json", "number"], environment);
  assert.equal(listed.status, 0, listed.stderr);
  assert.deepEqual(JSON.parse(listed.stdout), [{ number: 7 }]);
  writeFileSync(join(dir, "body.md"), "The body\n");
  const created = await gh(["pr", "create", "--base", "dev", "--head", "feature", "--title", "A title", "--body-file", join(dir, "body.md")], environment);
  assert.equal(created.status, 0, created.stderr);
  assert.equal(created.stdout, "https://github.com/test/repo/pull/8\n");
  const viewed = await gh(["pr", "view", "8", "--json", "headRefName,headRefOid"], environment);
  assert.deepEqual(JSON.parse(viewed.stdout), { headRefName: "feature", headRefOid: "b".repeat(40) });
  const unmerged = await gh(["pr", "view", "8", "--json", "mergeCommit", "--jq", ".mergeCommit.oid"], environment);
  assert.equal(unmerged.stdout, "null\n");
  const comments = await gh(["pr", "view", "8", "--json", "comments"], environment);
  assert.deepEqual(JSON.parse(comments.stdout), { comments: [{ author: { login: "lex" }, body: "hello", createdAt: "2026-12-10T00:00:00Z", url: "u" }] });
  const commented = await gh(["pr", "comment", "8", "--body-file", join(dir, "body.md")], environment);
  assert.equal(commented.status, 0, commented.stderr);
  const requests = stub.requests();
  assert.deepEqual(requests.map(request => `${request.method} ${request.path}`), [
    "GET /repos/test/repo/pulls?head=test%3Afeature&base=dev&state=open&per_page=100",
    "POST /repos/test/repo/pulls", "GET /repos/test/repo/pulls/8", "GET /repos/test/repo/pulls/8",
    "GET /repos/test/repo/issues/8/comments?per_page=100", "POST /repos/test/repo/issues/8/comments"]);
  assert.deepEqual(requests[1].body, { base: "dev", head: "feature", title: "A title", body: "The body\n" });
  assert.deepEqual(requests[5].body, { body: "The body\n" });
  assert.ok(requests.every(request => request.authorization === `Bearer ${token}`));
  for (const output of [listed, created, viewed, unmerged, comments, commented]) assert.ok(!(output.stdout + output.stderr).includes(token));
});

test("gh api fills {owner}/{repo}, reads -F name=@file, types -F values, and posts graphql with its variables", async t => {
  const dir = temp(t);
  const stub = await githubStub(t, {
    "PATCH /repos/test/repo/pulls/8": { body: { number: 8 } },
    "POST /graphql": [{ body: { data: { repository: { mergeQueue: null } } } }, { body: { errors: [{ message: "Could not resolve to a Repository" }] } }],
    "GET /repos/test/repo/commits/main": { body: { sha: "d".repeat(40) } },
    "GET /repos/test/repo": { body: { full_name: "test/repo-renamed" } },
  });
  const environment = env(stub.url);
  writeFileSync(join(dir, "body.md"), "New body\n");
  const patched = await gh(["api", "--method", "PATCH", "repos/{owner}/{repo}/pulls/8", "-F", `body=@${join(dir, "body.md")}`], environment);
  assert.equal(patched.status, 0, patched.stderr);
  const queue = ["api", "graphql", "-f", "query=query($o:String!){x}", "-F", "o=test", "-F", "n=7", "-F", "b=true", "--jq", '.data.repository.mergeQueue.id // ""'];
  const found = await gh(queue, environment);
  assert.equal(found.status, 0, found.stderr);
  assert.equal(found.stdout, "\n");
  const failed = await gh(queue, environment);
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /Could not resolve to a Repository/);
  const sha = await gh(["api", "repos/{owner}/{repo}/commits/main", "--jq", ".sha"], environment);
  assert.equal(sha.stdout, `${"d".repeat(40)}\n`);
  const named = await gh(["repo", "view", "test/repo", "--json", "nameWithOwner", "--jq", ".nameWithOwner"], environment);
  assert.equal(named.stdout, "test/repo-renamed\n");
  const requests = stub.requests();
  assert.deepEqual(requests[0].body, { body: "New body\n" });
  assert.deepEqual(requests[1].body, { query: "query($o:String!){x}", variables: { o: "test", n: 7, b: true } });
});

test("gh api graphql without --jq prints GitHub's whole answer, data and all, as gh does", async t => {
  const body = { data: { repository: { object: { associatedPullRequests: { nodes: [] } } } } };
  const stub = await githubStub(t, { "POST /graphql": { body } });
  const answer = await gh(["api", "graphql", "-f", "query={x}"], env(stub.url));
  assert.equal(answer.status, 0, answer.stderr);
  assert.deepEqual(JSON.parse(answer.stdout), body);
});

test("pr merge merges the reviewed head by the method named, deletes the branch, and says when GitHub refuses", async t => {
  const stub = await githubStub(t, {
    "GET /repos/test/repo/pulls/8": { body: { number: 8, node_id: "PR_8", head: { ref: "feature", sha: "b".repeat(40), repo: { full_name: "test/repo" } } } },
    "PUT /repos/test/repo/pulls/8/merge": [{ body: { merged: true, sha: "c".repeat(40) } },
      { status: 405, body: { message: "Head branch is out of date. Review and try the merge again." } }],
    "DELETE /repos/test/repo/git/refs/heads/feature": { status: 204 },
  });
  const environment = env(stub.url);
  const merged = await gh(["pr", "merge", "8", "--rebase", "--delete-branch", "--match-head-commit", "b".repeat(40), "--repo", "test/repo"], environment);
  assert.equal(merged.status, 0, merged.stderr);
  const behind = await gh(["pr", "merge", "8", "--merge", "--match-head-commit", "b".repeat(40), "--repo", "test/repo"], environment);
  assert.equal(behind.status, 1);
  assert.match(behind.stderr, /Head branch is out of date\. Review and try the merge again\. \(HTTP 405\)/);
  const requests = stub.requests();
  assert.deepEqual(requests.map(request => `${request.method} ${request.path}`), ["GET /repos/test/repo/pulls/8", "PUT /repos/test/repo/pulls/8/merge",
    "DELETE /repos/test/repo/git/refs/heads/feature", "GET /repos/test/repo/pulls/8", "PUT /repos/test/repo/pulls/8/merge"]);
  assert.deepEqual(requests[1].body, { merge_method: "rebase", sha: "b".repeat(40) });
  assert.deepEqual(requests[4].body, { merge_method: "merge", sha: "b".repeat(40) });
});

test("pr merge --auto puts the PR in the merge queue with the reviewed head", async t => {
  const stub = await githubStub(t, {
    "GET /repos/test/repo/pulls/8": { body: { number: 8, node_id: "PR_8", head: { ref: "feature", sha: "b".repeat(40) } } },
    "POST /graphql": [{ body: { errors: [{ message: "Pull request is in clean status" }] } }, { body: { data: { enqueuePullRequest: { mergeQueueEntry: { id: "E" } } } } }],
  });
  const queued = await gh(["pr", "merge", "8", "--auto", "--squash", "--match-head-commit", "b".repeat(40), "--repo", "test/repo"], env(stub.url));
  assert.equal(queued.status, 0, queued.stderr);
  const [, auto, enqueue] = stub.requests();
  assert.match(auto.body.query, /enablePullRequestAutoMerge/);
  assert.deepEqual(auto.body.variables, { id: "PR_8", method: "SQUASH", head: "b".repeat(40) });
  assert.match(enqueue.body.query, /enqueuePullRequest/);
  assert.deepEqual(enqueue.body.variables, { id: "PR_8", head: "b".repeat(40) });
});

test("workflow list, run list, run view --json jobs and --log-failed answer in gh's field names", async t => {
  const stub = await githubStub(t, {
    "GET /repos/test/repo/actions/workflows": { body: { workflows: [{ id: 11, name: "Tests", state: "active", path: ".github/workflows/t.yml" }] } },
    "GET /repos/test/repo/actions/workflows/11/runs": { body: { workflow_runs: [{ id: 21, name: "Tests", status: "completed", conclusion: "failure",
      head_sha: "e".repeat(40), head_branch: "dev", created_at: "2026-12-10T00:00:00Z", html_url: "https://github.com/test/repo/actions/runs/21" }] } },
    "GET /repos/test/repo/actions/runs": { body: { workflow_runs: [{ id: 22, name: "Tests", status: "queued", conclusion: null, head_sha: "e".repeat(40), head_branch: "feature",
      created_at: "2026-12-10T00:00:01Z", html_url: "u" }] } },
    "GET /repos/test/repo/actions/runs/21/jobs": { body: { jobs: [
      { id: 31, name: "unit", status: "completed", conclusion: "failure", html_url: "j", steps: [{ name: "npm test", status: "completed", conclusion: "failure", number: 3 }] },
      { id: 32, name: "lint", status: "completed", conclusion: "success", html_url: "k", steps: [] }] } },
    "GET /repos/test/repo/actions/jobs/31/logs": { text: "2026-12-10T00:00:00.0000000Z not ok 1 - adds\n2026-12-10T00:00:01.0000000Z done\n" },
  });
  const environment = env(stub.url);
  const workflows = await gh(["workflow", "list", "--json", "id,name,state"], environment);
  assert.deepEqual(JSON.parse(workflows.stdout), [{ id: 11, name: "Tests", state: "active" }]);
  const runs = await gh(["run", "list", "--workflow", "11", "--branch", "dev", "--limit", "1", "--json", "workflowName,status,conclusion,headSha,createdAt,url,databaseId",
    "--commit", "e".repeat(40)], environment);
  assert.deepEqual(JSON.parse(runs.stdout), [{ workflowName: "Tests", status: "completed", conclusion: "failure", headSha: "e".repeat(40),
    createdAt: "2026-12-10T00:00:00Z", url: "https://github.com/test/repo/actions/runs/21", databaseId: 21 }]);
  const any = await gh(["run", "list", "--commit", "e".repeat(40), "--limit", "1", "--json", "headBranch,conclusion"], environment);
  assert.deepEqual(JSON.parse(any.stdout), [{ headBranch: "feature", conclusion: "" }]);
  const jobs = await gh(["run", "view", "21", "--json", "jobs"], environment);
  assert.deepEqual(JSON.parse(jobs.stdout).jobs[0], { name: "unit", status: "completed", conclusion: "failure", databaseId: 31, url: "j",
    steps: [{ name: "npm test", status: "completed", conclusion: "failure", number: 3 }] });
  const log = await gh(["run", "view", "21", "--log-failed"], environment);
  assert.equal(log.stdout, "unit\tUNKNOWN STEP\t2026-12-10T00:00:00.0000000Z not ok 1 - adds\nunit\tUNKNOWN STEP\t2026-12-10T00:00:01.0000000Z done\n");
  assert.deepEqual(stub.requests().map(request => request.path).slice(1, 3), [
    `/repos/test/repo/actions/workflows/11/runs?branch=dev&head_sha=${"e".repeat(40)}&per_page=1`, `/repos/test/repo/actions/runs?head_sha=${"e".repeat(40)}&per_page=1`]);
});

test("a host other than github.com takes the enterprise token, and with no token at all gh-rest says so, exit 4", async t => {
  const stub = await githubStub(t, { "GET /repos/team/site/pulls": { body: [] } });
  const enterprise = env(stub.url, { GH_REPO: "git.example.com/team/site", GH_TOKEN: undefined, GH_ENTERPRISE_TOKEN: "enterprise-token" });
  delete enterprise.GH_TOKEN;
  const listed = await gh(["pr", "list", "--head", "x", "--base", "main", "--state", "open", "--json", "number"], enterprise);
  assert.equal(listed.status, 0, listed.stderr);
  assert.equal(stub.requests()[0].authorization, "Bearer enterprise-token");
  const none = env(stub.url);
  delete none.GH_TOKEN;
  const refused = await gh(["pr", "list", "--head", "x", "--base", "main", "--json", "number"], none, temp(t));
  assert.equal(refused.status, 4);
  assert.match(refused.stderr, /no gh and no GitHub token/);
  assert.equal(stub.requests().length, 1);
});
