import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

test("CI runs all three jobs independently and the kit check requires every success", () => {
  const workflow = readFileSync(".github/workflows/ci.yml", "utf8");
  assert.equal(workflow.match(/run: npm run test:kit-clean\b/g)?.length, 1);
  const jobs = Object.fromEntries([...workflow.matchAll(/^  (\w+):\n((?:    .*\n|\n)+)/gm)].map(([, id, body]) => [id, body]));
  for (const [id, commands] of Object.entries({
    tests: ["node skill-guard.mjs --paths-only", "npm test", "npm run lint"],
    cleanup: ["npm run test:kit-clean"],
    editor: ["npx playwright install chromium-headless-shell", "npm test", "npm run lint"],
  })) {
    assert.ok(jobs[id], `missing job: ${id}`);
    assert.doesNotMatch(jobs[id], /needs:|continue-on-error:/);
    for (const command of commands) assert.ok(jobs[id].includes(`run: ${command}\n`), `${id} must run ${command}`);
  }
  assert.match(jobs.kit, /needs: \[tests, cleanup, editor\]/);
  assert.match(jobs.kit, /if: always\(\)/);
  for (const id of ["tests", "cleanup", "editor"]) {
    assert.ok(jobs.kit.includes(`test "\${{ needs.${id}.result }}" = success`), `kit must require ${id}`);
  }
});
