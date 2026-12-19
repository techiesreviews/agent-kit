import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request, type IncomingMessage, type Server } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import { kitSettingsProblems } from "../kit-lib.mjs";
import { shareLinkOpens, shareNameReady } from "../share-name.mjs";
import { shareProxy } from "../share-proxy.mjs";
import { kitEnv } from "./support/kit-env.ts";

const kit = resolve("kit");
const key = "right-key";
const cookie = `kit_share=${key}`;

async function listen(t: TestContext, server: Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  return (server.address() as AddressInfo).port;
}
async function ask(port: number, path: string, options: { method?: string; headers?: Record<string, string>; body?: string } = {}) {
  const req = request({ host: "127.0.0.1", port, path, method: options.method ?? "GET", headers: options.headers });
  req.end(options.body);
  const [res] = await once(req, "response") as [IncomingMessage];
  let body = "";
  for await (const chunk of res.setEncoding("utf8")) body += chunk;
  return { status: res.statusCode, headers: res.headers, body };
}

test("the proxy lets nobody in without the key, and the key goes from the link into a cookie", async t => {
  const seen: string[] = [];
  const app = await listen(t, createServer((req, res) => { seen.push(req.url!); res.end("app"); }));
  const port = await listen(t, shareProxy({ port: app, key }));
  for (const [path, headers] of [["/", {}], ["/?kit=wrong", {}], ["/", { cookie: "kit_share=wrong" }], ["/", { cookie: "kit_share=" }], ["/", { cookie: `other=${key}` }]] as const) {
    const answer = await ask(port, path, { headers });
    assert.equal(answer.status, 404, path);
    assert.match(answer.headers["x-robots-tag"] as string, /noindex/);
  }
  assert.equal((await ask(port, `/?kit=${key}`, { method: "POST" })).status, 404);
  assert.deepEqual(seen, []);
  const first = await ask(port, `/a/b?x=1&kit=${key}&y=a%20b`);
  assert.equal(first.status, 302);
  assert.equal(first.headers.location, "/a/b?x=1&y=a%20b");
  assert.deepEqual(first.headers["set-cookie"], [`${cookie}; Path=/; HttpOnly; Secure; SameSite=Lax`]);
  assert.equal((await ask(port, `//other.site/?kit=${key}`)).headers.location, "/other.site/");
  assert.equal((await ask(port, "/a/b?x=1", { headers: { cookie } })).body, "app");
  assert.deepEqual(seen, ["/a/b?x=1"]);
});

test("the proxy keeps search engines out, with and without the key", async t => {
  const app = await listen(t, createServer((_req, res) => { res.setHeader("x-robots-tag", "all"); res.end("Allow: /"); }));
  const port = await listen(t, shareProxy({ port: app, key }));
  for (const headers of [{}, { cookie }]) assert.equal((await ask(port, "/robots.txt", { headers })).body, "User-agent: *\nDisallow: /\n");
  assert.equal((await ask(port, "/", { headers: { cookie } })).headers["x-robots-tag"], "noindex, nofollow, noarchive");
});

test("the app sees its own address, its own cookies and the body; its redirects stay on the link", async t => {
  const app = await listen(t, createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    if (req.url === "/go") { res.writeHead(303, { location: `http://localhost:${app}/next?a=1` }); return res.end(); }
    if (req.url === "/away") { res.writeHead(303, { location: `http://localhost:${app}1/next` }); return res.end(); }
    res.end(JSON.stringify({ method: req.method, host: req.headers.host, origin: req.headers.origin, cookie: req.headers.cookie, body }));
  }));
  const port = await listen(t, shareProxy({ port: app, key }));
  const send = async (origin: string) => JSON.parse((await ask(port, "/save", { method: "PUT", body: "héllo", headers: { host: "x.trycloudflare.com", origin, cookie: `a=1; ${cookie}; b=2` } })).body);
  assert.deepEqual(await send("https://x.trycloudflare.com"), { method: "PUT", host: `localhost:${app}`, origin: `http://localhost:${app}`, cookie: "a=1; b=2", body: "héllo" });
  // Another site stays another site to the app's own checks.
  assert.equal((await send("https://evil.example")).origin, "https://evil.example");
  assert.equal((await ask(port, "/go", { headers: { cookie } })).headers.location, "/next?a=1");
  assert.equal((await ask(port, "/away", { headers: { cookie } })).headers.location, `http://localhost:${app}1/next`);
});

