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
// A line may say it is in a Node script with no extension (`node: true`), such as a kit command in kit.d/.
export function findRepeats(lines) {
  const found = [];
  for (const { path, line, text, node } of lines) {
    for (const check of repeatChecks) {
      if (check.files.test(node ? `${path}.mjs` : path) && check.finds(text))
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

// git as [program, arguments before git's own] (kit pr passes its guarded git), with the variables it is given.
const runGit = (root, args, { git = ["git"], env = process.env } = {}) => {
  const [program, ...before] = [git].flat();
  return execFileSync(program, [...before, ...args], { cwd: root, env, encoding: "utf8", maxBuffer: 1 << 30, stdio: ["ignore", "pipe", "pipe"] });
};

/** Added lines of base...HEAD. */
function addedLines(root, base, options) {
  const lines = [];
  let path = "", number = 0, header = false;
  // Paths come unquoted (core.quotePath off) and a name with a space ends its +++ line with a tab.
  for (const text of runGit(root, ["-c", "core.quotePath=false", "diff", "--no-color", "--no-ext-diff", "--no-textconv", "--src-prefix=a/", "--dst-prefix=b/", "-U0", `${base}...HEAD`], options).split("\n")) {
    if (text.startsWith("diff ")) { header = true; continue; }
    if (header && text.startsWith("+++ ")) { path = text.slice(4).replace(/\t$/, "").replace(/^b\//, ""); continue; }
    const hunk = /^@@ -\S+ \+(\d+)/.exec(text);
    if (hunk) { header = false; number = Number(hunk[1]); continue; }
    if (header) continue;
    if (text.startsWith("+") && path !== "/dev/null") lines.push({ path, line: number++, text: text.slice(1) });
    else if (!text.startsWith("-") && !text.startsWith("\\")) number++;
  }
  // A file with no extension is read when its first line starts Node (#!/usr/bin/env node): one git call per such file.
  const node = new Map();
  for (const entry of lines) {
    if (/\.[^/]*$/.test(entry.path)) continue;
    if (!node.has(entry.path)) {
      let first = "";
      try { first = runGit(root, ["cat-file", "-p", `HEAD:${entry.path}`], options).split("\n", 1)[0]; }
      catch { first = ""; } // a file the branch deletes or that is no blob has no first line to read
      node.set(entry.path, /^#!.*\bnode\b/.test(first));
    }
    if (node.get(entry.path)) entry.node = true;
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
  try { root = runGit(process.cwd(), ["rev-parse", "--show-toplevel"]).trim(); }
  catch { console.error("repeat-guard: not in a git repo"); console.log("RESULT: fail repeat-guard not in a git repo"); return 1; }
  const checked = checkBranch({ root, base });
  for (const note of checked.notes) console.log(`repeat-guard: ${note}`);
  for (const problem of checked.problems) console.error(`problem: ${problem}`);
  console.log(checked.result);
  return checked.code;
}

/**
 * The guard on one branch, in the caller's process (kit pr runs it so, one program fewer per landing): its notes,
 * problem lines (at most 50 findings and a line counting the rest), how many findings, RESULT line and exit code
 * (0 clean, 1 findings or a settings problem, 2 an unreadable base).
 */
export function checkBranch({ root, base, git, env }) {
  const { skip, problems } = skippedPaths(root);
  if (problems.length) return { notes: [], problems, result: "RESULT: fail repeat-guard settings", code: 1 };
  let lines;
  try { lines = addedLines(root, base, { git, env }); }
  catch (error) { return { notes: [], problems: [`${base}...HEAD does not read: ${String(error.stderr || error.message).split("\n")[0]}`], result: "RESULT: fail repeat-guard", code: 2 }; }
  const left = (path) => skip.some(entry => path === entry || path.startsWith(`${entry}/`));
  const skipped = [...new Set(lines.filter(line => left(line.path)).map(line => line.path))];
  const read = lines.filter(line => !left(line.path));
  const notes = [`${repeatChecks.length} checks on ${read.length} added line${read.length === 1 ? "" : "s"}`];
  if (skipped.length) notes.push(`left out (repeatGuard.skip): ${skipped.join(", ")}`);
  const found = findRepeats(read);
  const shown = found.slice(0, 50).map(repeat => repeat.problem);
  if (found.length > 50) shown.push(`${found.length - 50} more`);
  return {
    notes, problems: shown, count: found.length, code: found.length ? 1 : 0,
    result: found.length ? `RESULT: fail repeat-guard ${found.length} repeat finding${found.length === 1 ? "" : "s"}; fix each, say on its line why it stays, or list built or outside code in repeatGuard.skip`
      : "RESULT: ok repeat-guard",
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) process.exitCode = main(process.argv.slice(2));
