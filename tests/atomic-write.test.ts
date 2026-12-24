import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { writeAtomic } from "../atomic-write.mjs";

function folder(t: { after: (fn: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), "ase-atomic-write-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("writeAtomic saves a new file and replaces an old one whole, leaving no temporary file", (t) => {
  const dir = folder(t), file = join(dir, "state.json");
  writeAtomic(file, "first\n");
  assert.equal(readFileSync(file, "utf8"), "first\n");
  writeAtomic(file, "second\n");
  assert.equal(readFileSync(file, "utf8"), "second\n");
  assert.deepEqual(readdirSync(dir), ["state.json"]);
});

test("writeAtomic throws the rename's error, removes its temporary file and leaves what is in the way alone", (t) => {
  const dir = folder(t), file = join(dir, "state.json");
  // A folder that is not empty in the file's place makes the rename fail after the temporary file is written.
  mkdirSync(join(file, "inside"), { recursive: true });
  assert.throws(() => writeAtomic(file, "text\n"), { code: "EISDIR" });
  assert.deepEqual(readdirSync(dir), ["state.json"]);
  assert.deepEqual(readdirSync(file), ["inside"]);
});

test("writeAtomic throws the write's error when the folder is missing, and creates nothing", (t) => {
  const dir = folder(t);
  assert.throws(() => writeAtomic(join(dir, "missing", "state.json"), "text\n"), { code: "ENOENT" });
  assert.deepEqual(readdirSync(dir), []);
});

test("writeAtomic never writes over a leftover temporary file of an earlier run", (t) => {
  const dir = folder(t), file = join(dir, "state.json"), leftover = join(dir, `state.json.${process.pid}.tmp`);
  writeFileSync(leftover, "old run\n");
  writeAtomic(file, "new\n");
  assert.equal(readFileSync(file, "utf8"), "new\n");
  assert.equal(readFileSync(leftover, "utf8"), "old run\n");
});

test("writeAtomic can save a destination with a long filename", (t) => {
  const dir = folder(t), name = `${"a".repeat(235)}.txt`;
  const file = join(dir, name);
  writeAtomic(file, "whole\n");
  assert.equal(readFileSync(file, "utf8"), "whole\n");
  assert.deepEqual(readdirSync(dir), [name]);
});