test("an app that does not answer is a plain 502", async t => {
  const gone = createServer();
  const app = await listen(t, gone);
  gone.close();
  await once(gone, "close");
  const port = await listen(t, shareProxy({ port: app, key }));
  assert.equal((await ask(port, "/", { headers: { cookie } })).status, 502);
});

test("WebSockets pass with the key only", async t => {
  const server = createServer();
  server.on("upgrade", (_req, socket) => {
    socket.write("HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\n\r\n");
    socket.pipe(socket);
  });
  const app = await listen(t, server);
  const port = await listen(t, shareProxy({ port: app, key }));
  const talk = async (header: string) => {
    const socket = connect(port, "127.0.0.1");
    t.after(() => socket.destroy());
    socket.write(`GET /ws HTTP/1.1\r\nhost: x\r\nconnection: Upgrade\r\nupgrade: websocket\r\n${header}\r\n`);
    let text = "", sent = false;
    for await (const chunk of socket.setEncoding("utf8")) {
      text += chunk;
      if (!sent && text.includes("101 ")) { sent = true; socket.write("ping-pong"); }
      if (text.includes("ping-pong")) break;
    }
    return text;
  };
  assert.match(await talk(""), /^HTTP\/1\.1 404 /);
  assert.match(await talk(`cookie: ${cookie}\r\n`), /^HTTP\/1\.1 101 [\s\S]*ping-pong$/);
});

test("the link waits until Cloudflare's name servers know the address", async () => {
  const asked: string[] = [];
  const later = async (name: string) => { asked.push(name); if (asked.length === 1) throw new Error("ENOTFOUND"); return asked.length === 3; };
  assert.equal(await shareNameReady("two-words.trycloudflare.com", { every: 1, knows: later }), true);
  assert.deepEqual(asked, Array(3).fill("two-words.trycloudflare.com"));
});

test("the wait for the address ends when nothing confirms it", async () => {
  assert.equal(await shareNameReady("two-words.trycloudflare.com", { wait: 30, every: 1, knows: async () => { throw new Error("ETIMEOUT"); } }), false);
});

test("a link opens only when the proxy's own answer comes back through it", async () => {
  const visited: string[] = [];
  const answers = [() => { throw new Error("ENOTFOUND"); }, () => new Response("Disallow: /", { status: 530 }), () => new Response("a sign-in page"), () => new Response("User-agent: *\nDisallow: /\n")];
  const visit = async (url: string) => { visited.push(url); return answers[visited.length - 1](); };
  assert.equal(await shareLinkOpens("https://two-words.trycloudflare.com", { tries: 3, every: 1, visit }), false);
  visited.length = 0;
  assert.equal(await shareLinkOpens("https://two-words.trycloudflare.com", { tries: 4, every: 1, visit }), true);
  assert.deepEqual(visited, Array(4).fill("https://two-words.trycloudflare.com/robots.txt"));
});

// The command, with a fake cloudflared that names a link and then stays.
const tunnel = (after: string) => `#!/usr/bin/env node
const fs = require("fs");
fs.writeFileSync(process.env.SHARE_OUT + "/tunnel", JSON.stringify({ pid: process.pid, args: process.argv.slice(2) }));
console.error("see https://api.trycloudflare.com/tunnel");
console.error("INF |  https://two-words.trycloudflare.com  |");
${after}`;
const stays = 'console.error("INF Registered tunnel connection connIndex=0"); setInterval(() => {}, 1000);';
const appSource = `const child = require("child_process").spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { stdio: "ignore" });
require("http").createServer((q, s) => { s.end("my app"); if (q.url === "/quit") process.exit(0); }).listen(Number(process.argv[2] || process.env.PORT), "127.0.0.1");
require("fs").writeFileSync(process.env.SHARE_OUT + "/app", JSON.stringify({ pid: process.pid, child: child.pid, cwd: process.cwd() }));`;

