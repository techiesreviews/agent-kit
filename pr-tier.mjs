// Which local checks `kit pr` runs: the highest tier any changed path reaches. CI on GitHub is the backstop.
// The path patterns, the feature list and the docs-guard tests come from scripts/agents/kit.json
// (`paths`, `featureList`, `unit.docsGuards`, `unit.local`); a missing key means no path reaches that tier or guard.
// `paths.kit` marks kit plumbing (it runs `checks.extra`); `paths.unitTests` marks the unit test files.
// It also names the second look's review kind and its model from second-look.json beside it.
import { readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { kitSettings, kitSettingsFile } from "./kit-lib.mjs";
import { lookFamily } from "./model-names.mjs";

const order = ["docs", "css", "tests", "full"];
const compiled = new WeakMap();
// Second-look kinds when the settings set no `paths.agent` or `paths.dx`: agent setup, and build files and scripts.
const agentPaths = ["^scripts/agents/", "^\\.claude/", "^\\.codex/", "(?:^|/)(?:AGENTS|CLAUDE)\\.md$", "^docs/agents/"];
const developerPaths = ["^scripts/", "^\\.github/", "^package(?:-lock)?\\.json$", "^tsconfig[^/]*\\.json$", "(?:^|/)[^/]+\\.config\\.[cm]?[jt]s$", "^wrangler\\.jsonc?$"];

/** The settings' path rules as regular expressions, compiled once per settings object. */
function rules(settings = kitSettings()) {
  if (!compiled.has(settings)) {
    const patterns = (name, fallback = []) => (settings.paths?.[name] ?? fallback).map(source => {
      try { return new RegExp(source); }
      catch (error) { throw new Error(`paths.${name} in scripts/agents/kit.json: ${error.message}`); }
    });
    const docs = patterns("docs"), kit = patterns("kit");
    compiled.set(settings, { docs, tests: patterns("tests"), css: patterns("css"), visible: patterns("visible"), kit,
      agent: [...patterns("agent", agentPaths), ...kit], dx: [...patterns("dx", developerPaths), ...docs],
      unitTests: patterns("unitTests"), featureList: settings.featureList || null, docsGuards: settings.unit?.docsGuards ?? [] });
  }
  return compiled.get(settings);
}
const matches = (patterns, path) => patterns.some(pattern => pattern.test(path));

/** A unit test file (`paths.unitTests`); with no patterns, no file is one. */
export const unitTestFile = (path, settings) => matches(rules(settings).unitTests, path);

/** Tier of one changed path; a deleted stylesheet may still be imported, so it counts as code. The kit settings say what
 * counts as docs, so a change to them is always code. */
export function pathTier({ status, path }, settings) {
  const { docs, tests, css } = rules(settings);
  if (path === kitSettingsFile) return "full";
  if (matches(tests, path)) return "tests";
  if (matches(docs, path)) return "docs";
  if (matches(css, path) && status !== "D") return "css";
  return "full";
}

/** Paths a user can see (`paths.visible`); `kit pr` requires a feature-list update for them. */
export const visiblePath = (path, settings) => matches(rules(settings).visible, path);
/** A ticket's Done heading: `## Done` or `## Done (YYYY-MM-DD)`, never `## Done when`. */
export const doneHeading = () => /^## Done(?:[ \t]+\(\d{4}-\d{2}-\d{2}\))?[ \t]*\r?$/gm;
export const featureListProblem = settings =>
  `visible change without a feature-list update; edit ${rules(settings).featureList} or add "Feature list: no change (<reason>)" to the ticket's Done`;

/** Feature-list guard for a PR: { ok, line } where `line` is the PR body note, or undefined when nothing visible changed or the project keeps no feature list. */
export function featureListGuard(changes, { ticketText = "", waive, settings } = {}) {
  const { featureList } = rules(settings);
  const visible = featureList ? changes.filter(({ path }) => visiblePath(path, settings)) : [];
  if (!visible.length) return { ok: true };
  if (changes.some(({ status, path }) => path === featureList && status !== "D")) return { ok: true, line: `Feature list: updated (${featureList})` };
  const done = [...ticketText.matchAll(doneHeading())].at(-1);
  const rest = done ? ticketText.slice(done.index + done[0].length) : "";
  const reason = /^\s*(?:[-*]\s+)?Feature list: no change \((.*\S.*)\)[ \t]*\r?$/m.exec(rest.split(/^## /m)[0])?.[1].trim();
  if (reason) return { ok: true, line: `Feature list: no change (${reason})` };
  if (waive) return { ok: true, line: `Feature list: waived (${waive.replace(/[\r\n]+/g, " ")}); ${visible[0].path} is visible` };
  return { ok: false, line: `Feature list: missing; ${visible[0].path} is visible` };
}

/** Parse `git diff --name-status --no-renames` output into { status, path } rows. */
export function parseChanges(text) {
  return text.split(/\r?\n/).filter(Boolean).map(line => {
    const [status, ...rest] = line.split("\t");
    return { status: status[0], path: rest.join("\t") };
  });
}

/** Pick the tier and a one-line reason, e.g. `docs (12 files, all docs)`. */
export function classify(changes, { full = false, settings } = {}) {
  const count = `${changes.length} file${changes.length === 1 ? "" : "s"}`;
  const { kit } = rules(settings);
  const cleanGuard = changes.some(({ path }) => matches(kit, path)) ? { cleanGuard: true } : {};
  if (!changes.length) return { tier: "full", reason: full ? `${count}, --full` : "no changed files", docs: false };
  const tiers = changes.map(change => pathTier(change, settings));
  // --full keeps whether docs changed, so a ticket the PR closes still gets the ticket check.
  if (full) return { tier: "full", reason: `${count}, --full`, docs: tiers.includes("docs"), ...cleanGuard };
  const tier = order[Math.max(...tiers.map(name => order.indexOf(name)))];
  const present = order.filter(name => tiers.includes(name));
  const why = tier === "full" ? `${changes[tiers.indexOf("full")].path} is code`
    : present.length === 1 ? `all ${tier}` : `${present.join(" + ")}, highest ${tier}`;
  return { tier, reason: `${count}, ${why}`, docs: tiers.includes("docs"), ...cleanGuard };
}

// Prose files every project treats as docs, on top of its own `paths.docs`, for the one question of whether GPT may
// take the second look (a project with no `paths.docs` had its docs-only PRs looked at by GPT as code). The checks
// and Claude's review still go by the tier, so a prose file that is no docs tier keeps the full checks.
// Not .mdx: it can import components and run code.
const proseFile = /\.(?:md|markdown|rst|adoc)$/i;

/** Whether every changed path is docs for GPT's second look: the docs tier (`paths.docs`), or a prose file the
 * project's `paths.tests` and `paths.css` leave as code. */
export const docsOnly = (changes, settings) => changes.length > 0 && changes.every(change => {
  const { tests, css } = rules(settings);
  if (pathTier(change, settings) === "docs") return true;
  // Checked by pattern, not tier: a deleted file under paths.css counts as code in the tier, but is still no docs.
  return proseFile.test(change.path) && !matches(tests, change.path) && !matches(css, change.path);
});

export const reviewKinds = ["agent", "ux", "dx", "code"];

// A ticket file (the `--ticket` one or any `tickets/<name>.md`) rides along with every slice, so it says nothing about the change.
const ticketFile = /(?:^|\/)tickets\/[^/]+\.md$/;

/** The second look's kind and the path that decided it: agent setup (`paths.agent`, `paths.kit`) first, then what a user
 * sees (`paths.visible`), then developer files (`paths.dx`, `paths.docs`); a change that reaches none is code. Ticket
 * files (`ticket` is the repo path of the `--ticket` one) and the feature list, which every visible change updates,
 * count only when nothing else changed. */
export function reviewKind(changes, settings, { ticket } = {}) {
  const { agent, visible, dx, featureList } = rules(settings);
  const work = changes.filter(({ path }) => path !== ticket && path !== featureList && !ticketFile.test(path));
  const looked = work.length ? work : changes;
  for (const [kind, patterns] of [["agent", agent], ["ux", visible], ["dx", dx]]) {
    const hit = looked.find(({ path }) => matches(patterns, path));
    if (hit) return { kind, path: hit.path };
  }
  return { kind: "code", path: looked[0]?.path ?? null };
}

// A second look is GPT through Codex (allowed since 2026-11-09, Lex), Grok or a free OpenCode model; the family comes
// from the model-name rules (model-names.mjs), so o3 is GPT here as it is to the runner.
export { lookFamily };

/** The plain words a PR uses for a second look's model family. */
export function lookFamilyWords(model) {
  return { gpt: "GPT through Codex", grok: "Grok", opencode: "OpenCode, free" }[lookFamily(model)] ?? "unknown family";
}

function readLookTable(path) {
  try { return JSON.parse(readFileSync(path, "utf8")); }
  catch (error) { throw new Error(`second-look table ${path}: ${error.message}`); }
}

const defaultLookTable = () => process.env.ASE_SECOND_LOOK || join(import.meta.dirname, "second-look.json");

/** The second-look table (ASE_SECOND_LOOK, else second-look.json beside this file): per kind { order, checked }, where
 * `order` lists 1 to 3 models, one per family, tried first to last; the top-level `effort` gives a model its effort. */
export function secondLookTable(path = defaultLookTable()) {
  const table = readLookTable(path);
  for (const kind of reviewKinds) {
    const row = table?.kinds?.[kind], problem = text => new Error(`second-look table ${path} ${kind}: ${text}`);
    if (!row || typeof row !== "object") throw problem("missing");
    const families = Array.isArray(row.order) ? row.order.map(lookFamily) : [];
    if (!families.length || families.length > 3 || families.includes(null)) throw problem("the order lists 1 to 3 models, each gpt-<model>, grok-<model> or opencode/<model>");
    if (new Set(families).size !== families.length) throw problem("each family (gpt, grok, opencode) may appear once in the order");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(row.checked ?? "")) throw problem("checked must be a YYYY-MM-DD date");
  }
  for (const [model, effort] of Object.entries(table.effort ?? {}))
    if (typeof effort !== "string" || !/^[a-z][a-z0-9_-]*$/.test(effort)) throw new Error(`second-look table ${path}: the effort for ${model} must be one word such as high`);
  return table.kinds;
}

/** The effort the second-look table gives a model, or null for the review's default. */
export function secondLookEffort(model, path = defaultLookTable()) {
  secondLookTable(path);
  return readLookTable(path).effort?.[model] ?? null;
}

/** The second look for a change: its kind, the deciding path, and the table's models for that kind, first choice first. */
export function secondLookPick(changes, settings, { ticket, table } = {}) {
  const { kind, path: decided } = reviewKind(changes, settings, { ticket });
  const { order } = secondLookTable(table)[kind];
  return { kind, path: decided, order: [...order] };
}

// A helper, fake or fixture is matched to unit tests by name: the fixture folder, else the file's stem.
function key(path) {
  const parts = path.split("/"), fixture = parts.lastIndexOf("fixtures");
  if (fixture >= 0 && parts.length > fixture + 2) return parts[fixture + 1];
  return parts.at(-1).replace(/\.[^.]*$/, "").replace(/\.(test|spec)$/, "");
}

/** Unit test files for a focused run: changed ones, ones naming a changed helper, fixture or docs path, and docs guards. */
export function focusedUnitFiles(changes, plan, sources, settings) {
  const files = new Set(), { docsGuards } = rules(settings);
  const tests = Object.keys(sources);
  if (plan.tier === "tests") for (const change of changes) {
    if (pathTier(change, settings) !== "tests") continue;
    if (unitTestFile(change.path, settings)) { if (change.status !== "D" && tests.includes(change.path)) files.add(change.path); continue; }
    const name = key(change.path);
    if (name.length >= 3) for (const test of tests) if (sources[test].includes(name)) files.add(test);
  }
  if (plan.docs) {
    for (const test of docsGuards) if (tests.includes(test)) files.add(test);
    for (const { path } of changes.filter(change => pathTier(change, settings) === "docs"))
      for (const test of tests) if (sources[test].includes(path)) files.add(test);
  }
  return [...files].sort();
}

/** Whether the project asks for unit.local "affected"; any other value is a mistake, never a silent full run. */
export function unitLocalAffected(settings) {
  const local = settings.unit?.local;
  if (local !== undefined && local !== "affected") throw new Error('"unit.local" in scripts/agents/kit.json must be "affected" or left out');
  return local === "affected";
}

/**
 * Unit test files a full-tier change reaches, for unit.local "affected" (CI runs the rest): changed test files, tests whose
 * text (with the test modules they import) names a changed file's path, and tests whose file name holds a changed file's
 * name as a word (kit.d/bg: kit-bg.test.ts, kit-bg-lock.test.ts); a changed test helper also reaches the tests that name it.
 * Returns null, so the caller runs the whole suite, when there is no change, when a changed file other than docs
 * reaches no test, or when other code imports a changed file (`imported(path)`): a shared module reaches tests its
 * name does not show.
 */
export function ciAffectedUnitFiles(changes, plan, sources, settings, imported = () => false) {
  if (!changes.length) return null;
  const files = new Set(focusedUnitFiles(changes, plan, sources, settings)), tests = Object.keys(sources);
  for (const change of changes) {
    const tier = pathTier(change, settings);
    if (tier === "docs") continue;
    if (unitTestFile(change.path, settings)) { if (change.status !== "D" && tests.includes(change.path)) files.add(change.path); continue; }
    if (imported(change.path)) return null;
    const name = key(change.path).toLowerCase();
    const word = new RegExp(`(^|[-_.])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([-_.]|$)`);
    const byName = test => name.length >= 2 && word.test(posix.basename(test).replace(/\.(test|spec)\.[cm]?[jt]sx?$/, "").toLowerCase());
    const helper = test => tier === "tests" && name.length >= 3 && sources[test].includes(key(change.path));
    const reached = tests.filter(test => sources[test].includes(change.path) || byName(test) || helper(test));
    if (!reached.length) return null;
    for (const test of reached) files.add(test);
  }
  return [...files].sort();
}

// kit where a shell runs it, up to the command after it: by path ("$dir/kit" doctor) or variable ($kit pr), or as a word that
// starts a command, after a line start, an operator, a keyword or NAME=value settings.
const kitRun = [/(?:\/|\$\{?)kit/, /(?:^[ \t]*\(?|[;&|!{]|\$\(|\b(?:if|then|else|elif|do|while|until|exec|time|command|env|nohup)\b)[ \t]*(?:\w+=\S*[ \t]+)*kit/]
  .map(part => part.source).join("|");

/** For ciAffectedUnitFiles: a test for whether code outside paths.tests (script files, and files with no extension such as
 *  kit.d/pr) names a file in a quoted path, as an import or a module it loads, or a shell script uses it outside its comments. */
export function importedByCode(paths, read, settings) {
  const { tests } = rules(settings);
  const code = paths.filter(path => (/\.([cm]?[jt]sx?|(ba)?sh)$/.test(path) || !posix.basename(path).includes(".")) && !matches(tests, path)).map(path => [path, read(path)])
    .filter(([, text]) => text !== undefined).map(([path, text]) =>
      [path, text, (/\.(ba)?sh$/.test(path) || /^#!.*\b(ba|da|z)?sh\b/.test(text)) && text.replace(/^[ \t]*#.*$/gm, "")]);
  return changed => {
    const name = posix.basename(changed).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    // Any quoted path or bare quoted name counts: import(pathToFileURL(resolve(dir, "../x.mjs")).href) loads x.mjs, and
    // join(import.meta.dirname, "bg") starts kit.d/bg. A word that only looks like the name runs the whole suite: the safe side.
    const pattern = new RegExp(`["'\`](?:[^"'\`\\n]*/)?${name}["'\`]`);
    // Shell needs no quotes (source $here/kit-lib.sh, "${KIT_LIB:-$here/kit-lib.sh}"): a file name that stands alone counts
    // anywhere (not as part of a longer name), and a name without an extension after a slash or where kit is run with it
    // ("$dir/kit" doctor); "run `kit pr` first" in a message is no such run. A message
    // with the whole path (scripts/agents/kit pr) still counts: the safe side.
    const inShell = new RegExp(`${name.includes(".") ? "(?:^|[^\\w.-])" : `(?:/|(?:${kitRun})\\}?["']?[ \\t]+)`}${name}(?![\\w-]|\\.\\w)`, "m");
    return code.some(([path, text, shell]) => path !== changed && (pattern.test(text) || (shell && inShell.test(shell))));
  };
}

/**
 * Adds to each unit test file's text the text of the test modules it imports (under paths.tests, not unit tests themselves),
 * so a focused run sees what they use: kit pr's cases live in one module that its share files import.
 * Kit or app code a test imports is left out: its text would match helper names it never uses.
 * Only imports written with their file extension are followed.
 * `read` returns undefined for a path that is not there (an import named inside a fixture string, say).
 */
export function withLocalImports(sources, read, settings) {
  const imports = /(?:\bfrom\s*|\bimport\s*\(?\s*)["'](\.{1,2}\/[^"']+\.[cm]?[jt]s)["']/g;
  return Object.fromEntries(Object.entries(sources).map(([test, text]) => {
    const local = [...new Set([...text.matchAll(imports)].map(match => posix.join(posix.dirname(test), match[1])))]
      .filter(path => matches(rules(settings).tests, path) && !unitTestFile(path, settings));
    return [test, [text, ...local.map(read).filter(found => found !== undefined)].join("\n")];
  }));
}

/** Ordered local steps for a tier; `review` says whether the Sol review runs. `unitInCi` (unit.local "affected" and a
 *  PR workflow) lets the full tier run only the affected unit files here: CI runs the whole suite before the merge. */
export function checkSteps(plan, { unitInCi = false } = {}) {
  // Ticket files are docs: any PR that changes one runs the ticket check, which refuses a closed ticket whose Done is not met.
  const tickets = plan.docs ? ["tickets"] : [];
  const steps = {
    full: ["check", unitInCi ? "unit-files" : "unit", ...(plan.cleanGuard ? ["kit-clean"] : []), "lint", ...tickets, "specs"],
    tests: ["check", "unit-files", "lint", ...tickets, "specs"],
    css: ["colours", ...(plan.docs ? ["tickets", "unit-files"] : []), "specs"],
    docs: ["tickets", "unit-files"],
  }[plan.tier];
  return { steps, review: plan.tier !== "docs" };
}
