#!/usr/bin/env node
// Usage: repeat-guard.mjs --base REF; review findings that came back again and again become checks (TOOLS-515).
// Reads the lines a branch adds (REF...HEAD) and fails on each one a review kept flagging in the month before
// 2026-12-02: a fixed wait in a script, a catch that throws the error away, and a removed focus outline. A line
// that says why it stays (a comment on that same line) passes, so a deliberate case costs one short note.
// `repeatGuard.skip` in scripts/agents/kit.json lists repo paths (files or folders) it leaves out, such as a test
// that holds made-up findings. `kit pr` runs it in every project; docs/repeat-findings.md lists the
// findings, their counts and which check covers each.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { kitSettingsFile } from "./kit-lib.mjs";

const usage = "Usage: repeat-guard.mjs --base REF";
const script = /\.(?:[cm]?[jt]sx?)$/;
const styled = /\.(?:css|scss|sass|less|html?|vue|svelte|astro|[cm]?[jt]sx?)$/;
// A comment on the line: //, /* or <!--, but not the // of a link such as https://.
const commented = (text) => /(?:^|[^:])\/\/|\/\*|<!--/.test(text);

/** The checks: each has the rule reviews cited, which files it reads, what it finds, and the fix it asks for. */
export const repeatChecks = [
  {
    id: "fixed-wait",
    rule: "Wait on observable state; document deliberate fixed waits",
    files: script,
    finds: (text) => /\bwaitForTimeout\s*\(/.test(text) && !commented(text),
    fix: "wait for what the page shows (a locator, a URL, a response), or say on this line why a fixed wait is needed",
  },
  {
    id: "silent-catch",
    rule: "Errors are never swallowed: a failure says what failed",
    files: script,
    finds: (text) => !commented(text) && (/\.catch\(\s*(?:\(\s*[\w$]*\s*\)|[\w$]+)\s*=>\s*(?:\{\s*\}|undefined|null|void 0)\s*\)/.test(text) ||
      /\bcatch\s*(?:\([^()]*\))?\s*\{\s*\}/.test(text)),
    fix: "handle or report the error, or say on this line why it is safe to drop",
  },
  {
    id: "focus-outline",
    rule: "The keyboard reaches and shows everything: never remove the focus outline without a focus ring",
    files: styled,
    finds: (text) => !commented(text) && !/:not\(:focus-visible\)|focus-visible:/.test(text) &&
      (/\boutline\s*:\s*["']?(?:none|0)(?![\w.])/.test(text) || /(?:^|[\s"'`:])outline-none\b/.test(text)),
    fix: "keep a visible focus ring (style :focus-visible instead), or say on this line where the replacement ring is",
  },
];

/** The repeat findings among added lines ({ path, line, text }), each with a plain problem line. */
export function findRepeats(lines) {
  const found = [];
  for (const { path, line, text } of lines) {
    for (const check of repeatChecks) {
      if (check.files.test(path) && check.finds(text))
        found.push({ path, line, check: check.id, problem: `${path}:${line}: ${check.id}: ${check.fix} (${check.rule})` });
    }
  }
  return found;
}

/** The repo paths `repeatGuard.skip` leaves out, and any problem with the setting. */
export function skippedPaths(root) {
  const file = join(root, kitSettingsFile);
  if (!existsSync(file)) return { skip: [], problems: [] };
  let settings;
  try { settings = JSON.parse(readFileSync(file, "utf8")); }
  catch (error) { return { skip: [], problems: [`${kitSettingsFile} does not parse: ${error.message}`] }; }
  const list = settings?.repeatGuard?.skip;
  if (list == null) return { skip: [], problems: [] };
  const bad = `${kitSettingsFile}: repeatGuard.skip must be a list of repo paths (files or folders)`;
  if (!Array.isArray(list)) return { skip: [], problems: [bad] };
  const skip = [];
  for (const entry of list) {
    const path = typeof entry === "string" ? entry.replace(/\/+$/, "") : "";
    if (!path || path.startsWith("/") || path.split("/").some(part => ["", ".", ".."].includes(part))) return { skip: [], problems: [bad] };
    skip.push(path);
  }
  return { skip, problems: [] };
}

const git = (root, args) => execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 1 << 30, stdio: ["ignore", "pipe", "pipe"] });

/** Added lines of base...HEAD. */
function addedLines(root, base) {
  const lines = [];
  let path = "", number = 0, header = false;
  // Paths come unquoted (core.quotePath off) and a name with a space ends its +++ line with a tab.
  for (const text of git(root, ["-c", "core.quotePath=false", "diff", "--no-color", "--no-ext-diff", "--no-textconv", "--src-prefix=a/", "--dst-prefix=b/", "-U0", `${base}...HEAD`]).split("\n")) {
    if (text.startsWith("diff ")) { header = true; continue; }
    if (header && text.startsWith("+++ ")) { path = text.slice(4).replace(/\t$/, "").replace(/^b\//, ""); continue; }
    const hunk = /^@@ -\S+ \+(\d+)/.exec(text);
    if (hunk) { header = false; number = Number(hunk[1]); continue; }
    if (header) continue;
    if (text.startsWith("+") && path !== "/dev/null") lines.push({ path, line: number++, text: text.slice(1) });
    else if (!text.startsWith("-") && !text.startsWith("\\")) number++;
  }
  return lines;
}

function main(argv) {
  let base = "";
  for (let at = 0; at < argv.length; at++) {
    if (argv[at] === "--base" && argv[at + 1]) base = argv[++at];
    else if (argv[at] === "--help" || argv[at] === "-h") { console.log(usage); console.log("RESULT: ok repeat-guard help"); return 0; }
    else { console.error(usage); console.log("RESULT: fail repeat-guard usage"); return 2; }
  }
  if (!base) { console.error(usage); console.log("RESULT: fail repeat-guard usage"); return 2; }
  let root;
  try { root = git(process.cwd(), ["rev-parse", "--show-toplevel"]).trim(); }
  catch { console.error("repeat-guard: not in a git repo"); console.log("RESULT: fail repeat-guard not in a git repo"); return 1; }
  const { skip, problems } = skippedPaths(root);
  if (problems.length) {
    for (const problem of problems) console.error(`problem: ${problem}`);
    console.log("RESULT: fail repeat-guard settings");
    return 1;
  }
  let lines;
  try { lines = addedLines(root, base); }
  catch (error) { console.error(`repeat-guard: ${String(error.stderr || error.message).split("\n")[0]}`); console.log("RESULT: fail repeat-guard"); return 2; }
  const left = (path) => skip.some(entry => path === entry || path.startsWith(`${entry}/`));
  const skipped = [...new Set(lines.filter(line => left(line.path)).map(line => line.path))];
  const read = lines.filter(line => !left(line.path));
  console.log(`repeat-guard: ${repeatChecks.length} checks on ${read.length} added line${read.length === 1 ? "" : "s"}`);
  if (skipped.length) console.log(`repeat-guard: left out (repeatGuard.skip): ${skipped.join(", ")}`);
  const found = findRepeats(read);
  for (const repeat of found.slice(0, 50)) console.error(`problem: ${repeat.problem}`);
  if (found.length > 50) console.error(`problem: ${found.length - 50} more`);
  console.log(found.length ? `RESULT: fail repeat-guard ${found.length} repeat finding${found.length === 1 ? "" : "s"}; fix each, say on its line why it stays, or list built or outside code in repeatGuard.skip`
    : "RESULT: ok repeat-guard");
  return found.length ? 1 : 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) process.exitCode = main(process.argv.slice(2));