// The fake link leads nowhere, so a visit to it goes to the proxy on this machine, or fails with SHARE_CLOSED set.
const visits = `const { readFileSync } = require("fs"), real = globalThis.fetch;
globalThis.fetch = async (url, options) => {
  if (process.env.SHARE_CLOSED) throw new Error("ENOTFOUND");
  const { args } = JSON.parse(readFileSync(process.env.SHARE_OUT + "/tunnel", "utf8"));
  return real(String(url).replace("https://two-words.trycloudflare.com", args.at(-1)), options);
};`;

function fixture(t: TestContext, { cloudflared = stays as string | null, share }: { cloudflared?: string | null; share?: object } = {}) {
  const root = mkdtempSync(join(tmpdir(), "kit-share-")), out = mkdtempSync(join(tmpdir(), "kit-share-out-")), bin = join(out, "bin");
  mkdirSync(bin);
  mkdirSync(join(root, "scripts/agents"), { recursive: true });
  writeFileSync(join(root, "scripts/agents/kit.json"), JSON.stringify({ project: "x", branches: { land: "dev" }, share }));
  writeFileSync(join(root, "app.cjs"), appSource);
  if (cloudflared !== null) { writeFileSync(join(bin, "cloudflared"), tunnel(cloudflared)); chmodSync(join(bin, "cloudflared"), 0o755); }
  writeFileSync(join(out, "visits.cjs"), visits);
  const base = kitEnv();
  // Without the fake, no real cloudflared of this machine may start either.
  const path = cloudflared === null ? base.PATH!.split(":").filter(folder => !existsSync(join(folder, "cloudflared"))).join(":") : `${bin}:${base.PATH}`;
  const env: NodeJS.ProcessEnv = { ...base, PATH: path, KIT_ROOT: root, KIT_BG_SCOPE: "off", KIT_SHARE_NAME_WAIT_MS: "0", SHARE_OUT: out, NODE_OPTIONS: `--require ${join(out, "visits.cjs")}` };
  const run = (args: string[], extra = {}) => spawnSync(kit, ["share", ...args], { cwd: root, env: { ...env, ...extra }, encoding: "utf8" });
  t.after(() => { run(["--stop"]); for (const folder of [root, out]) rmSync(folder, { recursive: true, force: true }); });
  const record = (name: string) => JSON.parse(readFileSync(join(out, name), "utf8"));
  return { root, out, env, run, record, log: () => readFileSync(join(root, ".scratch/kit-jobs/share/log"), "utf8") };
}
function live(pid: number) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return !["Z", "X"].includes(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0]);
  } catch { return false; }
}
async function until(condition: () => boolean, what: string) {
  const deadline = Date.now() + 20_000;
  while (!condition()) { assert.ok(Date.now() < deadline, what); await delay(20); }
}
const last = (text: string) => text.trimEnd().split("\n").at(-1)!;
const proxyPort = (f: ReturnType<typeof fixture>) => Number(/:(\d+)$/.exec(f.record("tunnel").args.at(-1))![1]);
const allGone = (f: ReturnType<typeof fixture>) => until(() => ![f.record("tunnel").pid, f.record("app").pid, f.record("app").child].some(live), "the app, what it started and the tunnel have ended");

