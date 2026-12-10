import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { TestContext } from "node:test";

export type StubAnswer = { status?: number; body?: unknown; text?: string };
export type StubRequest = { method: string; path: string; body: any; authorization: string | null };

/**
 * A stand-in GitHub API in its own process (github-stub.mjs), stopped when the test ends. `url` goes in KIT_GH_API;
 * `requests()` reads what it was asked so far.
 */
export async function githubStub(t: TestContext, routes: Record<string, StubAnswer | StubAnswer[]>) {
  const dir = mkdtempSync(join(tmpdir(), "kit-github-stub-"));
  const routesFile = join(dir, "routes.json"), log = join(dir, "requests.jsonl");
  writeFileSync(routesFile, JSON.stringify(routes));
  writeFileSync(log, "");
  const server = spawn(process.execPath, [resolve(import.meta.dirname, "github-stub.mjs"), routesFile, log], { stdio: ["ignore", "pipe", "inherit"] });
  t.after(() => { server.kill("SIGKILL"); rmSync(dir, { recursive: true, force: true }); });
  const port = await new Promise<string>((accept, reject) => {
    let text = "";
    server.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
      text += chunk;
      if (text.includes("\n")) accept(text.trim());
    });
    server.once("exit", code => reject(new Error(`github stub exited ${code}`)));
  });
  return {
    url: `http://127.0.0.1:${port}`,
    requests: (): StubRequest[] => readFileSync(log, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)),
  };
}
