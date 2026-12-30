#!/usr/bin/env node
// A stand-in GitHub API for the tests of gh-rest.mjs, the kit's way to GitHub on a machine without gh. It runs as its own
// process, so a test that starts the kit with spawnSync still gets answers.
// Usage: github-stub.mjs <routes.json> <requests.jsonl>
// routes.json maps "METHOD /path" (no query) to one answer {status, body, text} or a list of them, given in turn, the last
// one again after that. Any other request gets 404. Each request is logged as a JSON line: method, path with its query,
// body and authorization header. The first line on stdout is the port.
import { appendFileSync, readFileSync } from "node:fs";
import { createServer } from "node:http";

const [routesFile, logFile] = process.argv.slice(2);
const routes = JSON.parse(readFileSync(routesFile, "utf8"));
const served = new Map();
let lastPullBody;

const server = createServer((request, response) => {
  let body = "";
  request.setEncoding("utf8");
  request.on("data", chunk => { body += chunk; });
  request.on("end", () => {
    const url = new URL(request.url, "http://stub");
    const key = `${request.method} ${url.pathname}`;
    const parsed = body ? JSON.parse(body) : null;
    appendFileSync(logFile, `${JSON.stringify({ method: request.method, path: url.pathname + url.search, body: parsed,
      authorization: request.headers.authorization ?? null })}\n`);
    const route = routes[key];
    const answers = Array.isArray(route) ? route : route ? [route] : [{ status: 404, body: { message: "Not Found" } }];
    const count = served.get(key) ?? 0;
    served.set(key, count + 1);
    const answer = answers[Math.min(count, answers.length - 1)];
    const status = answer.status ?? 200;
    if (status >= 200 && status < 300 && typeof parsed?.body === "string" &&
        ((request.method === "POST" && /\/pulls$/.test(url.pathname)) || (request.method === "PATCH" && /\/pulls\/\d+$/.test(url.pathname)))) {
      lastPullBody = parsed.body;
    }
    if (answer.text !== undefined) {
      response.writeHead(status, { "content-type": "text/plain" });
      response.end(answer.text);
    } else {
      let reply = answer.body;
      if (request.method === "GET" && /\/pulls\/\d+$/.test(url.pathname) && reply && typeof reply === "object" && !Array.isArray(reply) &&
          !("body" in reply) && lastPullBody !== undefined) {
        reply = { ...reply, body: lastPullBody };
      }
      response.writeHead(status, { "content-type": "application/json" });
      response.end(reply === undefined ? "" : JSON.stringify(reply));
    }
  });
});
server.listen(0, "127.0.0.1", () => { console.log(server.address().port); });