test("kit share opens a link to the worktree's app, names it again and closes it on --stop", async t => {
  const f = fixture(t);
  const opened = f.run(["--", process.execPath, "app.cjs", "{port}"]);
  assert.equal(opened.status, 0, opened.stdout + opened.stderr);
  const [link] = opened.stdout.split("\n");
  assert.match(link, /^https:\/\/two-words\.trycloudflare\.com\/\?kit=[\w-]{24}$/);
  assert.match(last(opened.stdout), /^RESULT: ok share: open for at most 4h /);
  assert.match(f.log(), /did not confirm the address; trying it anyway/);
  assert.equal(f.record("app").cwd, f.root);
  const args = f.record("tunnel").args;
  assert.equal(readFileSync(args[args.indexOf("--config") + 1], "utf8"), "");
  const port = proxyPort(f);
  assert.equal((await ask(port, "/")).status, 404);
  assert.equal((await ask(port, "/", { headers: { cookie: `kit_share=${link.split("=")[1]}` } })).body, "my app");
  const again = f.run([]);
  assert.equal(again.status, 0, again.stdout);
  assert.equal(again.stdout.split("\n")[0], link);
  const stopped = f.run(["--stop"]);
  assert.equal(stopped.stdout, "RESULT: ok share: the link is closed\n");
  await allGone(f);
  assert.equal(f.run(["--stop"]).stdout, "RESULT: ok share: no link is open\n");
});

test("the link closes when the app ends, with all the app started", async t => {
  const f = fixture(t, { share: { run: "exec node app.cjs" } });
  const opened = f.run([]);
  assert.equal(opened.status, 0, opened.stdout + opened.stderr);
  await ask(proxyPort(f), "/quit", { headers: { cookie: `kit_share=${opened.stdout.split("\n")[0].split("=")[1]}` } }).catch(() => {}); // safe to drop: the app quits before it answers, and allGone checks that it did
  await allGone(f);
  assert.match(f.log(), /kit share: the app ended \(exit 0\); the link is closed/);
});

test("the link closes after its time limit, also without a user systemd", async t => {
  const f = fixture(t);
  const opened = f.run(["--max", "3", "--", process.execPath, "app.cjs"]);
  assert.equal(opened.status, 0, opened.stdout + opened.stderr);
  assert.match(last(opened.stdout), /at most 3s/);
  await allGone(f);
  assert.match(f.log(), /the time limit \(3s\) is over; the link is closed/);
});

test("the link closes when the worktree is removed", async t => {
  const f = fixture(t);
  assert.equal(f.run(["--", process.execPath, "app.cjs"]).status, 0);
  rmSync(f.root, { recursive: true, force: true });
  await allGone(f);
});

test("--port alone shares an app that already runs and leaves it running", async t => {
  const f = fixture(t);
  const app = spawn(process.execPath, ["-e", 'const s = require("http").createServer((q, r) => r.end("mine")).listen(0, "127.0.0.1", () => console.log(s.address().port))'], { stdio: ["ignore", "pipe", "ignore"] });
  t.after(() => app.kill());
  const port = String((await once(app.stdout, "data"))[0]).trim();
  // A command would meet another app's port: the link must never show that one.
  const taken = f.run(["--port", port, "--", process.execPath, "app.cjs"]);
  assert.equal(taken.status, 1);
  assert.match(last(taken.stdout), new RegExp(`^RESULT: fail share: port ${port} is in use already`));
  const opened = f.run(["--port", port]);
  assert.equal(opened.status, 0, opened.stdout + opened.stderr);
  assert.equal(f.run(["--stop"]).status, 0);
  await until(() => !live(f.record("tunnel").pid), "the tunnel has ended");
  assert.equal(app.exitCode, null);
});

