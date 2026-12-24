import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { kitEnv } from "./support/kit-env.ts";
import { tempOutsideGit } from "./support/temp-outside-git.ts";
import { fakeCfId, fakeCfSecret, fakeOrbit, fakeToken, fakeWorkspace } from "./support/fake-orbit.ts";

// kit doc: Orbit docs (pages) from the command line. Writes are a lead's only, every write takes --dry-run, and no doc
// command can delete, trash or empty anything.
const doc = resolve("kit.d/doc");
const secrets = [fakeToken, fakeCfId, fakeCfSecret];

type Run = { status: number | null; stdout: string; stderr: string; all: string };

function start(args: string[], env: NodeJS.ProcessEnv, input = ""): Promise<Run> {
  return new Promise(done => {
    const child = spawn(process.execPath, [doc, ...args], { env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.on("data", chunk => { stdout += chunk; });
    child.stderr.on("data", chunk => { stderr += chunk; });
    child.on("close", status => done({ status, stdout, stderr, all: stdout + stderr }));
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}

async function fixture(t: TestContext) {
  const home = tempOutsideGit("kit-doc-");
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const root = join(home, "project");
  mkdirSync(join(root, "scripts/agents"), { recursive: true });
  writeFileSync(join(root, "scripts/agents/kit.json"), JSON.stringify({ project: "kit-doc", branches: { land: "dev" } }));
  const env: NodeJS.ProcessEnv = { ...kitEnv(), HOME: home, KIT_ROOT: root, ORBIT_ROLE: "lead", ASE_OWNER: "test-lead", XDG_STATE_HOME: join(home, "state") };
  for (const name of ["XDG_CONFIG_HOME", "KIT_LIB_MJS", "KIT_LIB", "NODE_TEST_CONTEXT"]) delete env[name];
  const orbit = await fakeOrbit(t);
  const configPath = join(home, ".config/fleet/orbit.json");
  mkdirSync(join(home, ".config/fleet"), { recursive: true, mode: 0o700 });
  writeFileSync(configPath, JSON.stringify({ origin: orbit.origin, workspace_id: fakeWorkspace, token: fakeToken, cf_access_client_id: fakeCfId, cf_access_client_secret: fakeCfSecret }), { mode: 0o600 });
  chmodSync(configPath, 0o600);
  const logPath = join(home, "state/fleet/orbit.log");
  const run = async (args: string[], extra: NodeJS.ProcessEnv = {}, input = "") => {
    const output = await start(args, { ...env, ...extra }, input);
    for (const secret of secrets) assert.ok(!output.all.includes(secret), `a secret was printed by: ${args.join(" ")}`);
    if (!args.includes("--help")) assert.match(output.stdout.trimEnd().split("\n").at(-1)!, /^RESULT: (ok|fail) /, output.all);
    return output;
  };
  const file = (name: string, content: string | Buffer) => { const path = join(home, name); writeFileSync(path, content); return path; };
  const log = () => existsSync(logPath) ? readFileSync(logPath, "utf8") : "";
  // No doc command may ever send a DELETE, whatever the test did.
  t.after(() => assert.deepEqual(orbit.requests.filter(item => item.method === "DELETE").map(item => item.path), []));
  return { home, root, env, orbit, run, file, log };
}

const result = (output: Run) => output.stdout.trimEnd().split("\n").at(-1)!;
function ok(output: Run) { assert.equal(output.status, 0, output.all); assert.match(result(output), /^RESULT: ok /); return output; }
function refused(output: Run, pattern: RegExp, code?: number) {
  assert.notEqual(output.status, 0, output.all);
  if (code !== undefined) assert.equal(output.status, code, output.all);
  assert.match(result(output), /^RESULT: fail /);
  assert.match(output.all, pattern);
  return output;
}

test("kit doc --help names every command, says writes are a lead's and that nothing is deleted", async t => {
  const { run } = await fixture(t);
  const help = await run(["--help"]);
  assert.equal(help.status, 0);
  for (const command of ["list", "get", "create", "update", "upload", "--dry-run", "ORBIT_ROLE=lead"]) assert.ok(help.stdout.includes(command), command);
  assert.match(help.stdout, /never deletes/i);
  refused(await run(["delete", "x"]), /unknown command delete/, 2);
  refused(await run(["trash", "x"]), /unknown command trash/, 2);
});

test("kit doc list shows one line per doc, filters by project and keeps to --limit", async t => {
  const { run, orbit } = await fixture(t);
  const parent = orbit.addDoc({ title: "Brand guides" });
  orbit.addDoc({ title: "Techies Talk", parent_id: parent.id });
  orbit.addDoc({ title: "Third" });
  const listed = ok(await run(["list"]));
  assert.match(listed.stdout, new RegExp(`${parent.id}\\s+page\\s+Brand guides\\s+parent: none\\s+version: ${parent.version}`));
  assert.match(listed.stdout, new RegExp(`Techies Talk\\s+parent: ${parent.id}`));
  assert.match(result(listed), /doc list: 3 docs/);
  const limited = ok(await run(["list", "--limit", "2"]));
  assert.match(result(limited), /doc list: 2 docs; more exist/);
  const project = "22222222-2222-4222-8222-222222222222";
  ok(await run(["list", "--project", project]));
  assert.equal(orbit.requests.at(-1)!.query.get("project_id"), project);
  const json = ok(await run(["list", "--json"]));
  const items = JSON.parse(json.stdout.trimEnd().split("\n").slice(0, -1).join("\n"));
  assert.deepEqual(items.map((item: { title: string }) => item.title), ["Brand guides", "Techies Talk", "Third"]);
  refused(await run(["list", "--limit", "0"]), /--limit/, 2);
});

test("kit doc get shows the title, id, parent, private, version and link, then the markdown", async t => {
  const { run, orbit } = await fixture(t);
  const page = orbit.addDoc({ title: "Brand guides", markdown: "# Brand guides\n\nThree brands." });
  const shown = ok(await run(["get", page.id]));
  assert.match(shown.stdout, /Title: Brand guides/);
  assert.match(shown.stdout, new RegExp(`Id: ${page.id}`));
  assert.match(shown.stdout, /Parent: none/);
  assert.match(shown.stdout, /Private: no/);
  assert.match(shown.stdout, new RegExp(`Version: ${page.version}`));
  assert.match(shown.stdout, new RegExp(`Link: ${orbit.origin}/docs/${page.id}`));
  assert.match(shown.stdout, /# Brand guides\n\nThree brands\./);
  const json = ok(await run(["get", page.id, "--json"]));
  assert.equal(JSON.parse(json.stdout.trimEnd().split("\n").slice(0, -1).join("\n")).id, page.id);
  refused(await run(["get", "../tasks/TOOLS-1"]), /not a doc id/);
  refused(await run(["get", "33333333-3333-4333-8333-333333333333"]), /No such doc/);
});

test("kit doc create sends only the allowed fields, under a parent or private, and logs the write", async t => {
  const { run, orbit, file, log } = await fixture(t);
  const markdown = file("guide.md", "# Brand guides\n\nThe three brands.\n");
  const made = ok(await run(["create", "--title", "Brand guides", "--markdown-file", markdown, "--icon", "🎨"]));
  const created = orbit.docs.at(-1)!;
  assert.equal(created.title, "Brand guides");
  assert.equal(created.markdown, "# Brand guides\n\nThe three brands.\n");
  assert.deepEqual(Object.keys(orbit.requests.at(-1)!.body).sort(), ["icon", "markdown", "title"]);
  assert.match(made.stdout, new RegExp(`${created.id}\\s+${orbit.origin}/docs/${created.id}`));
  assert.match(result(made), new RegExp(`doc create ${created.id}`));
  assert.match(log(), new RegExp(`card=${created.id} action=doc-create fields=title,markdown,icon who=test-lead result=ok`));

  ok(await run(["create", "--title", "Techies Talk", "--parent", created.id, "--markdown-file", "-"], {}, "Talk text\n"));
  const child = orbit.docs.at(-1)!;
  assert.equal(child.parent_id, created.id);
  assert.equal(child.markdown, "Talk text\n");
  assert.deepEqual(Object.keys(orbit.requests.at(-1)!.body).sort(), ["markdown", "parent_id", "title"]);

  ok(await run(["create", "--title", "Notes", "--private"]));
  assert.equal(orbit.requests.at(-1)!.body.private, true);
  refused(await run(["create", "--title", "Both", "--parent", created.id, "--private"]), /root docs only/, 2);
  refused(await run(["create", "--markdown-file", markdown]), /needs --title/, 2);
  for (const request of orbit.writes()) for (const name of ["kind", "content"]) assert.ok(!(name in request.body), name);
});

test("kit doc update reads the version first, sends it as expected_version and retries once on a stale version", async t => {
  const { run, orbit, file, log } = await fixture(t);
  const page = orbit.addDoc({ title: "Brand guides", markdown: "old" });
  const before = page.version;
  ok(await run(["update", page.id, "--markdown-file", file("new.md", "new text")]));
  const patch = orbit.requests.find(item => item.method === "PATCH")!;
  assert.deepEqual(patch.body, { expected_version: before, markdown: "new text" });
  assert.equal(page.markdown, "new text");
  assert.match(log(), new RegExp(`card=${page.id} action=doc-update fields=markdown`));

  // Someone changes another field while we save: the retry goes through and keeps their edit.
  orbit.docControls.conflicts = 1;
  orbit.docControls.concurrentEdit = edited => { edited.markdown = "their text"; };
  ok(await run(["update", page.id, "--title", "Brand guides v2"]));
  assert.equal(page.title, "Brand guides v2");
  assert.equal(page.markdown, "their text");
  assert.equal(orbit.requests.filter(item => item.method === "PATCH").length, 3);

  // Someone changes the same field: nothing is overwritten and the refusal is logged.
  orbit.docControls.conflicts = 1;
  orbit.docControls.concurrentEdit = edited => { edited.title = "Edited elsewhere"; };
  refused(await run(["update", page.id, "--title", "Mine"]), /someone changed the title/);
  assert.equal(page.title, "Edited elsewhere");
  assert.match(log(), /action=doc-update fields=title .*result=fail:conflict/);

  orbit.docControls.conflicts = 2;
  orbit.docControls.concurrentEdit = edited => { edited.markdown = `${edited.markdown}+`; };
  refused(await run(["update", page.id, "--title", "Again"]), /changed again/);
  ok(await run(["update", page.id, "--clear-icon"]));
  assert.equal(orbit.requests.at(-1)!.body.icon, null);
  refused(await run(["update", page.id]), /nothing to change/, 2);
  refused(await run(["update", page.id, "--icon", "x", "--clear-icon"]), /not both/, 2);

  page.locked_at = new Date().toISOString();
  refused(await run(["update", page.id, "--title", "Locked"]), /locked/);
});

test("--dry-run prints the exact request and sends nothing; a helper may dry-run but never write", async t => {
  const { run, orbit, file, log } = await fixture(t);
  const page = orbit.addDoc({ title: "Brand guides" });
  const dry = ok(await run(["create", "--title", "New", "--parent", page.id, "--dry-run"]));
  assert.match(dry.stdout, new RegExp(`Would send: POST /workspaces/${fakeWorkspace}/docs`));
  assert.match(dry.stdout, /"title": "New"/);
  assert.match(dry.stdout, /Dry run: nothing was sent\./);
  const dryUpdate = ok(await run(["update", page.id, "--title", "T", "--dry-run"]));
  assert.match(dryUpdate.stdout, new RegExp(`Would send: PATCH /workspaces/${fakeWorkspace}/docs/${page.id}`));
  assert.match(dryUpdate.stdout, new RegExp(`"expected_version": ${page.version}`));
  const image = file("look.png", Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]));
  const dryUpload = ok(await run(["upload", page.id, image, "--dry-run"]));
  assert.match(dryUpload.stdout, new RegExp(`Would send: POST /workspaces/${fakeWorkspace}/docs/${page.id}/files`));
  assert.match(dryUpload.stdout, /look\.png, 7 bytes, image\/png/);
  assert.deepEqual(orbit.writes(), []);
  assert.equal(log(), "");

  const helper = { ORBIT_ROLE: "helper" };
  refused(await run(["create", "--title", "X"], helper), /only a lead may write to Orbit/);
  refused(await run(["update", page.id, "--title", "X"], helper), /only a lead may write to Orbit/);
  refused(await run(["upload", page.id, image], helper), /only a lead may write to Orbit/);
  ok(await run(["create", "--title", "X", "--dry-run"], helper));
  ok(await run(["list"], helper));
  assert.deepEqual(orbit.writes(), []);
});

test("kit doc upload sends one multipart file field and prints the url and a ready image line", async t => {
  const { run, orbit, file, log } = await fixture(t);
  const page = orbit.addDoc({ title: "Techies Talk" });
  const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 8, 7]);
  const image = file("thumb example.png", bytes);
  const sent = ok(await run(["upload", page.id, image]));
  const request = orbit.requests.at(-1)!;
  assert.match(String(request.headers["content-type"]), /^multipart\/form-data; boundary=/);
  assert.equal(request.headers.origin, orbit.origin);
  assert.deepEqual(request.body.multipart.fields, ["file"]);
  assert.equal(request.body.multipart.file.name, "thumb example.png");
  assert.equal(request.body.multipart.file.type, "image/png");
  assert.ok(Buffer.compare(request.body.multipart.file.bytes, bytes) === 0);
  const stored = orbit.docFiles.at(-1)!;
  assert.match(sent.stdout, new RegExp(`Url: ${stored.url}`));
  assert.ok(sent.stdout.includes(`![thumb example.png](${stored.url})`));
  assert.match(log(), new RegExp(`card=${page.id} action=doc-upload fields=file who=test-lead result=ok`));
  refused(await run(["upload", page.id, join(page.id, "missing.png")]), /cannot read/);
});

test("a doc write that would bring a secret into Orbit is refused and nothing is sent", async t => {
  const { run, orbit, file } = await fixture(t);
  const page = orbit.addDoc({ title: "Brand guides" });
  refused(await run(["create", "--title", "Leak", "--markdown-file", file("leak.md", `token ${fakeToken}`)]), /holds a secret/);
  refused(await run(["update", page.id, "--markdown-file", "-"], {}, `pass ${fakeCfSecret}`), /holds a secret/);
  refused(await run(["create", "--title", `orb_${"a".repeat(30)}`]), /holds a secret/);
  assert.deepEqual(orbit.writes(), []);
});

test("sizes over Orbit's limits are refused before anything is sent", async t => {
  const { run, orbit, file } = await fixture(t);
  const page = orbit.addDoc({ title: "Brand guides" });
  refused(await run(["create", "--title", "x".repeat(501)]), /title.*500/, 2);
  refused(await run(["create", "--title", "ok", "--icon", "x".repeat(65)]), /icon.*64/, 2);
  refused(await run(["update", page.id, "--markdown-file", file("big.md", "a".repeat(200_001))]), /200000 bytes/, 2);
  ok(await run(["create", "--title", "x".repeat(500), "--markdown-file", file("fits.md", "a".repeat(200_000))]));
  assert.equal(orbit.writes().length, 1);
});

test("no doc command and no doc call of the client can delete, trash or empty anything", () => {
  const sources = ["kit.d/doc", "doc-store.mjs"].map(path => readFileSync(resolve(path), "utf8"));
  for (const source of sources) assert.doesNotMatch(source, /"DELETE"|trashTask|\/permanent|trash\/empty|\.trash/);
  const client = readFileSync(resolve("orbit-client.mjs"), "utf8");
  const deletes = [...client.matchAll(/request\("DELETE"[^\n]*/g)].map(match => match[0]);
  assert.deepEqual(deletes, ['request("DELETE", taskPath(key), { query: { expected_version: version } }),']);
  assert.doesNotMatch(client, /\/permanent|trash\/empty/);
});

test("kit doc refuses a secret in an upload, blank input, and gives doc wording when Orbit's answer is lost", async t => {
  const { run, orbit, file, log } = await fixture(t);
  const page = orbit.addDoc({ title: "Brand guides", markdown: "keep me" });
  const writes = () => orbit.requests.filter(item => item.method !== "GET").length;

  refused(await run(["upload", page.id, file("notes.md", `token ${fakeToken}`)]), /holds a secret/);
  refused(await run(["upload", page.id, file("blob.bin", Buffer.concat([Buffer.from([0, 1, 2]), Buffer.from(fakeCfSecret)]))]), /holds a secret/);
  assert.equal(writes(), 0);

  refused(await run(["update", page.id, "--markdown-file", "-"], {}, ""), /blank/, 2);
  refused(await run(["update", page.id, "--title", "  "]), /blank/, 2);
  refused(await run(["create", "--title", ""]), /blank/, 2);
  refused(await run(["create", "--title", "Ok", "--markdown-file", "-"], {}, ""), /blank/, 2);
  refused(await run(["list", "--project", ""]), /blank/, 2);
  refused(await run(["list", "--limit", "1001"]), /whole number/, 2);
  refused(await run(["list", "--limit", "abc"]), /whole number/, 2);
  refused(await run(["create", "--title=Foo"]), /write it as --title <value>/, 2);
  const leaked = await run(["get", page.id, fakeCfSecret]);
  assert.equal(leaked.status, 2);
  for (const secret of secrets) assert.ok(!leaked.stdout.includes(secret) && !leaked.stderr.includes(secret));
  assert.equal(writes(), 0);
  assert.equal(page.markdown, "keep me");

  orbit.controls.answers.push("gateway-page");
  const lostCreate = refused(await run(["create", "--title", "New"]), /kit doc list/);
  assert.doesNotMatch(lostCreate.all, /card/);
  orbit.controls.answers.push("pass", "gateway-page");
  const lostUpdate = refused(await run(["update", page.id, "--title", "Changed"]), new RegExp(`kit doc get ${page.id}`));
  assert.doesNotMatch(lostUpdate.all, /card/);
  assert.match(log(), /action=doc-create .*result=fail:502/);
  assert.match(log(), /action=doc-update .*result=fail:502/);
});

test("kit doc upload prints a plain link for a pdf, and gives file wording when the answer is lost", async t => {
  const { run, orbit, file, log } = await fixture(t);
  const page = orbit.addDoc({ title: "Brand guides" });
  const pdf = ok(await run(["upload", page.id, file("guide.pdf", Buffer.from("%PDF-1.4 x"))]));
  assert.match(pdf.stdout, /^\[guide\.pdf\]\(/m);
  assert.doesNotMatch(pdf.stdout, /!\[/);
  const image = ok(await run(["upload", page.id, file("look.png", Buffer.from([0x89, 0x50, 0x4e, 0x47, 1]))]));
  assert.match(image.stdout, /^!\[look\.png\]\(/m);
  orbit.controls.answers.push("gateway-page");
  refused(await run(["upload", page.id, file("again.png", Buffer.from([0x89, 0x50, 0x4e, 0x47, 2]))]), /file may or may not have been added/);
  assert.match(log(), /action=doc-upload .*result=fail:502/);
});