test("a tunnel that ends or gives no link in time fails, shows the log and leaves nothing behind", async t => {
  const ended = fixture(t, { cloudflared: 'console.error("no route to Cloudflare"); process.exit(1);' });
  const first = ended.run(["--", process.execPath, "app.cjs"]);
  assert.equal(first.status, 1);
  assert.match(first.stdout, /no route to Cloudflare/);
  assert.match(last(first.stdout), /^RESULT: fail share: the app or the tunnel ended before the link opened/);
  await allGone(ended);
  const slow = fixture(t, { cloudflared: "setInterval(() => {}, 1000);" });
  const second = slow.run(["--", process.execPath, "app.cjs"], { KIT_SHARE_WAIT_MS: "2000" });
  assert.match(last(second.stdout), /^RESULT: fail share: no link in time; closed it again/);
  await allGone(slow);
});

test("a link that does not open is never printed", async t => {
  const f = fixture(t);
  const output = f.run(["--", process.execPath, "app.cjs"], { SHARE_CLOSED: "1" });
  assert.equal(output.status, 1);
  assert.match(output.stdout, /https:\/\/two-words\.trycloudflare\.com does not open from here; the link is closed/);
  assert.doesNotMatch(output.stdout, /\?kit=/);
  assert.match(last(output.stdout), /^RESULT: fail share: the app or the tunnel ended before the link opened/);
  await allGone(f);
});

test("the link closes when the tunnel ends later", async t => {
  const f = fixture(t, { cloudflared: 'console.error("INF Registered tunnel connection connIndex=0"); process.on("SIGUSR2", () => process.exit(1)); setInterval(() => {}, 1000);' });
  const opened = f.run(["--", process.execPath, "app.cjs"]);
  assert.equal(opened.status, 0, opened.stdout + opened.stderr);
  process.kill(f.record("tunnel").pid, "SIGUSR2");
  await allGone(f);
  assert.match(f.log(), /the tunnel ended \(exit 1\); the link is closed/);
});

test("the port in the settings is the one the app gets", async t => {
  const free = createServer(), port = await listen(t, free);
  free.close();
  await once(free, "close");
  const f = fixture(t, { share: { run: "exec node app.cjs", port } });
  const opened = f.run([]);
  assert.equal(opened.status, 0, opened.stdout + opened.stderr);
  assert.equal((await ask(port, "/")).body, "my app");
});

test("a second kit share while the first is opening says so and starts nothing", async t => {
  const f = fixture(t, { cloudflared: "setInterval(() => {}, 1000);" });
  const first = spawn(kit, ["share", "--", process.execPath, "app.cjs"], { cwd: f.root, env: f.env, stdio: "ignore" });
  t.after(() => first.kill());
  await until(() => existsSync(join(f.out, "tunnel")), "the first one has started its tunnel");
  assert.equal(f.run([]).stdout, "RESULT: fail share: a link is still opening; try again in a moment\n");
  assert.equal(f.run(["--stop"]).status, 0);
  await allGone(f);
});

test("kit share says what is missing or wrong", t => {
  const f = fixture(t, { cloudflared: null });
  assert.match(last(f.run(["--", "true"]).stdout), /^RESULT: fail share: cloudflared is not on PATH/);
  assert.match(last(f.run([]).stdout), /^RESULT: fail share: give the app's command after --/);
  for (const args of [["--port", "0"], ["--port", "x", "--", "true"], ["--max", "0", "--", "true"], ["--max", "25h", "--", "true"], ["--max", "soon", "--", "true"], ["--"], ["true"], ["--stop", "now"]]) {
    const output = f.run(args);
    assert.equal(output.status, 1, args.join(" "));
    assert.match(last(output.stdout), /^RESULT: fail share: /);
  }
  assert.equal(existsSync(join(f.root, ".scratch/kit-jobs/share")), false);
  const settings = (share: unknown) => kitSettingsProblems({ project: "x", branches: { land: "dev" }, share });
  for (const share of [{ run: "npm run dev" }, { run: "npm run dev", port: 5178 }, undefined]) assert.deepEqual(settings(share), []);
  for (const share of [null, "npm run dev", {}, { run: " " }, { run: "x", port: "5178" }, { run: "x", port: 0 }]) assert.match(settings(share)[0] ?? "", /^"share" must be /, JSON.stringify(share));
});
