import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { kitEnv } from "./support/kit-env.ts";
import { coverageHash, readUxResult, uxGuard, visibleFiles } from "../ux-gate.mjs";

const script = resolve("kit.d/ux"), kit = resolve("kit");
// Node loads this extensionless executable as ESM; a URL keeps tsx from resolving it as TS.
// The plain-JavaScript module has no declarations; this shape types every fake handed to it.
type Feature = { id: string; name: string; try: string; good: string; files: string[]; phone: boolean; steps: string | null; matched?: string[] };
type Added = { file: string; line: number; text: string };
type Finding = { rule: string; file: string; line?: number; text: string };
type CssFile = { file: string; text: string; base: string };
type Section = { title: string; priority: number; lines: string[] };
type Image = { name: string; source: string; bytes: number; priority: number };
type LayoutTry = { dir: string; index: { screens: { screen: string; width: number; theme: string; files: { path: string; bytes: number }[] }[]; layoutFindings: { screen: string; width: number; theme: string; finding: { kind: string; selector: string; text: string; detail: string } }[] } };
type Layout = { tap: boolean; rule: string; screen: string; kind: string; selector: string; detail: string; sizes: string[]; shot: string };
type Ux = {
  bundleLimit: number;
  screenFiles: Record<string, string[]>;
  parseArgs(args: string[]): { base?: string; features: string[]; all: boolean; noReview: boolean; ticket?: string };
  parseFeatures(markdown: string): Feature[];
  touchedFeatures(features: Feature[], changed: string[]): Feature[];
  selectFeatures(features: Feature[], changed: string[], flags: { all?: boolean; features?: string[] }): Feature[];
  screensFor(feature: Feature): string[];
  addedLines(diff: string): Added[];
  textFindings(added: Added[], bases?: Map<string, string>): Finding[];
  cssCounts(text: string): { px: number; timings: number };
  cssFindings(files: CssFile[], added: Added[]): Finding[];
  layoutFindings(tries: LayoutTry[]): Layout[];
  composeBundle(head: string[], sections: Section[], limit?: number): { markdown: string; trimmed: string[] };
  pickImages(images: Image[], limit?: number): { kept: Image[]; trimmed: (Image & { reason: string })[] };
  guessTicket(branch: string, files: string[]): string | undefined;
  mockupLinks(text: string, ticket: string): string[];
  colourFindings(status: number, output: string, command: string, log: string, scope: { root: string; changed: string[]; known?: string[] }): { findings: Finding[]; outside: number };
  parseRules(markdown: string): Map<string, string>;
  loadRules(root: string, home?: string): Map<string, string>;
  ruleFor(id: string, rulebook: Map<string, string>, replaced?: Set<string>): string;
};
const ux: Ux = await import(pathToFileURL(script).href);
const editorColours: string = JSON.parse(readFileSync(resolve("tests/fixtures/editor-kit.json"), "utf8")).checks.css;

const entry = (id: string, files: string[], { phone = "yes", steps = "none yet", good = "Calm (S1)." } = {}) => [
  `### ${id} Feature ${id}`, "- Try: Open it.", `- Good: ${good}`, `- Files: ${files.map(file => `\`${file}\``).join(", ")}`,
  `- Phone: ${phone}`, "- Spec: none", `- Steps: ${steps === "none yet" ? steps : `\`${steps}\``}`, "",
].join("\n");
const featuresMarkdown = [
  "# Feature list", "", "```", "### F-bar-99 Inside a fence", "- Files: `src/a.ts`", "```", "", "## Media and the image popup", "",
  entry("F-media-01", ["src/page-builder/media-library-view.ts", "src/page-builder/media-picker.css"], { steps: "scripts/agents/shots/features/F-media-01.json", good: "Plain (S2, L2)." }),
  entry("F-media-02", ["src/page-builder/media-library-filter.ts"]),
  entry("F-media-03", ["src/page-builder/media-adding-*.ts"], { phone: "no", steps: "scripts/agents/shots/features/F-media-03.json" }),
].join("\n");

test("features parse outside fences, and a diff touches the features whose Files globs match", () => {
  const features = ux.parseFeatures(featuresMarkdown);
  assert.deepEqual(features.map(feature => feature.id), ["F-media-01", "F-media-02", "F-media-03"]);
  assert.deepEqual(features[0], {
    id: "F-media-01", name: "Feature F-media-01", try: "Open it.", good: "Plain (S2, L2).",
    files: ["src/page-builder/media-library-view.ts", "src/page-builder/media-picker.css"], phone: true, steps: "scripts/agents/shots/features/F-media-01.json",
  });
  assert.equal(features[1].steps, null);
  assert.equal(features[2].phone, false);
  const touched = ux.touchedFeatures(features, ["src/page-builder/media-picker.css", "src/page-builder/media-adding-rules.ts", "docs/x.md"]);
  assert.deepEqual(touched.map(feature => [feature.id, feature.matched]), [
    ["F-media-01", ["src/page-builder/media-picker.css"]], ["F-media-03", ["src/page-builder/media-adding-rules.ts"]],
  ]);
  assert.deepEqual(ux.touchedFeatures(features, ["scripts/agents/kit.d/ux"]), []);
  assert.deepEqual(ux.selectFeatures(features, [], { all: true }).length, 3);
  assert.deepEqual(ux.selectFeatures(features, ["src/page-builder/media-picker.css"], { features: ["F-media-02"] }).map(feature => feature.id), ["F-media-02"]);
  assert.throws(() => ux.selectFeatures(features, [], { features: ["F-media-09"] }), /unknown feature: F-media-09/);
  assert.deepEqual(ux.screensFor(features[0]), ["media-gallery"]);
  assert.deepEqual(ux.screensFor(features[2]), []);
});

test("flags: --all and --features exclude each other, ids are checked and values required", () => {
  assert.deepEqual(ux.parseArgs([]), { base: undefined, features: [], all: false, noReview: false, ticket: undefined });
  assert.deepEqual(ux.parseArgs(["--features", "F-media-01,F-pages-08,F-media-01", "--base", "dev", "--no-review"]).features, ["F-media-01", "F-pages-08"]);
  assert.equal(ux.parseArgs(["--all"]).all, true);
  for (const [args, message] of [
    [["--all", "--features", "F-media-01"], /--all and --features exclude each other/], [["--features", "media"], /--features takes F-<area>-<nn> ids/],
    [["--features"], /missing value for --features/], [["--base"], /missing value for --base/], [["--all", "--all"], /repeated flag: --all/], [["--nope"], /unknown argument: --nope/],
  ] satisfies [string[], RegExp][]) assert.throws(() => ux.parseArgs(args), message, args.join(" "));
});

const fixtureDiff = `diff --git a/src/components/panel.ts b/src/components/panel.ts
--- a/src/components/panel.ts
+++ b/src/components/panel.ts
@@ -10,0 +11,6 @@
+  note.textContent = "Drag a file here, or press the plus button to choose files from your computer.";
+  badge.className = "panel__count is-new";
+  tip.classList.add("media-tip");
+  // A comment that is long enough to look like prose for anybody reading it here.
+  label.textContent = "Short label";
+  item.innerHTML = \`<p class="row">Every picture you add is checked, resized and saved beside the page.</p>\`;
diff --git a/src/components/panel.css b/src/components/panel.css
--- a/src/components/panel.css
+++ b/src/components/panel.css
@@ -3,0 +4,2 @@
+.panel__badge, .panel__hint { gap: 6px; }
+.panel__row { transition: opacity 120ms; }
diff --git a/src/components/panel.test.ts b/src/components/panel.test.ts
--- a/src/components/panel.test.ts
+++ b/src/components/panel.test.ts
@@ -1,0 +1 @@
+const badge = "media-badge with a very long sentence that is not visible to anyone at all ever";
`;

test("text added and badge or hint classes are found on a fixture diff, with file and line", () => {
  const added = ux.addedLines(fixtureDiff);
  assert.deepEqual(added[0], { file: "src/components/panel.ts", line: 11, text: '  note.textContent = "Drag a file here, or press the plus button to choose files from your computer.";' });
  assert.deepEqual(ux.textFindings(added).map(finding => `${finding.rule} ${finding.file}:${finding.line} ${finding.text}`), [
    'S1 src/components/panel.ts:11 new visible text, 78 characters: "Drag a file here, or press the plus button to choose files f…"',
    'S2 src/components/panel.ts:12 new count or badge class "panel__count"',
    'S1 src/components/panel.ts:13 new hint or tip class "media-tip"',
    'S1 src/components/panel.ts:16 new visible text, 68 characters: "Every picture you add is checked, resized and saved beside t…"',
    'S2 src/components/panel.css:4 new count or badge class "panel__badge"',
    'S1 src/components/panel.css:4 new hint or tip class "panel__hint"',
  ]);
  // A lookup of an existing class, or a CSS selector the base already had, is not a new class.
  const lookups: Added[] = [{ file: "src/components/panel.ts", line: 3, text: 'const count = el.querySelector(".media-count");' }, { file: "src/a.css", line: 2, text: ".media-count, .new-badge { gap: 0; }" }];
  assert.deepEqual(ux.textFindings(lookups, new Map([["src/a.css", ".media-count { gap: 1px; }"]])), [{ rule: "S2", file: "src/a.css", line: 2, text: 'new count or badge class "new-badge"' }]);
  // A re-edited script line keeps its class and prose from the base: neither is new.
  const prose = "Drag a file here, or press the plus button to choose files from your computer.";
  const edited: Added[] = [{ file: "src/b.ts", line: 4, text: `pill.className = "panel__count"; pill.title = "${prose}";` }];
  assert.deepEqual(ux.textFindings(edited, new Map([["src/b.ts", `badge.className = "panel__count";\nbadge.title = "${prose}";`]])), []);
  assert.equal(ux.textFindings(edited).length, 2, "without the base both count as new");
});

test("layout findings merge across themes, keep tap targets at 390 apart and link the PNG", () => {
  const tap = { kind: "tap-target", selector: "button.tiny", text: "", detail: "20x20 px" };
  const screens = ["light", "dark"].flatMap(theme => [390, 768].map(width => ({ screen: "pages", width, theme,
    files: [{ path: `pages-${width}-${theme}-drop-strip.webp`, bytes: 1 }, { path: `pages-${width}-${theme}.png`, bytes: 1 }] })));
  const tries = [{ dir: "/t", index: { screens, layoutFindings: [
    { screen: "pages", width: 390, theme: "light", finding: tap }, { screen: "pages", width: 390, theme: "dark", finding: tap },
    { screen: "pages", width: 768, theme: "light", finding: tap },
  ] } }] satisfies LayoutTry[];
  assert.deepEqual(ux.layoutFindings(tries), [
    { tap: true, rule: "U6", screen: "pages", kind: "tap-target", selector: "button.tiny", detail: "20x20 px", sizes: ["390 light", "390 dark"], shot: "/t/pages-390-light.png" },
    { tap: false, rule: "U6", screen: "pages", kind: "tap-target", selector: "button.tiny", detail: "20x20 px", sizes: ["768 light"], shot: "/t/pages-768-light.png" },
  ]);
});

test("raw px spacing and timings count against the base and report only increases", () => {
  assert.deepEqual(ux.cssCounts(".a { gap: 6px; margin: 0 4px; width: 20px; transition: opacity 120ms, transform .2s; } /* padding: 9px */"), { px: 2, timings: 2 });
  const added = ux.addedLines(fixtureDiff);
  const findings = ux.cssFindings(([
    { file: "src/components/panel.css", text: ".a { gap: var(--space); }\n.b {}\n.c {}\n.panel__badge { gap: 6px; }\n.panel__row { transition: opacity 120ms; }", base: ".a { gap: var(--space); }" },
    { file: "src/components/same.css", text: ".a { gap: 4px; }", base: ".a { gap: 2px; }" },
  ] satisfies CssFile[]), added);
  assert.deepEqual(findings, [{ rule: "L2", file: "src/components/panel.css", line: 4, text: "raw px spacing 0 → 1, raw timings 0 → 1 (not blocking until tokens exist)" }]);
  // A value on a continuation line, in a file the added lines do not cover, still names its line.
  assert.deepEqual(ux.cssFindings([{ file: "fixtures/site.css", text: ".a {\n  /* gap: 1px */\n  padding:\n    4px 8px;\n}", base: "" }], added), [
    { rule: "L2", file: "fixtures/site.css", line: 4, text: "raw px spacing 0 → 2 (not blocking until tokens exist)" },
  ]);
});

test("the bundle stays under 60 KB and 12 images, trims the lowest-value items first and names the trims", () => {
  const many = (prefix: string, count: number) => Array.from({ length: count }, (_, i) => `- ${prefix} ${i} ${"x".repeat(200)}`);
  const { markdown, trimmed } = ux.composeBundle(["# UX bundle", "head"], ([
    { title: "Tries", priority: 9, lines: ["- F-media-01 passed"] },
    { title: "Scripted findings", priority: 6, lines: many("finding", 400) },
    { title: "Diff summary", priority: 1, lines: many("diff", 400) },
  ] satisfies Section[]));
  assert.ok(Buffer.byteLength(markdown) < ux.bundleLimit, String(Buffer.byteLength(markdown)));
  assert.equal(trimmed.length, 2);
  assert.match(trimmed[0], /^Scripted findings \d+ lines$/);
  assert.equal(trimmed[1], "Diff summary 400 lines", "the diff summary goes first and whole");
  assert.match(markdown, /Trimmed to stay under 60000 bytes: Scripted findings \d+ lines, Diff summary 400 lines\./);
  assert.match(markdown, /- F-media-01 passed/);
  assert.match(markdown, /- finding 0 /, "the first findings stay");
  const small = ux.composeBundle(["# UX bundle"], [{ title: "Tries", priority: 9, lines: ["- ok"] }, { title: "Empty", priority: 1, lines: [] }]);
  assert.deepEqual(small, { markdown: "# UX bundle\n\n## Tries\n\n- ok\n", trimmed: [] });
  const images = Array.from({ length: 20 }, (_, i) => ({ name: `image-${i}`, source: `/x/${i}`, bytes: i === 0 ? 300_001 : 1000, priority: i % 3 }) satisfies Image);
  const { kept, trimmed: dropped } = ux.pickImages(images);
  assert.equal(kept.length, 12);
  assert.ok(kept.every(image => image.bytes <= 300_000));
  assert.deepEqual(kept.slice(0, 6).map(image => image.priority), [0, 0, 0, 0, 0, 0]);
  assert.equal(dropped.length, 8);
  assert.deepEqual(dropped.find(image => image.name === "image-0")?.reason, "over 300 KB");
});

test("the kit's house style and the project's UX rulebook load together, the project winning on the same id", t => {
  const home = mkdtempSync(join(tmpdir(), "kit-ux-home-")), root = mkdtempSync(join(tmpdir(), "kit-ux-rules-"));
  t.after(() => { rmSync(home, { recursive: true, force: true }); rmSync(root, { recursive: true, force: true }); });
  assert.deepEqual([...ux.loadRules(root, home)], []);
  mkdirSync(join(home, "docs"));
  writeFileSync(join(home, "docs/house-style.md"), "# House style\n- **HS1** No toasts.\n- **S1** Shared wording.\n  Why: detail lines are not rules.\n");
  assert.deepEqual([...ux.loadRules(root, home)], [["HS1", "No toasts."], ["S1", "Shared wording."]]);
  mkdirSync(join(root, "docs/agents"), { recursive: true });
  writeFileSync(join(root, "docs/agents/ux-rulebook.md"), "# UX rulebook\n- **S1** No explainer lines.\n- **L2** Only theme tokens.\n");
  assert.deepEqual([...ux.loadRules(root, home)], [["HS1", "No toasts."], ["S1", "No explainer lines."], ["L2", "Only theme tokens."]]);
  rmSync(join(home, "docs/house-style.md"));
  assert.deepEqual([...ux.loadRules(root, home)], [["S1", "No explainer lines."], ["L2", "Only theme tokens."]]);
});

test("the kit's own house style numbers its rules HS1 upwards, once each, in order", () => {
  const text = readFileSync(resolve("docs/house-style.md"), "utf8");
  const ids = [...ux.parseRules(text).keys()];
  assert.ok(ids.length > 0);
  assert.deepEqual(ids, ids.map((_, index) => `HS${index + 1}`));
  assert.equal([...text.matchAll(/^- \*\*(HS\d+)\*\*/gm)].length, ids.length);
  // The colour rules name the Native Site Editor's exemption where the reviewer sees it.
  for (const id of ["HS19", "HS20"]) assert.match(ux.parseRules(text).get(id)!, /Native Site Editor/, id);
  // The reviewer sees only a rule's first line, so it must be the whole opening sentence.
  for (const [id, line] of ux.parseRules(text)) assert.match(line, /[.)]$/, `${id}: ${line}`);
});

test("a project rulebook entry with an HS id replaces that house rule, and the brief says project rules win", t => {
  const home = mkdtempSync(join(tmpdir(), "kit-ux-home-")), root = mkdtempSync(join(tmpdir(), "kit-ux-rules-"));
  t.after(() => { rmSync(home, { recursive: true, force: true }); rmSync(root, { recursive: true, force: true }); });
  mkdirSync(join(home, "docs")); mkdirSync(join(root, "docs/agents"), { recursive: true });
  writeFileSync(join(home, "docs/house-style.md"), "- **HS1** No toasts.\n- **HS19** Orange is the one accent.\n");
  writeFileSync(join(root, "docs/agents/ux-rulebook.md"), "- **HS19** Not here: the editor's chrome keeps its blue.\n- **L2** Only theme tokens.\n");
  const rules = ux.loadRules(root, home);
  assert.equal(rules.get("HS19"), "Not here: the editor's chrome keeps its blue.");
  // A replaced house rule keeps its place, so the brief's order stays stable.
  assert.deepEqual([...rules.keys()], ["HS1", "HS19", "L2"]);
  const text = brief.uxBrief({ bundle: "bundle.md", features: [{ id: "F-x-01" }], rules });
  assert.match(text, /- HS19 Not here: the editor's chrome keeps its blue\./);
  assert.doesNotMatch(text, /Orange is the one accent/);
  assert.match(text, /any S, L, B or U rules are this project's own and win where the two disagree/);
});

test("the ticket comes from the branch name, and its mock-up links resolve against it", () => {
  const files = ["docs/wayfinder/a/build/tickets/42-kit-ux-scripted.md", "docs/wayfinder/a/build/tickets/2-scripted.md", "docs/agents/kit-ux-scripted.md"];
  assert.equal(ux.guessTicket("build/sf-42-kit-ux-scripted", files), files[0]);
  assert.equal(ux.guessTicket("build/other", files), undefined);
  assert.deepEqual(ux.mockupLinks("Intro\nThe approved [mock-up](../mockups/panel.html) and https://example.test/mockup.png.\nOther [link](x.md)", "docs/wayfinder/a/build/tickets/42.md"), [
    "- mock-up: docs/wayfinder/a/build/mockups/panel.html", "- https://example.test/mockup.png.",
  ]);
});

function fixture(t: TestContext, gitConfig: [string, string][] = []) {
  const root = mkdtempSync(join(tmpdir(), "kit-ux-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = { ...kitEnv(), KIT_ROOT: root, KIT_MAIN_ROOT: root, ASE_OWNER: "ux-test", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const git = (...args: string[]) => {
    const output = spawnSync("git", args, { cwd: root, env, encoding: "utf8" });
    assert.equal(output.status, 0, output.stderr);
    return output.stdout.trim();
  };
  const put = (file: string, text: string) => {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  };
  git("init", "--quiet", "--initial-branch=build/sf-1-panel");
  git("config", "user.name", "Kit ux test");
  git("config", "user.email", "kit-ux@example.test");
  for (const [key, value] of gitConfig) git("config", key, value);
  put(".gitignore", ".scratch/\n");
  put("docs/agents/features.md", featuresMarkdown);
  put("docs/agents/ux-rulebook.md", "# UX rulebook\n- **S1** No explainer lines.\n- **S2** No counts or badges.\n- **L2** Only theme tokens.\n- **U6** Touch never sticks.\n");
  put("docs/w/build/tickets/1-panel.md", "Approved [mock-up](../mockups/panel.html).\n");
  put("src/page-builder/media-picker.css", ".a { gap: var(--space); }\n");
  put("src/page-builder/media-library-filter.ts", "export {};\n");
  // This editor's settings: it lands on dev and its colour check is its own helper (checks.css).
  put("scripts/agents/kit.json", JSON.stringify({ project: "x", branches: { land: "dev" }, checks: { css: editorColours } }));
  // An editor-like colour check (a copy of the Native Site Editor's scripts/check-colours.mjs).
  put("scripts/check-colours.mjs", readFileSync(resolve("tests/fixtures/check-colours.mjs"), "utf8"));
  put("scripts/check-colours.allow.json", "[]\n");
  git("add", "."); git("commit", "--quiet", "-m", "base");
  git("update-ref", "refs/remotes/origin/dev", "HEAD");
  // The fake kit shots writes one shot per width and theme, a contact sheet and a strip; FAIL_STEP fails every shot,
  // BIG_STRIP makes the strip 300,001 bytes, FAIL_EXIT_ONLY exits 1 from a screens run whose shots all passed, and SLEEP keeps it running.
  put(".scratch/shots.mjs", `#!${process.execPath}
import { appendFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
if (process.env.PROBE_SLOT) appendFileSync(process.env.PROBE_SLOT, "shots " + spawnSync("flock", ["-n", join(process.env.XDG_STATE_HOME, "agent-kit/browser-run.lock"), "true"]).status + "\\n");
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(join(root, ".scratch/calls.jsonl"))}, JSON.stringify(args) + "\\n");
if (process.env.SLEEP) await new Promise(resolve => setTimeout(resolve, 20_000));
const out = args[args.indexOf("--out") + 1], widths = args[args.indexOf("--width") + 1].split(",").map(Number);
const screens = args[0] === "--steps" ? ["media-gallery"] : args.slice(0, args.indexOf("--width"));
const fail = process.env.FAIL_STEP;
const shots = screens.flatMap(screen => widths.flatMap(width => ["light", "dark"].map(theme => ({ screen, width, theme, ok: !fail, attempts: 1,
  failures: fail ? [{ attempt: 1, step: fail, error: fail + " failed: nothing visible says \\"Nowhere\\"\\nCall log" }] : [],
  files: fail ? [] : [{ path: screen + "-" + width + "-" + theme + ".png", bytes: 9 }], layout: [] }))));
const files = [...shots.flatMap(shot => shot.files), { path: "contact.webp", bytes: 4 }, ...args[0] === "--steps" ? [{ path: "media-gallery-1280-light-search-strip.webp", bytes: process.env.BIG_STRIP ? 300_001 : 4 }] : []];
for (const file of files) writeFileSync(join(out, file.path), "webp");
const layoutFindings = fail ? [] : [{ screen: screens[0], width: widths[0], theme: "light", finding: { kind: "tap-target", selector: "button.tiny", text: "", detail: "20x20 px" } }];
writeFileSync(join(out, "index.json"), JSON.stringify({ version: 1, screens: shots, files, failures: [], outputFailures: [], layoutFindings }));
process.exit(fail || (process.env.FAIL_EXIT_ONLY && args[0] !== "--steps") ? 1 : 0);
`);
  chmodSync(join(root, ".scratch/shots.mjs"), 0o755);
  // The fake reviewer answers fine for every feature the brief lists; FAKE_VERDICTS maps an id to another verdict,
  // FAKE_ANSWER replaces the whole answer and FAKE_AGENT_FAIL fails like agent.sh. It keeps its brief and the bundle it read.
  put(".scratch/agent.mjs", `#!${process.execPath}
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
if (process.env.PROBE_SLOT) appendFileSync(process.env.PROBE_SLOT, "review " + spawnSync("flock", ["-n", join(process.env.XDG_STATE_HOME, "agent-kit/browser-run.lock"), "true"]).status + "\\n");
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(join(root, ".scratch/agent-calls.jsonl"))}, JSON.stringify(args) + "\\n");
const brief = readFileSync(args[2], "utf8"), out = args[args.indexOf("--out") + 1];
writeFileSync(${JSON.stringify(join(root, ".scratch/last-brief.md"))}, brief);
const bundle = /^Judge only what is in the bundle: (\\S+)\\/bundle\\.md/m.exec(brief)[1];
copyFileSync(join(bundle, "bundle.md"), ${JSON.stringify(join(root, ".scratch/last-bundle.md"))});
mkdirSync(out, { recursive: true });
writeFileSync(join(out, "run.log"), JSON.stringify({ type: "result", modelUsage: { [args[args.indexOf("--model") + 1]]: { inputTokens: 1000, outputTokens: 200 } } }) + "\\n");
if (process.env.FAKE_COMMIT) execFileSync("git", ["commit", "--quiet", "--allow-empty", "-m", "moved"], { cwd: ${JSON.stringify(root)} });
if (process.env.FAKE_AGENT_FAIL || process.env.FAKE_AGENT_FAIL_AGAIN && /gave no verdict for/.test(brief)) { console.error("problem: claude failed (1); see " + join(out, "run.log")); process.exit(1); }
const ids = /^Features to judge: (.+)$/m.exec(brief)[1].split(", "), verdicts = JSON.parse(process.env.FAKE_VERDICTS || "{}");
const note = verdict => verdict === "fine" ? "matches its Good line" : verdict === "broken" ? "the search field is covered by the bar" : "S1: a hint line sits under the search field";
// FAKE_ANSWER_AGAIN answers the retry kit ux sends after an answer that gave some feature no verdict.
const again = /gave no verdict for/.test(brief) ? process.env.FAKE_ANSWER_AGAIN : undefined;
const answer = again ?? process.env.FAKE_ANSWER ?? ["REVIEW_STATUS: complete", ...ids.map(id => id + ": " + (verdicts[id] ?? "fine") + " — " + note(verdicts[id] ?? "fine") + " — screens-contact.webp"),
  "Rules broken: " + (Object.values(verdicts).includes("looks off") ? "S1" : "none")].join("\\n");
writeFileSync(join(out, "out.md"), answer + "\\n");
console.log(answer);
`);
  chmodSync(join(root, ".scratch/agent.mjs"), 0o755);
  const tools = { KIT_UX_SHOTS: join(root, ".scratch/shots.mjs"), KIT_UX_AGENT: join(root, ".scratch/agent.mjs") };
  const run = (args: string[] = [], extra: NodeJS.ProcessEnv = {}) => {
    const output = spawnSync(kit, ["ux", ...args], { cwd: root, env: { ...env, ...tools, ...extra }, encoding: "utf8", timeout: 30_000 });
    const lines = output.stdout.trimEnd().split("\n");
    assert.equal(lines.filter(line => line.startsWith("RESULT: ")).length, 1, output.stdout + output.stderr);
    return { ...output, result: lines.at(-1) ?? "" };
  };
  const lines = (file: string) => existsSync(join(root, file)) ? readFileSync(join(root, file), "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
  const calls = () => lines(".scratch/calls.jsonl"), agentCalls = (): string[][] => lines(".scratch/agent-calls.jsonl");
  return { root, env, git, put, run, calls, agentCalls, tools };
}

test("kit ux releases the browser lock between screenshots and review", t => {
  const { root, put, run } = fixture(t);
  put("src/page-builder/media-picker.css", ".a { gap: var(--space); }\n.b { gap: var(--space); }\n");
  const probe = join(root, ".scratch/probe");
  const result = run([], { PROBE_SLOT: probe });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(readFileSync(probe, "utf8"), "shots 1\nreview 0\n");
});

test("kit ux reports nothing visible touched without starting kit shots", t => {
  const { put, run, calls } = fixture(t);
  put("docs/notes.md", "changed\n");
  const output = run();
  assert.equal(output.status, 0, output.stderr);
  assert.equal(output.result, "RESULT: ok ux nothing visible touched");
  assert.deepEqual(calls(), []);
});

test("kit ux takes screenshots through the project's own shots and says when there is none", t => {
  const { root, put, run, calls } = fixture(t);
  put("src/page-builder/media-picker.css", ".a { gap: var(--space); }\n.b { gap: var(--space); }\n");
  const real = { KIT_UX_SHOTS: undefined, KIT_COMMANDS_DIR: undefined };
  const noFolder = run(["--no-review"], real);
  assert.equal(noFolder.status, 1, noFolder.stdout + noFolder.stderr);
  assert.equal(noFolder.result, 'RESULT: fail ux needs a project shots command (no "commands" folder in scripts/agents/kit.json)');
  put("scripts/agents/kit.json", JSON.stringify({ project: "x", branches: { land: "dev" }, commands: "own" }));
  put("own/specs", "#!/bin/sh\n");
  // A shots file that is not executable is no command, as at the kit front door.
  put("own/shots", "#!/bin/sh\n");
  chmodSync(join(root, "own/shots"), 0o644);
  const noShots = run(["--no-review"], real);
  assert.equal(noShots.status, 1, noShots.stdout + noShots.stderr);
  assert.equal(noShots.result, "RESULT: fail ux needs a project shots command (none in own)");
  assert.deepEqual(calls(), []);
  // It fails before making the bundle or tries folder.
  assert.equal(existsSync(join(root, ".scratch/ux/ux-test")), false);
  assert.equal(existsSync(join(root, ".scratch/ux-tries/ux-test")), false);
  put("own/shots.mjs", readFileSync(join(root, ".scratch/shots.mjs"), "utf8"));
  chmodSync(join(root, "own/shots.mjs"), 0o755);
  const shot = run(["--no-review"], real);
  assert.equal(shot.status, 0, shot.stdout + shot.stderr);
  assert.match(shot.result, /^RESULT: ok ux 1 features tried, /);
  assert.equal(calls().length, 1);
});

test("kit ux reads the commands folder from an incomplete settings file and names a broken one", t => {
  const { root, put, run, calls } = fixture(t);
  put("src/page-builder/media-picker.css", ".a { gap: var(--space); }\n.b { gap: var(--space); }\n");
  const real = { KIT_UX_SHOTS: undefined, KIT_COMMANDS_DIR: undefined };
  // No "project": the front door still finds the folder, so ux does too.
  put("scripts/agents/kit.json", JSON.stringify({ commands: "own", branches: { land: "dev" } }));
  put("own/shots.mjs", readFileSync(join(root, ".scratch/shots.mjs"), "utf8"));
  chmodSync(join(root, "own/shots.mjs"), 0o755);
  const incomplete = run(["--no-review"], real);
  assert.equal(incomplete.status, 0, incomplete.stdout + incomplete.stderr);
  assert.match(incomplete.result, /^RESULT: ok ux 1 features tried, /);
  assert.equal(calls().length, 1);
  put("scripts/agents/kit.json", '{ "commands": ');
  const broken = run(["--no-review"], real);
  assert.equal(broken.status, 1, broken.stdout + broken.stderr);
  assert.match(broken.result, /^RESULT: fail ux scripts\/agents\/kit\.json is unreadable: /);
  assert.equal(calls().length, 1);
});

test("kit ux takes shots from KIT_COMMANDS_DIR over the settings folder, and from an absolute commands folder", t => {
  const { root, put, run, calls } = fixture(t);
  put("src/page-builder/media-picker.css", ".a { gap: var(--space); }\n.b { gap: var(--space); }\n");
  const fake = readFileSync(join(root, ".scratch/shots.mjs"), "utf8");
  const executable = (file: string, text: string) => { put(file, text); chmodSync(join(root, file), 0o755); };
  // The settings folder's shots fails, so a run that used it could not pass.
  put("scripts/agents/kit.json", JSON.stringify({ project: "x", branches: { land: "dev" }, commands: "own" }));
  executable("own/shots", "#!/bin/sh\nexit 7\n");
  executable(".scratch/override/shots.mjs", fake);
  // KIT_COMMANDS_DIR replaces the front door's folders too, so it holds ux as well (a wrapper: ux runs only as its own main).
  executable(".scratch/override/ux", `#!/bin/sh\nexec ${JSON.stringify(script)} "$@"\n`);
  const replaced = run(["--no-review"], { KIT_UX_SHOTS: undefined, KIT_COMMANDS_DIR: join(root, ".scratch/override") });
  assert.equal(replaced.status, 0, replaced.stdout + replaced.stderr);
  assert.match(replaced.result, /^RESULT: ok ux 1 features tried, /);
  assert.equal(calls().length, 1);
  executable(".scratch/far/shots", fake);
  put("scripts/agents/kit.json", JSON.stringify({ project: "x", branches: { land: "dev" }, commands: join(root, ".scratch/far") }));
  const absolute = run(["--no-review"], { KIT_UX_SHOTS: undefined, KIT_COMMANDS_DIR: undefined });
  assert.equal(absolute.status, 0, absolute.stdout + absolute.stderr);
  assert.match(absolute.result, /^RESULT: ok ux 1 features tried, /);
  assert.equal(calls().length, 2);
});

test("kit ux runs its checks without a project shots command when no touched feature needs a screenshot", t => {
  const { put, run, calls } = fixture(t);
  put("docs/agents/features.md", ["# Feature list", "", entry("F-plain-01", ["src/plain.ts"])].join("\n"));
  put("src/plain.ts", "export {};\n");
  const output = run(["--no-review"], { KIT_UX_SHOTS: undefined, KIT_COMMANDS_DIR: undefined });
  assert.equal(output.status, 0, output.stdout + output.stderr);
  assert.match(output.result, /^RESULT: ok ux 0 features tried, \d+ scripted findings, bundle /);
  assert.doesNotMatch(output.stdout + output.stderr, /needs a project shots command/);
  assert.match(output.stdout, /^features: F-plain-01$/m);
  assert.deepEqual(calls(), []);
});

test("kit ux diffs against origin/<land> from the settings when the project lands on main", t => {
  const { git, put, run } = fixture(t);
  put("scripts/agents/kit.json", JSON.stringify({ project: "x", branches: { land: "main" }, checks: { css: editorColours } }));
  git("commit", "--quiet", "-am", "lands on main");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  git("update-ref", "-d", "refs/remotes/origin/dev");
  put("src/page-builder/media-picker.css", ".a { gap: var(--space); }\n.b { gap: var(--space); }\n");
  const output = run(["--no-review"]);
  assert.equal(output.status, 0, output.stdout + output.stderr);
  assert.match(output.result, /^RESULT: ok ux 1 features tried, /);
  const markdown = readFileSync(join(/bundle (\S+)$/.exec(output.result)![1], "bundle.md"), "utf8");
  assert.match(markdown, new RegExp(`base origin/main \\(merge-base ${git("rev-parse", "--short=8", "HEAD")}\\)`));
  // No land branch and no --base is one plain line.
  put("scripts/agents/kit.json", JSON.stringify({ project: "x", branches: {}, checks: { css: editorColours } }));
  const unset = run(["--no-review"]);
  assert.equal(unset.status, 1, unset.stdout + unset.stderr);
  assert.equal(unset.result, "RESULT: fail ux needs --base (no branches.land in scripts/agents/kit.json)");
  // A blank land branch is none.
  put("scripts/agents/kit.json", JSON.stringify({ project: "x", branches: { land: " " }, checks: { css: editorColours } }));
  const blank = run(["--no-review"]);
  assert.equal(blank.status, 1, blank.stdout + blank.stderr);
  assert.equal(blank.result, "RESULT: fail ux needs --base (no branches.land in scripts/agents/kit.json)");
  // A padded land branch is read trimmed.
  put("scripts/agents/kit.json", JSON.stringify({ project: "x", branches: { land: " main " }, checks: { css: editorColours } }));
  const padded = run(["--no-review"]);
  assert.equal(padded.status, 0, padded.stdout + padded.stderr);
  // A given --base needs no land branch.
  put("scripts/agents/kit.json", JSON.stringify({ project: "x", branches: { land: " " }, checks: { css: editorColours } }));
  const given = run(["--no-review", "--base", "origin/main"]);
  assert.equal(given.status, 0, given.stdout + given.stderr);
  assert.match(given.result, /^RESULT: ok ux 1 features tried, /);
});

test("kit ux takes raw colours from the project's checks.css command, and says when there is none", t => {
  const { root, put, run } = fixture(t);
  put("docs/agents/features.md", ["# Feature list", "", entry("F-plain-01", ["src/plain.css", "styles/own.css"])].join("\n"));
  put("src/plain.css", ".a { color: var(--ink); }\n");
  put("styles/own.css", ".a { color: red; }\n");
  const report = () => {
    const output = run(["--no-review"], { KIT_UX_SHOTS: undefined, KIT_COMMANDS_DIR: undefined });
    assert.equal(output.status, 0, output.stdout + output.stderr);
    return { stdout: output.stdout, bundle: readFileSync(join(/bundle (\S+)$/.exec(output.result)![1], "bundle.md"), "utf8") };
  };
  // Another project's own checker: it is given the changed CSS files and prints file:line for each failure.
  put("tools/colours.mjs", `import { appendFileSync, readFileSync } from "node:fs";
appendFileSync(".scratch/colour-calls.jsonl", JSON.stringify(process.argv.slice(2)) + "\\n");
const failures = process.argv.slice(2).filter(file => /red/.test(readFileSync(file, "utf8")));
console.log("checking " + process.argv.length + " files");
for (const file of failures) console.error(file + ":1:12: red is not a token");
process.exitCode = failures.length ? 1 : 0;
`);
  put("scripts/agents/kit.json", JSON.stringify({ project: "x", branches: { land: "dev" }, checks: { css: "node tools/colours.mjs" } }));
  const own = report();
  assert.deepEqual(readFileSync(join(root, ".scratch/colour-calls.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line)), [["src/plain.css", "styles/own.css"]]);
  assert.deepEqual(own.bundle.split("\n").filter(line => line.startsWith("- L2")), ["- L2 styles/own.css:1: raw colour red is not a token"]);
  for (const text of [own.stdout, own.bundle]) assert.match(text, /^colours: node tools\/colours\.mjs: exited 1, 1 finding; log \S+\/colours\.log$/m);
  // A failed run whose every line is outside the diff never reads ok: it names its status, the dropped lines and its log.
  put("tools/colours.mjs", 'console.error("src/page-builder/media-picker.css:4: red is not a token"); process.exitCode = 1;\n');
  const outside = report();
  for (const text of [outside.stdout, outside.bundle]) assert.match(text, /^colours: node tools\/colours\.mjs: exited 1, 0 findings \(1 outside the diff\); log \S+\/colours\.log$/m);
  assert.doesNotMatch(outside.stdout, /^colours: .*: ok$/m);
  assert.doesNotMatch(outside.bundle, /^- L2 /m);
  // A command that does not exist is one finding naming the spawn error and the log.
  put("scripts/agents/kit.json", JSON.stringify({ project: "x", branches: { land: "dev" }, checks: { css: "no-such-checker --all" } }));
  const missing = report();
  assert.deepEqual(missing.bundle.split("\n").filter(line => line.startsWith("- L2")).map(line => line.replace(/log \S+\/colours\.log$/, "log <log>")),
    ["- L2 colours: no-such-checker --all exited 127: spawn no-such-checker ENOENT; log <log>"]);
  // No checks.css: the skipped line, in the output and the bundle, and no L2 findings.
  put("scripts/agents/kit.json", JSON.stringify({ project: "x", branches: { land: "dev" } }));
  const none = report();
  assert.match(none.stdout, /^colours: skipped \(no checks\.css in scripts\/agents\/kit\.json\)$/m);
  assert.match(none.bundle, /^colours: skipped \(no checks\.css in scripts\/agents\/kit\.json\)$/m);
  assert.doesNotMatch(none.bundle, /^- L2 /m);
  assert.equal(readFileSync(join(root, ".scratch/colour-calls.jsonl"), "utf8").trim().split("\n").length, 1);
});

test("kit ux with this editor's checks.css finds a raw colour in the diff and leaves an allowed one and untouched files alone", t => {
  const { git, put, run } = fixture(t);
  put("docs/agents/features.md", ["# Feature list", "", entry("F-plain-01", ["src/plain.css"])].join("\n"));
  // An unchanged file with a raw colour: the editor's checker reads all of src/, but the diff never touched it.
  put("src/other.css", ".a { color: #000; }\n");
  git("add", "."); git("commit", "--quiet", "-m", "other");
  git("update-ref", "refs/remotes/origin/dev", "HEAD");
  put("scripts/check-colours.allow.json", JSON.stringify([{ file: "src/plain.css", match: "mask: linear-gradient(#000", reason: "Alpha only." }]));
  put("src/plain.css", ".a { color: #fff; }\n.b { mask: linear-gradient(#000, transparent); }\n");
  const output = run(["--no-review"], { KIT_UX_SHOTS: undefined, KIT_COMMANDS_DIR: undefined });
  assert.equal(output.status, 0, output.stdout + output.stderr);
  const markdown = readFileSync(join(/bundle (\S+)$/.exec(output.result)![1], "bundle.md"), "utf8");
  assert.deepEqual(markdown.split("\n").filter(line => line.startsWith("- L2")), ["- L2 src/plain.css:1: raw colour #fff"]);
});

test("kit ux with this editor's checks.css reports a stale allow entry for a changed file, not one for an untouched file", t => {
  const { git, put, run } = fixture(t);
  put("docs/agents/features.md", ["# Feature list", "", entry("F-plain-01", ["src/plain.css"])].join("\n"));
  const allowed = { file: "src/plain.css", match: "mask: linear-gradient(#000", reason: "Alpha only." };
  put("scripts/check-colours.allow.json", JSON.stringify([allowed]));
  put("src/plain.css", ".b { mask: linear-gradient(#000, transparent); }\n");
  put("src/other.css", ".a { color: var(--ink); }\n");
  git("add", "."); git("commit", "--quiet", "-m", "allowed");
  git("update-ref", "refs/remotes/origin/dev", "HEAD");
  const report = () => {
    const output = run(["--no-review"], { KIT_UX_SHOTS: undefined, KIT_COMMANDS_DIR: undefined });
    assert.equal(output.status, 0, output.stdout + output.stderr);
    const bundle = readFileSync(join(/bundle (\S+)$/.exec(output.result)![1], "bundle.md"), "utf8");
    return { stdout: output.stdout, l2: bundle.split("\n").filter(line => line.startsWith("- L2")) };
  };
  // The change drops the allowed line, so its entry goes stale; the allow list itself is not in the diff.
  put("src/plain.css", ".b { color: #fff; }\n");
  const stale = report();
  assert.deepEqual(stale.l2, [
    "- L2 src/plain.css:1: raw colour #fff",
    "- L2 scripts/check-colours.allow.json:1: stale allow entry: src/plain.css: mask: linear-gradient(#000",
  ]);
  assert.match(stale.stdout, new RegExp(`^colours: ${editorColours.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}: exited 1, 2 findings; log \\S+/colours\\.log$`, "m"));
  // The allow list in the diff, holding a stale entry for the untouched src/other.css: that entry is no finding of this diff.
  put("scripts/check-colours.allow.json", JSON.stringify([{ ...allowed, match: ".b { color: #fff" }, { file: "src/other.css", match: "#000", reason: "Gone." }]));
  const untouched = report();
  assert.deepEqual(untouched.l2, []);
  assert.match(untouched.stdout, /: exited 1, 0 findings \(1 outside the diff\); log \S+\/colours\.log$/m);
});

test("a failed colour check names each file and line it printed in the diff, else its first line and log", () => {
  // Only a known file (or one on disk) is a file:line line's file; the checker may name files outside the diff.
  const root = "/abs/root", scope = { root, changed: ["src/a.css", "src/b.css", "allow.json"], known: ["src/a.css", "src/b.css", "allow.json", "src/other.css", "src/page.vue"] };
  const found = (status: number, output: string) => ux.colourFindings(status, output, "check", "/log", scope);
  assert.deepEqual(found(0, "src/a.css:1: #fff\n"), { findings: [], outside: 0 });
  assert.deepEqual(found(1, "header\n\x1b[31msrc/a.css:3:7: #fff\x1b[0m\nsrc/b.css:9: red\n").findings, [
    { rule: "L2", file: "src/a.css", line: 3, text: "raw colour #fff" },
    { rule: "L2", file: "src/b.css", line: 9, text: "raw colour red" },
  ]);
  // ./ and absolute paths are read against the root.
  assert.deepEqual(found(1, `./src/a.css:3: #fff\n${root}/src/a.css:3: #fff\n`).findings, [
    { rule: "L2", file: "src/a.css", line: 3, text: "raw colour #fff" },
    { rule: "L2", file: "src/a.css", line: 3, text: "raw colour #fff" },
  ]);
  // Any file outside the diff is dropped and counted; a changed non-CSS file (an allow list) stays, without the raw colour prefix.
  assert.deepEqual(found(1, "src/other.css:1: #000\nsrc/page.vue:2: red\nallow.json:2: stale allow entry: src/a.css: #000\n"), {
    findings: [{ rule: "L2", file: "allow.json", line: 2, text: "stale allow entry: src/a.css: #000" }], outside: 2,
  });
  assert.deepEqual(found(1, "src/other.css:1: #000\n"), { findings: [], outside: 1 });
  assert.deepEqual(found(2, "\nError: no allow list\n    at x\n").findings, [{ rule: "L2", file: "colours", line: 0, text: "check exited 2: Error: no allow list; log /log" }]);
  // A line about another file counts for that file: a stale entry naming a changed file stays though the allow list is
  // unchanged, and one naming an untouched file goes though the allow list is in the diff.
  const named = (changed: string[], output: string) => ux.colourFindings(1, output, "check", "/log", { root, changed, known: ["src/a.css", "src/other.css", "allow.json"] });
  assert.deepEqual(named(["src/a.css"], "allow.json:1: stale allow entry: src/a.css: #000\n"), {
    findings: [{ rule: "L2", file: "allow.json", line: 1, text: "stale allow entry: src/a.css: #000" }], outside: 0,
  });
  assert.deepEqual(named(["src/a.css", "allow.json"], "allow.json:2: stale allow entry: src/other.css: #000\n"), { findings: [], outside: 1 });
  // A CSS line always counts for its own file, whatever other file its text names.
  assert.deepEqual(named(["src/a.css"], "src/a.css:3: #fff (see src/other.css)\nsrc/other.css:4: #000 (see src/a.css)\n"), {
    findings: [{ rule: "L2", file: "src/a.css", line: 3, text: "raw colour #fff (see src/other.css)" }], outside: 1,
  });
  // A stack frame with a plain path is no file:line finding.
  assert.deepEqual(found(1, "TypeError: x\n    at checkColours (/abs/check.js:12:5)\n").findings, [{ rule: "L2", file: "colours", line: 0, text: "check exited 1: TypeError: x; log /log" }]);
  assert.deepEqual(found(127, "").findings, [{ rule: "L2", file: "colours", line: 0, text: "check exited 127; log /log" }]);
});

const colourRoot = "/abs/root";
const foundIn = (changed: string[], output: string, known = changed) => ux.colourFindings(1, output, "check", "/log", { root: colourRoot, changed, known });

test("a colour line keeps a path with spaces or parentheses as its file", () => {
  // Alone or beside another line, the spaced path is the line's file.
  const spaced = { rule: "L2", file: "src/my file.css", line: 1, text: "raw colour #fff" };
  assert.deepEqual(foundIn(["src/my file.css"], "src/my file.css:1: #fff\n"), { findings: [spaced], outside: 0 });
  assert.deepEqual(foundIn(["src/my file.css"], "src/a.css:2: red\nsrc/my file.css:1:4: #fff\n", ["src/a.css", "src/my file.css"]), { findings: [spaced], outside: 1 });
  assert.deepEqual(foundIn(["src/my (old) file.css"], `${colourRoot}/src/my (old) file.css:2: red\n`).findings, [{ rule: "L2", file: "src/my (old) file.css", line: 2, text: "raw colour red" }]);
  // The path runs to the first `:<line>:`, so a colon inside it is kept.
  assert.deepEqual(foundIn(["src/a:b.css"], "src/a:b.css:3:1: red\n").findings, [{ rule: "L2", file: "src/a:b.css", line: 3, text: "raw colour red" }]);
  // Prose or a stack frame before a location names no project file, so it is no file:line line.
  for (const line of ["Found 1 problem in src/a.css:3: #fff", "at check (/abs/root/x.js:12:5): boom", "node:internal/main:12:3: boom"]) {
    assert.deepEqual(foundIn(["src/a.css"], `${line}\n`), { findings: [{ rule: "L2", file: "colours", line: 0, text: `check exited 1: ${line}; log /log` }], outside: 0 });
  }
  // Beside a real located line, such a lookalike is dropped and not counted as outside the diff.
  assert.deepEqual(foundIn(["src/a.css"], "src/a.css:1: #fff\nFound 1 problem in src/a.css:3: #fff\n"), {
    findings: [{ rule: "L2", file: "src/a.css", line: 1, text: "raw colour #fff" }], outside: 0,
  });
  // A path outside the project is never a finding, but it is counted, alone or beside a located line.
  assert.deepEqual(foundIn(["src/a.css"], "/elsewhere/b css.css:1: #fff\n"), { findings: [], outside: 1 });
  assert.deepEqual(foundIn(["src/a.css"], "src/a.css:1: #fff\n/elsewhere/b.css:1: #fff\n"), {
    findings: [{ rule: "L2", file: "src/a.css", line: 1, text: "raw colour #fff" }], outside: 1,
  });
  // A non-CSS line whose own path is outside the project is counted too, not charged to the file its text names.
  assert.deepEqual(foundIn(["src/a.css"], "/elsewhere/allow.json:1: stale allow entry: src/a.css: x\n", ["src/a.css"]), { findings: [], outside: 1 });
});

test("a colour line naming a file with spaces or parentheses counts for that file, longest and whole", () => {
  // An allow list's stale entry naming a file with spaces and parentheses counts for that file.
  const known = ["allow.json", "file.css", "src/my (old) file.css", "src/a.css"];
  const stale = "allow.json:3: stale allow entry: src/my (old) file.css: #000\n";
  assert.deepEqual(foundIn(["src/my (old) file.css"], stale, known), {
    findings: [{ rule: "L2", file: "allow.json", line: 3, text: "stale allow entry: src/my (old) file.css: #000" }], outside: 0,
  });
  // The entry is about the whole path, not file.css which its text also holds, whether that path is known or deleted.
  assert.deepEqual(foundIn(["file.css"], stale, known), { findings: [], outside: 1 });
  assert.deepEqual(foundIn(["file.css"], stale, ["allow.json", "file.css"]), { findings: [], outside: 1 });
  assert.deepEqual(foundIn(["src/my"], "allow.json:3: stale allow entry: src/my file.css: #000\n", ["allow.json", "src/my"]), { findings: [], outside: 1 });
  // Past the exact parts, the longest file a part names whole between quotes, brackets or commas counts.
  assert.equal(foundIn(["src/a.css"], 'allow.json:1: entry for "src/a.css" is stale\n', known).findings.length, 1);
  assert.equal(foundIn(["src/a.css"], "allow.json:1: unused entries (file.css, src/a.css)\n", known).findings.length, 1);
  for (const text of ["file=src/a.css", "unused; src/a.css; x", 'stale entry "x" for (src/a.css.', "stale allow entry: src/a.css:"]) {
    assert.equal(foundIn(["src/a.css"], `allow.json:1: ${text}\n`, known).findings.length, 1, text);
  }
  // Only when no punctuation bounds it, a file after a space counts, if no other path comes before it in the part.
  assert.equal(foundIn(["src/a.css"], "allow.json:1: stale allow entry for src/a.css\n", known).findings.length, 1);
  assert.deepEqual(foundIn(["file.css"], "allow.json:1: stale allow entry for src/my (old) file.css\n", ["allow.json", "file.css"]), { findings: [], outside: 1 });
  // There a space also ends a path with an extension, never one without: src/my is not src/my file.css.
  assert.equal(foundIn(["src/a.css"], "allow.json:1: src/a.css is no longer used\n", known).findings.length, 1);
  assert.equal(foundIn(["src/a.css"], "allow.json:1: stale entry src/a.css (no match)\n", known).findings.length, 1);
  assert.equal(foundIn(["src/a.css"], "allow.json:1: stale entry (src/a.css is gone)\n", known).findings.length, 1);
  // The trade-off: a deleted `src/a.css backup.css` is charged to the known src/a.css it starts with.
  assert.deepEqual(foundIn(["src/a.css"], "allow.json:1: stale entry src/a.css backup.css\n", ["allow.json", "src/a.css"]), {
    findings: [{ rule: "L2", file: "allow.json", line: 1, text: "stale entry src/a.css backup.css" }], outside: 0,
  });
  // So is a deleted root-level `my file.css` to a known file.css: with no `/` before it, a space may start the path.
  assert.deepEqual(foundIn(["file.css"], "allow.json:1: stale entry my file.css (no match)\n", ["allow.json", "file.css"]), {
    findings: [{ rule: "L2", file: "allow.json", line: 1, text: "stale entry my file.css (no match)" }], outside: 0,
  });
  assert.deepEqual(foundIn(["src/my"], "allow.json:3: stale entry src/my file.css (no match)\n", ["allow.json", "src/my"]), { findings: [], outside: 1 });
  assert.deepEqual(foundIn(["file.css"], "allow.json:1: stale entry src/my (old) file.css (no match)\n", ["allow.json", "file.css"]), { findings: [], outside: 1 });
  // One subject per line: the longest file it names, so the shorter file.css is not charged.
  assert.deepEqual(foundIn(["file.css"], "allow.json:1: unused entries (file.css, src/a.css)\n", known), { findings: [], outside: 1 });
  // A file is named only whole, at both ends: src/a.css.map and lib/src/a.css are not src/a.css, known or not.
  assert.deepEqual(foundIn(["src/a.css"], "allow.json:1: stale allow entry: src/a.css.map: x\n", known), { findings: [], outside: 1 });
  const nested = "allow.json:1: stale allow entry: lib/src/a.css: x\n";
  assert.deepEqual(foundIn(["src/a.css"], nested, [...known, "lib/src/a.css"]), { findings: [], outside: 1 });
  assert.deepEqual(foundIn(["src/a.css"], nested, known), { findings: [], outside: 1 });
  // ./ and absolute paths still name it.
  assert.equal(foundIn(["src/a.css"], "allow.json:1: stale allow entry: ./src/a.css: x\n", known).findings.length, 1);
  assert.equal(foundIn(["src/a.css"], `allow.json:1: stale allow entry: ${colourRoot}/src/a.css: x\n`, known).findings.length, 1);
});

test("kit ux reads a colour line about an ignored file on disk as a file line outside the diff", t => {
  const { put, run } = fixture(t);
  put("docs/agents/features.md", ["# Feature list", "", entry("F-plain-01", ["src/plain.css"])].join("\n"));
  put("src/plain.css", ".a { color: #fff; }\n");
  // dist/ is ignored, so it is neither tracked nor untracked; only its presence on disk makes its line a file line.
  put(".git/info/exclude", "dist/\n");
  put("dist/x.css", ".a { color: #fff; }\n");
  put("tools/colours.mjs", 'console.error("src/plain.css:1: #fff"); console.error("dist/x.css:1: #fff"); process.exitCode = 1;\n');
  put("scripts/agents/kit.json", JSON.stringify({ project: "x", branches: { land: "dev" }, checks: { css: "node tools/colours.mjs" } }));
  const output = run(["--no-review"], { KIT_UX_SHOTS: undefined, KIT_COMMANDS_DIR: undefined });
  assert.equal(output.status, 0, output.stdout + output.stderr);
  const markdown = readFileSync(join(/bundle (\S+)$/.exec(output.result)![1], "bundle.md"), "utf8");
  assert.deepEqual(markdown.split("\n").filter(line => line.startsWith("- L2")), ["- L2 src/plain.css:1: raw colour #fff"]);
  assert.match(output.stdout, /^colours: node tools\/colours\.mjs: exited 1, 1 finding \(1 outside the diff\); log \S+\/colours\.log$/m);
});

test("kit ux with this editor's checks.css finds a raw colour in a changed file whose path has a space", t => {
  const { put, run } = fixture(t);
  put("docs/agents/features.md", ["# Feature list", "", entry("F-plain-01", ["src/*.css"])].join("\n"));
  put("src/my file.css", ".a { color: #fff; }\n");
  const output = run(["--no-review"], { KIT_UX_SHOTS: undefined, KIT_COMMANDS_DIR: undefined });
  assert.equal(output.status, 0, output.stdout + output.stderr);
  const markdown = readFileSync(join(/bundle (\S+)$/.exec(output.result)![1], "bundle.md"), "utf8");
  assert.deepEqual(markdown.split("\n").filter(line => line.startsWith("- L2")), ["- L2 src/my file.css:1: raw colour #fff"]);
  assert.match(output.stdout, /: exited 1, 1 finding; log \S+\/colours\.log$/m);
});

test("kit ux without a settings file needs --base and runs with one; a broken settings file fails even with --base", t => {
  const { root, put, run } = fixture(t);
  put("docs/agents/features.md", ["# Feature list", "", entry("F-plain-01", ["src/plain.css"])].join("\n"));
  put("src/plain.css", ".a { color: var(--ink); }\n");
  rmSync(join(root, "scripts/agents/kit.json"));
  const missing = run(["--no-review"], { KIT_UX_SHOTS: undefined, KIT_COMMANDS_DIR: undefined });
  assert.equal(missing.status, 1, missing.stdout + missing.stderr);
  assert.equal(missing.result, "RESULT: fail ux needs --base (no branches.land in scripts/agents/kit.json)");
  const given = run(["--no-review", "--base", "origin/dev"], { KIT_UX_SHOTS: undefined, KIT_COMMANDS_DIR: undefined });
  assert.equal(given.status, 0, given.stdout + given.stderr);
  assert.match(given.result, /^RESULT: ok ux 0 features tried, /);
  assert.match(given.stdout, /^colours: skipped \(no checks\.css in scripts\/agents\/kit\.json\)$/m);
  put("scripts/agents/kit.json", "{ broken");
  const broken = run(["--no-review", "--base", "origin/dev"], { KIT_UX_SHOTS: undefined, KIT_COMMANDS_DIR: undefined });
  assert.equal(broken.status, 1, broken.stdout + broken.stderr);
  assert.match(broken.result, /^RESULT: fail ux scripts\/agents\/kit\.json is unreadable: /);
});

test("kit ux with this editor's checks.css counts a stale allow entry for an untracked CSS file, and says ok when the check passes", t => {
  const { git, put, run } = fixture(t);
  put("docs/agents/features.md", ["# Feature list", "", entry("F-plain-01", ["src/*.css"])].join("\n"));
  put("scripts/check-colours.allow.json", JSON.stringify([{ file: "src/new.css", match: "mask: linear-gradient(#000", reason: "Alpha only." }]));
  git("add", "."); git("commit", "--quiet", "-m", "allowed");
  git("update-ref", "refs/remotes/origin/dev", "HEAD");
  const report = () => {
    const output = run(["--no-review"], { KIT_UX_SHOTS: undefined, KIT_COMMANDS_DIR: undefined });
    assert.equal(output.status, 0, output.stdout + output.stderr);
    return { stdout: output.stdout, bundle: readFileSync(join(/bundle (\S+)$/.exec(output.result)![1], "bundle.md"), "utf8") };
  };
  // src/new.css is untracked and lacks the allowed line: the entry naming it counts for it, not for the unchanged allow list.
  put("src/new.css", ".a { color: var(--ink); }\n");
  const stale = report();
  assert.deepEqual(stale.bundle.split("\n").filter(line => line.startsWith("- L2")), ["- L2 scripts/check-colours.allow.json:1: stale allow entry: src/new.css: mask: linear-gradient(#000"]);
  // With the allowed line in place the check passes: stdout and the bundle say ok.
  put("src/new.css", ".a { mask: linear-gradient(#000, transparent); }\n");
  const passed = report();
  const ok = new RegExp(`^colours: ${editorColours.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}: ok$`, "m");
  for (const text of [passed.stdout, passed.bundle]) assert.match(text, ok);
  assert.doesNotMatch(passed.bundle, /^- L2 /m);
});

test("kit ux tries touched features, runs scripted checks and writes a bounded bundle", t => {
  const { root, put, run, calls } = fixture(t);
  put("src/page-builder/media-picker.css", ".a { gap: var(--space); }\n.media__badge { gap: 6px; color: #fff; }\n");
  put("src/page-builder/media-library-filter.ts", 'export const note = "Choose a filter to see only the pictures, videos or documents you need today.";\n');
  // Untracked: never added to git, still part of the diff.
  put("src/page-builder/media-library-view.ts", 'export const empty = "Your media library is empty until you add a picture, a video or a document.";\n');
  const output = run();
  assert.equal(output.status, 0, output.stderr + output.stdout);
  const bundle = /bundle (\S+)$/.exec(output.result)![1];
  assert.match(output.result, /^RESULT: ok ux 1 features tried, 6 scripted findings, 2 fine, 0 looks off, 0 broken, bundle /);
  assert.ok(bundle.startsWith(join(root, ".scratch/ux/ux-test/")));
  assert.deepEqual(calls().map((args: string[]) => args.join(" ").replace(root, "<root>").replace(/--out \S+/, "--out <dir>")), [
    "--steps <root>/scripts/agents/shots/features/F-media-01.json --width 390,1280 --out <dir>",
    "media-gallery --width 390,1280 --out <dir>",
  ]);
  const markdown = readFileSync(join(bundle, "bundle.md"), "utf8");
  assert.ok(Buffer.byteLength(markdown) < 60_000);
  for (const line of [
    "- F-media-01 Feature F-media-01: passed (scripts/agents/shots/features/F-media-01.json)",
    "- F-media-02 Feature F-media-02: untried (screens media-gallery)",
    "- **F-media-01 Feature F-media-01** (src/page-builder/media-picker.css, src/page-builder/media-library-view.ts)",
    "- S1 src/page-builder/media-library-view.ts:1: new visible text",
    "  - Good: Plain (S2, L2).",
    "- **S2** No counts or badges.",
    "- mock-up: docs/w/build/mockups/panel.html",
    '- S2 src/page-builder/media-picker.css:2: new count or badge class "media__badge"',
    "- L2 src/page-builder/media-picker.css:2: raw colour #fff",
    "- L2 src/page-builder/media-picker.css:2: raw px spacing 0 → 1 (not blocking until tokens exist)",
  ]) assert.ok(markdown.includes(line), `${line}\n${markdown}`);
  assert.match(markdown, /- S1 src\/page-builder\/media-library-filter\.ts:1: new visible text, 77 characters/);
  assert.match(markdown, /- U6 tap target under 44 px at 390: button\.tiny — 20x20 px \(media-gallery; 390 light\) \S+media-gallery-390-light\.png/);
  const images = readdirSync(bundle).filter(name => name.endsWith(".webp"));
  assert.deepEqual(images.sort(), ["F-media-01-contact.webp", "F-media-01-media-gallery-1280-light-search-strip.webp", "screens-contact.webp"]);
  assert.ok(images.every(name => statSync(join(bundle, name)).size <= 300_000));
});

test("a scripted check's project id falls back to the matching house rule only when the project lacks it", () => {
  const rules = (ids: string[]) => new Map(ids.map(id => [id, id]));
  assert.equal(ux.ruleFor("U6", rules(["U6", "HS18"])), "U6");
  assert.equal(ux.ruleFor("U6", rules(["HS18"])), "HS18");
  assert.equal(ux.ruleFor("L12", rules(["HS17"])), "HS17");
  assert.equal(ux.ruleFor("U6", rules([])), "U6");
  assert.equal(ux.ruleFor("S2", rules(["HS2"])), "S2");
  // A house rule the project replaced is never cited for it; L5 (clipped, overlap at any width) stays the project's.
  assert.equal(ux.ruleFor("U6", new Map([["HS18", "Not here: desktop only."]]), new Set(["HS18"])), "U6");
  assert.equal(ux.ruleFor("L5", rules(["HS18"])), "L5");
});

test("kit ux hands the reviewer the kit's house rules, a project HS entry replacing the kit's", t => {
  const { root, put, run } = fixture(t);
  put("docs/agents/features.md", featuresMarkdown.replace("Plain (S2, L2).", "Plain (HS1, HS19, L2)."));
  put("docs/agents/ux-rulebook.md", "# UX rulebook\n- **HS19** Not here: the editor's chrome keeps its blue.\n- **L2** Only theme tokens.\n");
  put("src/page-builder/media-picker.css", ".a { gap: var(--space); }\n.b { gap: var(--space); }\n");
  const output = run();
  assert.equal(output.status, 0, output.stderr + output.stdout);
  const house = ux.parseRules(readFileSync(resolve("docs/house-style.md"), "utf8"));
  const bundle = readFileSync(join(root, ".scratch/last-bundle.md"), "utf8"), brief = readFileSync(join(root, ".scratch/last-brief.md"), "utf8");
  for (const text of [bundle, brief]) assert.ok(text.includes("Not here: the editor's chrome keeps its blue."), text);
  assert.ok(bundle.includes(`- **HS1** ${house.get("HS1")}`), bundle);
  assert.ok(brief.includes(`- HS1 ${house.get("HS1")}`) && brief.includes(`- HS22 ${house.get("HS22")}`), brief);
  assert.ok(!brief.includes(house.get("HS19")!), brief);
});

test("kit ux runs on the kit's house style alone when the project has no UX rulebook", t => {
  const { root, git, put, run } = fixture(t);
  git("rm", "--quiet", "docs/agents/ux-rulebook.md");
  git("commit", "--quiet", "-m", "no rulebook");
  git("update-ref", "refs/remotes/origin/dev", "HEAD");
  put("src/page-builder/media-picker.css", ".a { gap: var(--space); }\n.b { color: #ff0000; }\n");
  const output = run();
  assert.equal(output.status, 0, output.stderr + output.stdout);
  const house = ux.parseRules(readFileSync(resolve("docs/house-style.md"), "utf8"));
  const brief = readFileSync(join(root, ".scratch/last-brief.md"), "utf8");
  assert.ok(brief.includes(`- HS1 ${house.get("HS1")}`), brief);
  assert.doesNotMatch(brief, /- S2 No counts or badges/);
  // A scripted layout finding cites the house rule the reviewer was given, not the editor's U6.
  const bundle = readFileSync(join(root, ".scratch/last-bundle.md"), "utf8");
  assert.match(bundle, /^- HS18 tap target under 44 px at 390/m);
  assert.ok(bundle.includes(`- **HS18** ${house.get("HS18")}`), bundle);
  assert.doesNotMatch(bundle, /^- U6 /m);
  // A source finding (a raw colour, the editor's L2) cites HS15 the same way.
  assert.match(bundle, /^- HS15 src\/page-builder\/media-picker\.css:2: raw colour #ff0000/m);
  assert.doesNotMatch(bundle, /^- L2 /m);
  assert.ok(bundle.includes(`- **HS15** ${house.get("HS15")}`), bundle);
});

test("kit ux with --features tries only those, and a failed try names the feature and its line", t => {
  const { run, calls } = fixture(t);
  const output = run(["--features", "F-media-01"], { FAIL_STEP: 'expect visible "Nowhere"' });
  assert.equal(output.status, 1);
  assert.match(output.result, /^RESULT: fail ux 1 features tried, 0 scripted findings, 0 fine, 0 looks off, 1 broken, bundle \S+, broken: F-media-01$/);
  assert.match(output.stdout, /try F-media-01: failed: media-gallery 390 light: step expect visible "Nowhere" failed: expect visible "Nowhere" failed: nothing visible says "Nowhere"/);
  assert.equal(calls().length, 1);
  const all = run(["--all"]);
  assert.match(all.result, /^RESULT: ok ux 2 features tried, 2 scripted findings, 3 fine, /);
  assert.deepEqual(calls().slice(1).map((args: string[]) => args.slice(0, 2).join(" ").replace(/\S+features\//, "")), ["--steps F-media-01.json", "--steps F-media-03.json", "media-gallery --width"]);
  assert.deepEqual(calls()[2].slice(2, 4), ["--width", "1280"], "Phone: no tries 1280 only");
  const bad = run(["--features", "F-media-09"]);
  assert.equal(bad.status, 1);
  assert.equal(bad.result, "RESULT: fail ux unknown feature: F-media-09");
});

test("kit ux fails a screens run that exits non-zero even when every shot passed", t => {
  const { root, run, agentCalls } = fixture(t);
  const output = run(["--features", "F-media-02"], { FAIL_EXIT_ONLY: "1" });
  assert.equal(output.status, 1);
  assert.match(output.result, /^RESULT: fail ux 0 features tried, 1 scripted findings, bundle \S+, screens failed: media-gallery$/);
  assert.match(output.stdout, /^review: skipped, a screens run failed$/m);
  assert.deepEqual(agentCalls(), [], "no paid review when nothing a fix round answers broke");
  const bundle = /bundle (\S+),/.exec(output.result)![1];
  assert.match(readFileSync(join(bundle, "bundle.md"), "utf8"), /- F-media-02 Feature F-media-02: untried \(screens media-gallery; a screen failed\)/);
  // A screen that failed is a result that did not pass, not a run that merely did not finish.
  const record = readUxResult(root, "build/sf-1-panel");
  assert.deepEqual([record.ok, record.unfinished], [false, false]);
});

test("kit ux stops at a signal: no further try starts and one fail RESULT is printed", async t => {
  const { root, calls, tools } = fixture(t);
  const child = spawn(kit, ["ux", "--all"], { cwd: root, env: { ...kitEnv(), KIT_ROOT: root, KIT_MAIN_ROOT: root, ASE_OWNER: "ux-test", ...tools, SLEEP: "1" } });
  let stdout = "";
  child.stdout.on("data", chunk => { stdout += chunk; });
  const closed = once(child, "close");
  const deadline = Date.now() + 15_000;
  while (!calls().length && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(calls().length, 1);
  child.kill("SIGTERM");
  const [status] = await closed;
  assert.equal(calls().length, 1, "the next try never starts");
  const results = stdout.trimEnd().split("\n").filter(line => line.startsWith("RESULT: "));
  assert.deepEqual(results, ["RESULT: fail ux interrupted by SIGTERM"]);
  assert.equal(status, 143);
});

test("kit ux reads added lines whatever the diff prefix settings", async t => {
  for (const setting of [["diff.mnemonicPrefix", "true"], ["diff.noprefix", "true"]] satisfies [string, string][]) {
    await t.test(setting[0], t => {
      const { put, run } = fixture(t, [setting]);
      put("src/page-builder/media-library-filter.ts", 'export const note = "Choose a filter to see only the pictures, videos or documents you need today.";\n');
      const output = run(["--features", "F-media-02"]);
      const bundle = /bundle (\S+)$/.exec(output.result)![1];
      assert.match(readFileSync(join(bundle, "bundle.md"), "utf8"), /- S1 src\/page-builder\/media-library-filter\.ts:1: new visible text, 77 characters/);
    });
  }
});

test("kit ux names an image it trimmed and leaves it out of the bundle", t => {
  const { run } = fixture(t);
  const output = run(["--features", "F-media-01"], { BIG_STRIP: "1" });
  assert.equal(output.status, 0, output.stderr);
  assert.match(output.stdout, /^trimmed images: 1 \(over 300 KB\)$/m);
  const bundle = /bundle (\S+)$/.exec(output.result)![1];
  assert.match(readFileSync(join(bundle, "bundle.md"), "utf8"), /^- trimmed F-media-01-media-gallery-1280-light-search-strip\.webp \(over 300 KB\): \S+$/m);
  assert.deepEqual(readdirSync(bundle).filter(name => name.endsWith(".webp")), ["F-media-01-contact.webp"]);
});

type Verdict = { id: string; verdict: "fine" | "off" | "broken"; note: string; image: string };
type Parsed = { readable: true; features: Verdict[]; rules: string[] } | { readable: false; problem: string };
const brief: {
  uxBrief(input: { bundle: string; features: { id: string }[]; images?: string[]; rules?: Map<string, string>; mockups?: string[] }): string;
  parseUxResult(text: string, ids: string[]): Parsed;
  citedRules(text: string): string[];
  uxCounts(input: { features: Verdict[]; rules: string[] }): { fine: number; off: number; broken: number; rules: string[] };
} = await import(pathToFileURL(resolve("ux-brief.mjs")).href);

test("cited rule ids include the house style's HS ids, never a heading tag or T3", () => {
  assert.deepEqual(brief.citedRules("Breaks HS12 and S1, again HS12; an H1 heading in T3, not THS2 or HS"), ["HS12", "S1"]);
  assert.ok(brief.parseUxResult("F-media-01: looks off — HS1: a toast — a.webp\nRules broken: HS1", ["F-media-01"]).readable);
});

test("the reviewer's fine, looks off and broken lines parse, with their rules, notes and images", () => {
  const answer = [
    "REVIEW_STATUS: complete",
    "F-media-01: fine — the grid matches its Good line — F-media-01-contact.webp",
    "- **F-media-02**: looks off – L5: the filter label is clipped at 390 – screens-contact.webp",
    "F-media-03: broken — the add button is covered by the bar, so nothing can be added — none",
    "F-media-09: broken — not asked for — x.webp",
    "Rules broken:",
    "- S1 a hint line",
  ].join("\n");
  const parsed = brief.parseUxResult(answer, ["F-media-01", "F-media-02", "F-media-03"]);
  assert.ok(parsed.readable);
  assert.deepEqual(parsed.features, [
    { id: "F-media-01", verdict: "fine", note: "the grid matches its Good line", image: "F-media-01-contact.webp" },
    { id: "F-media-02", verdict: "off", note: "L5: the filter label is clipped at 390", image: "screens-contact.webp" },
    { id: "F-media-03", verdict: "broken", note: "the add button is covered by the bar, so nothing can be added", image: "" },
  ]);
  assert.deepEqual(parsed.rules, ["L5", "S1"], "rules from the closing list and from a looks off line");
  assert.deepEqual(brief.uxCounts(parsed), { fine: 1, off: 1, broken: 1, rules: ["L5", "S1"] });
  const dashed = brief.parseUxResult("F-media-01: looks off — L5 — gap too tight at 390\nF-media-02: fine - ok - a.webp", ["F-media-01", "F-media-02"]);
  assert.ok(dashed.readable);
  assert.deepEqual(dashed.features.map(feature => [feature.note, feature.image]), [["L5 — gap too tight at 390", ""], ["ok", "a.webp"]],
    "a dash inside the note is no image; plain hyphens still separate one");
  const late = brief.parseUxResult("Rules broken: L5\n- F-media-01: broken — covered — none", ["F-media-01"]);
  assert.ok(late.readable, "a verdict after the rules list is still read");
  assert.deepEqual([late.features[0].verdict, late.rules], ["broken", ["L5"]]);
  const none = brief.parseUxResult("REVIEW_STATUS: complete\nF-media-01: fine — ok\nRules broken: none", ["F-media-01"]);
  assert.ok(none.readable);
  assert.deepEqual(none.rules, []);
  assert.equal(none.features[0].image, "");
});

test("an answer missing a feature or giving one two verdicts is unreadable, naming which", () => {
  assert.deepEqual(brief.parseUxResult("REVIEW_STATUS: complete\nAll good.\n", ["F-media-01"]),
    { readable: false, problem: "no verdict for F-media-01", missing: ["F-media-01"], features: [], rules: [] });
  assert.deepEqual(brief.parseUxResult("F-media-01: fine — a\nF-media-01: broken — b\n", ["F-media-01"]), { readable: false, problem: "two verdicts for F-media-01" });
  assert.deepEqual(brief.parseUxResult("F-media-01: great — a\n", ["F-media-01"]),
    { readable: false, problem: "no verdict for F-media-01", missing: ["F-media-01"], features: [], rules: [] });
  // The verdicts it did give are kept, so a retry needs to fill only the missing ones.
  const partial = brief.parseUxResult("F-media-01: looks off — S1: a hint — none\nRules broken: S1\n", ["F-media-01", "F-media-02"]);
  assert.deepEqual(partial.missing, ["F-media-02"]);
  assert.deepEqual(partial.features, [{ id: "F-media-01", verdict: "off", note: "S1: a hint", image: "" }]);
  assert.deepEqual(partial.rules, ["S1"]);
});

test("kit ux asks once more for a feature the reviewer gave no verdict, then reports it as no verdict and passes", t => {
  const { root, run, agentCalls } = fixture(t);
  const filled = run(["--features", "F-media-01,F-media-02"], {
    FAKE_ANSWER: "REVIEW_STATUS: complete\nF-media-01: looks off — S1: a hint line — none\nRules broken: S1",
    FAKE_ANSWER_AGAIN: "REVIEW_STATUS: complete\nF-media-01: fine — fine now — none\nF-media-02: fine — matches its Good line — none\nRules broken: none",
  });
  assert.equal(filled.status, 0, filled.stdout + filled.stderr);
  assert.match(filled.stdout, /^review: no verdict for F-media-02; asking the reviewer once more$/m);
  assert.equal(agentCalls().length, 2);
  assert.match(readFileSync(join(root, ".scratch/last-brief.md"), "utf8"), /Your earlier answer gave no verdict for F-media-02\./);
  // The first answer's verdicts stand; the retry fills only what was missing.
  assert.match(filled.result, /^RESULT: ok ux \d+ features tried, \d+ scripted findings, 1 fine, 1 looks off, 0 broken, bundle \S+$/);
  const none = run(["--features", "F-media-01,F-media-02"], {
    FAKE_ANSWER: "REVIEW_STATUS: complete\nF-media-01: fine — ok — none\nRules broken: none", FAKE_ANSWER_AGAIN: "REVIEW_STATUS: complete\nStill thinking.",
  });
  assert.equal(none.status, 0, none.stdout + none.stderr);
  assert.equal(agentCalls().length, 4);
  assert.match(none.stdout, /^F-media-02: no verdict — the reviewer gave none, asked twice — none$/m);
  assert.match(none.result, /^RESULT: ok ux \d+ features tried, \d+ scripted findings, 1 fine, 0 looks off, 0 broken, 1 no verdict, bundle \S+$/);
  const bundle = /bundle (\S+)$/.exec(none.result)![1];
  const report = JSON.parse(readFileSync(join(bundle, "ux.json"), "utf8"));
  assert.deepEqual(report.noVerdict, ["F-media-02"]); assert.deepEqual(report.broken, []); assert.deepEqual(report.off, []);
  assert.deepEqual(scoreboard(root).ux, { fine: 1, off: 0, broken: 0, none: 1, rules: [] });
  assert.match(readFileSync(join(bundle, "ux.md"), "utf8"), /^- F-media-02: no verdict — the reviewer gave none, asked twice — none$/m);
});

test("kit ux fails a retry that fails, keeps only the retry's rules for what it filled, and passes an answer with no verdicts twice", t => {
  const { root, run, agentCalls } = fixture(t);
  const failed = run(["--features", "F-media-01,F-media-02"], { FAKE_ANSWER: "REVIEW_STATUS: complete\nF-media-01: fine — ok — none", FAKE_AGENT_FAIL_AGAIN: "1" });
  assert.equal(failed.status, 1, failed.stdout + failed.stderr);
  const named = /, review failed: claude failed \(1\); see (\S+run\.log)$/.exec(failed.result);
  assert.ok(named, failed.result);
  const bundle = /bundle (\S+),/.exec(failed.result)![1];
  assert.equal(named[1], join(bundle, "retry/run.log"), "the RESULT names the retry's log beside the bundle");
  assert.ok(existsSync(named[1]) && existsSync(join(bundle, "agent.log")));
  // The retry calls F-media-01 looks off with S1, but its first verdict (fine) stands, so S1 is not recorded.
  const rules = run(["--features", "F-media-01,F-media-02"], {
    FAKE_ANSWER: "REVIEW_STATUS: complete\nF-media-01: fine — ok — none",
    FAKE_ANSWER_AGAIN: "REVIEW_STATUS: complete\nF-media-01: looks off — S1: a hint — none\nF-media-02: fine — ok — none\nRules broken: S1",
  });
  assert.equal(rules.status, 0, rules.stdout + rules.stderr);
  const rulesBundle = /bundle (\S+)$/.exec(rules.result)![1];
  const report = JSON.parse(readFileSync(join(rulesBundle, "ux.json"), "utf8"));
  assert.deepEqual(report.features.map((feature: { verdict: string }) => feature.verdict), ["fine", "fine"]);
  assert.deepEqual(report.rules, []);
  // The retry's cost is counted beside the first run's.
  assert.equal(scoreboard(root).costs[join(rulesBundle, "retry")]?.role, "review");
  // No verdict line at all, twice: every feature is "no verdict" (the lead's call, 2026-10-30), named, not failing.
  const before = agentCalls().length;
  const silent = run(["--features", "F-media-02"], { FAKE_ANSWER: "REVIEW_STATUS: complete\nLooks nice overall." });
  assert.equal(silent.status, 0, silent.stdout + silent.stderr);
  assert.equal(agentCalls().length, before + 2);
  assert.match(silent.result, /, 0 fine, 0 looks off, 0 broken, 1 no verdict, bundle \S+$/);
});

test("kit ux fails a retry that gives a missing feature two verdicts, and a failed try with no verdict is broken", t => {
  const { run } = fixture(t);
  const twice = run(["--features", "F-media-01,F-media-02"], {
    FAKE_ANSWER: "REVIEW_STATUS: complete\nF-media-01: fine — ok — none",
    FAKE_ANSWER_AGAIN: "REVIEW_STATUS: complete\nF-media-02: fine — a — none\nF-media-02: broken — b — none",
  });
  assert.equal(twice.status, 1, twice.stdout + twice.stderr);
  assert.match(twice.result, /, bundle (\S+), review unreadable: two verdicts for F-media-02 \(\1\/ux\.md\)$/);
  const bundle = /bundle (\S+),/.exec(twice.result)![1];
  assert.match(readFileSync(join(bundle, "ux.md"), "utf8"), /Problem: two verdicts for F-media-02[\s\S]*F-media-02: broken — b/);
  assert.equal(existsSync(join(bundle, "ux.json")), false);
  const tryFailed = run(["--features", "F-media-01"], { FAIL_STEP: 'expect visible "Nowhere"', FAKE_ANSWER: "REVIEW_STATUS: complete\nNothing to say." });
  assert.equal(tryFailed.status, 1, tryFailed.stdout + tryFailed.stderr);
  assert.match(tryFailed.result, /, 0 fine, 0 looks off, 1 broken, bundle (\S+), broken: F-media-01$/);
  const report = JSON.parse(readFileSync(join(/bundle (\S+),/.exec(tryFailed.result)![1], "ux.json"), "utf8"));
  assert.equal("noVerdict" in report, false);
});

test("the brief keeps the reviewer on the bundle, the rulebook and the mock-up", () => {
  const text = brief.uxBrief({ bundle: "/b", features: [{ id: "F-media-01" }, { id: "F-pages-02" }], images: ["a.webp"],
    rules: new Map([["S1", "No explainer lines."]]), mockups: ["- mock-up: docs/m.html"] });
  for (const line of ["Judge only what is in the bundle: /b/bundle.md and its images (/b/a.webp).", "The approved mock-up: mock-up: docs/m.html.",
    "Features to judge: F-media-01, F-pages-02", "- S1 No explainer lines.", "never against taste of your own",
    "Without a rule id or a mock-up difference, it is fine.", "Never suggest new text, hints, tips, counts or badges.", "REVIEW_STATUS: complete",
    // The appended code-review format does not apply, but its plain-English line does (house rule).
    "except that the first line must be REVIEW_STATUS: complete and the answer is in plain English."]) assert.ok(text.includes(line), line);
  assert.match(brief.uxBrief({ bundle: "/b", features: [{ id: "F-media-01" }] }), /No mock-up is named/);
});

const scoreboard = (root: string) => JSON.parse(readFileSync(join(root, ".scratch/scoreboard/_untracked/1-panel.json"), "utf8"));

test("kit ux sends the bundle to one read-only reviewer and saves ux.md, ux.json and the counts", t => {
  const { root, put, run, agentCalls } = fixture(t);
  put("src/page-builder/media-picker.css", ".a { gap: var(--space); }\n.b { gap: 0; }\n");
  put("src/page-builder/media-library-filter.ts", "export const filter = 1;\n");
  const output = run([], { FAKE_VERDICTS: JSON.stringify({ "F-media-02": "looks off" }) });
  assert.equal(output.status, 0, output.stderr + output.stdout);
  assert.match(output.result, /^RESULT: ok ux 1 features tried, \d+ scripted findings, 1 fine, 1 looks off, 0 broken, bundle /);
  const bundle = /bundle (\S+)$/.exec(output.result)![1];
  const [args] = agentCalls();
  // Nothing is committed past the base, so the head commit stands in as the diff scope.
  assert.deepEqual([args[0], args[1], ...args.slice(3, 9)], ["review", root, "--commit", "HEAD", "--model", "claude-opus-5-5", "--effort", "medium"]);
  const briefText = readFileSync(join(root, ".scratch/last-brief.md"), "utf8");
  const copy = /^Judge only what is in the bundle: (\S+)\/bundle\.md/m.exec(briefText)![1];
  assert.ok(copy.startsWith(join(root, ".scratch/agent/ux-review-")), "the reviewer reads a copy inside the worktree");
  assert.equal(existsSync(copy), false, "the copy is removed afterwards");
  assert.equal(readFileSync(join(root, ".scratch/last-bundle.md"), "utf8"), readFileSync(join(bundle, "bundle.md"), "utf8"));
  assert.match(briefText, /^Features to judge: F-media-01, F-media-02$/m);
  assert.match(output.stdout, /^model: claude-opus-5-5 \(medium\)$/m);
  assert.match(output.stdout, /^F-media-02: looks off — S1: a hint line sits under the search field — \S+\/screens-contact\.webp$/m);
  const report = readFileSync(join(bundle, "ux.md"), "utf8");
  assert.ok(report.includes(`- F-media-01: fine — matches its Good line — ${bundle}/screens-contact.webp`), report);
  assert.ok(report.includes("Rules broken: S1 (No explainer lines.)"), report);
  const json = JSON.parse(readFileSync(join(bundle, "ux.json"), "utf8"));
  assert.deepEqual([json.model, json.effort, json.off, json.broken], ["claude-opus-5-5", "medium", ["F-media-02"], []]);
  assert.ok(existsSync(join(bundle, "run.log")));
  const record = scoreboard(root);
  assert.deepEqual(record.ux, { fine: 1, off: 1, broken: 0, rules: ["S1"] });
  assert.deepEqual(record.cost.review, { usd: null, tokens: 1200 });
});

test("kit ux fails a broken verdict, an unreadable answer and a failed reviewer with one clear line", t => {
  const { root, run, agentCalls } = fixture(t);
  const broken = run(["--features", "F-media-02"], { FAKE_VERDICTS: JSON.stringify({ "F-media-02": "broken" }), ASE_UX_MODEL: "claude-sonnet-5-5" });
  assert.equal(broken.status, 1);
  assert.match(broken.result, /^RESULT: fail ux 0 features tried, \d+ scripted findings, 0 fine, 0 looks off, 1 broken, bundle \S+, broken: F-media-02$/);
  assert.equal(agentCalls()[0][agentCalls()[0].indexOf("--model") + 1], "claude-sonnet-5-5");
  assert.deepEqual(scoreboard(root).ux, { fine: 0, off: 0, broken: 1, rules: [] });
  const unreadable = run(["--features", "F-media-02"], { FAKE_ANSWER: "REVIEW_STATUS: complete\nF-media-02: fine — a\nF-media-02: broken — b" });
  assert.equal(unreadable.status, 1);
  assert.match(unreadable.result, /, bundle (\S+), review unreadable: two verdicts for F-media-02 \(\1\/ux\.md\)$/);
  const bundle = /bundle (\S+),/.exec(unreadable.result)![1];
  assert.match(readFileSync(join(bundle, "ux.md"), "utf8"), /Problem: two verdicts for F-media-02[\s\S]*F-media-02: broken — b/);
  assert.equal(existsSync(join(bundle, "ux.json")), false);
  const failed = run(["--features", "F-media-02"], { FAKE_AGENT_FAIL: "1" });
  assert.equal(failed.status, 1);
  const named = /, review failed: claude failed \(1\); see (\S+run\.log)$/.exec(failed.result);
  assert.ok(named, failed.result);
  assert.ok(named[1].startsWith(`${/bundle (\S+),/.exec(failed.result)![1]}/`) && existsSync(named[1]), "the log the RESULT names sits beside the bundle");
});

test("kit ux saves its result for the branch, with the visible files as it checked them, for kit pr to read", t => {
  const { root, put, run, git } = fixture(t);
  put("scripts/agents/kit.json", JSON.stringify({ project: "x", branches: { land: "dev" }, checks: { css: editorColours }, paths: { visible: ["^src/"] } }));
  git("add", "."); git("commit", "--quiet", "-m", "settings"); git("update-ref", "refs/remotes/origin/dev", "HEAD");
  const saved = () => readUxResult(root, "build/sf-1-panel");
  assert.equal(saved(), null);
  // A change no listed feature covers: the result says so, and holds no visible file.
  put("docs/notes.md", "changed\n");
  const quiet = run();
  assert.equal(quiet.status, 0);
  assert.doesNotMatch(quiet.stdout, /^note: /m);
  const none = saved();
  assert.deepEqual([none.branch, none.head, none.ok, none.summary, none.partial, none.nothing, none.files], ["build/sf-1-panel", git("rev-parse", "HEAD"), true, "no listed feature touched", null, true, {}]);
  // A visible file no listed feature covers: nothing is tried, the file is still on the result, and kit pr's line for
  // it never says ok.
  put("src/new-panel.ts", "export {};\n");
  const untried = run();
  assert.equal(untried.result, "RESULT: ok ux nothing visible touched");
  assert.match(untried.stdout, /^note: src\/new-panel\.ts is a visible path, but no listed feature covers the change, so nothing was tried$/m);
  put("src/other-panel.ts", "export {};\n");
  assert.match(run().stdout, /^note: src\/new-panel\.ts and 1 more are visible paths, but no listed feature covers the change, so nothing was tried$/m);
  rmSync(join(root, "src/other-panel.ts"));
  assert.equal(run().status, 0);
  const bare = saved();
  assert.equal(bare.list, coverageHash(root, "origin/dev"));
  assert.deepEqual([bare.nothing, bare.files], [true, { "src/new-panel.ts": git("hash-object", "src/new-panel.ts") }]);
  assert.deepEqual(uxGuard({ branch: "build/sf-1-panel", files: bare.files, record: bare, featureList: bare.list }),
    { ok: true, line: `UX check: nothing to try (kit ux at ${git("rev-parse", "--short=7", "HEAD")}: no feature in docs/agents/features.md covers src/new-panel.ts)` });
  // A visible change, saved or not: each visible file with the hash of its text as checked.
  put("src/page-builder/media-picker.css", ".a { gap: var(--space); }\n.b { gap: 0; }\n");
  put("src/page-builder/media-library-filter.ts", "export const filter = 1;\n");
  const passed = run([], { FAKE_VERDICTS: JSON.stringify({ "F-media-02": "looks off" }) });
  assert.equal(passed.status, 0, passed.stderr + passed.stdout);
  const record = saved();
  assert.deepEqual([record.ok, record.nothing], [true, undefined]);
  assert.match(record.summary, /^1 features tried, \d+ scripted findings, 1 fine, 1 looks off, 0 broken$/);
  assert.equal(record.partial, null);
  assert.deepEqual(record.files, Object.fromEntries(["src/new-panel.ts", "src/page-builder/media-library-filter.ts", "src/page-builder/media-picker.css"].map(path => [path, git("hash-object", path)])));
  assert.ok(record.bundle.startsWith(join(root, ".scratch/ux/ux-test/")), record.bundle);
  // The features that cover the change are on the result: another hash than with nothing covered, and it moves when
  // one of those features is edited, not when the list gains a feature about other files.
  assert.equal(record.list, coverageHash(root, "origin/dev"));
  assert.notEqual(record.list, bare.list);
  const listText = readFileSync(join(root, "docs/agents/features.md"), "utf8");
  put("docs/agents/features.md", `${listText}\n### F-other-09 Other\n- Try: Open it.\n- Good: Calm.\n- Files: \`src/other/*.ts\`\n`);
  assert.equal(coverageHash(root, "origin/dev"), record.list);
  put("docs/agents/features.md", listText.replace("### F-media-02 ", "### F-media-02 Renamed "));
  assert.notEqual(coverageHash(root, "origin/dev"), record.list);
  // Two covering entries that swap places in the list are the same features.
  const [first, second] = ["F-media-01", "F-media-02"].map(id => new RegExp(`### ${id} [\\s\\S]*?\\n(?=### |$)`).exec(listText)![0]);
  put("docs/agents/features.md", listText.replace(first, "").replace(second, `${second}${first}`));
  assert.equal(coverageHash(root, "origin/dev"), record.list);
  put("docs/agents/features.md", listText);
  // The same files once committed give the same hashes, so the result stays the one for this change.
  git("add", "."); git("commit", "--quiet", "-m", "work");
  assert.deepEqual(visibleFiles(root, "origin/dev", { paths: { visible: ["^src/"] } }), record.files);
  // A broken verdict is saved as a result that did not pass.
  const broken = run([], { FAKE_VERDICTS: JSON.stringify({ "F-media-02": "broken" }) });
  assert.equal(broken.status, 1);
  assert.deepEqual([saved().ok, saved().partial], [false, null]);
  assert.match(saved().summary, /, 1 broken, broken: F-media-02$/);
  assert.doesNotMatch(saved().summary, /bundle /);
  // A run without the review, or of named features only, never replaces a whole run's result for the same change: the
  // broken verdict stays, so kit pr --not-visible cannot land what the reviewer called broken.
  for (const partial of [["--no-review"], ["--features", "F-media-02"]]) {
    const part = run(partial);
    assert.equal(part.status, 0, part.stdout + part.stderr);
    assert.match(part.stdout, new RegExp(`^note: the result saved for kit pr stays the earlier one \\(did not pass, kit ux at ${git("rev-parse", "--short=7", "HEAD")}\\); a run with ${partial[0]} does not replace it$`, "m"));
    assert.deepEqual([saved().ok, saved().partial], [false, null]);
  }
  const talked = uxGuard({ branch: "build/sf-1-panel", files: saved().files, record: saved(), notVisible: "nobody will notice", featureList: saved().list });
  assert.deepEqual([talked.ok, talked.problem], [false, "kit ux tried this change and it did not pass, so --not-visible does not fit it; fix what kit ux found and run `scripts/agents/kit ux` again"]);
  // A whole run that passes replaces it, and stays too when a partial run follows.
  assert.equal(run(["--all"]).status, 0);
  assert.deepEqual([saved().ok, saved().partial], [true, null]);
  assert.match(run(["--no-review"]).stdout, /^note: the result saved for kit pr stays the earlier one \(passed, kit ux at /m);
  assert.deepEqual([saved().ok, saved().partial], [true, null]);
  // For another change (a visible file edited since) a partial run is the newest result, and it is marked partial.
  put("src/new-panel.ts", "export const panel = 1;\n");
  assert.equal(run(["--no-review"]).status, 0);
  assert.deepEqual([saved().ok, saved().partial], [true, "--no-review"]);
  assert.equal(run(["--features", "F-media-02"]).status, 0);
  assert.deepEqual([saved().ok, saved().partial], [true, "--features"]);
  // A run whose reviewer did not finish failed without calling any feature broken: saved as unfinished, no verdict.
  assert.equal(run([], { FAKE_AGENT_FAIL: "1" }).status, 1);
  assert.deepEqual([saved().ok, saved().unfinished, saved().partial], [false, true, null]);
  assert.match(saved().summary, /scripted findings, the review did not finish$/);
  // An unfinished result is no verdict, so a later half run for the same change replaces it, and --not-visible fits.
  assert.equal(run(["--no-review"]).status, 0);
  assert.deepEqual([saved().ok, saved().partial], [true, "--no-review"]);
  assert.equal(uxGuard({ branch: "build/sf-1-panel", files: saved().files, record: saved(), notVisible: "same look", featureList: saved().list }).ok, true);
  assert.equal(run([], { FAKE_VERDICTS: JSON.stringify({ "F-media-02": "broken" }) }).status, 1);
  assert.deepEqual([saved().ok, saved().unfinished], [false, false]);
  // A run that does not finish never replaces a verdict for the same change either: broken stays broken.
  const down = run([], { FAKE_AGENT_FAIL: "1" });
  assert.match(down.stdout, /^note: the result saved for kit pr stays the earlier one \(did not pass, kit ux at [0-9a-f]{7}\); a run that did not finish does not replace it$/m);
  assert.deepEqual([saved().ok, saved().unfinished], [false, false]);
  assert.equal(uxGuard({ branch: "build/sf-1-panel", files: saved().files, record: saved(), notVisible: "nobody will notice", featureList: saved().list }).ok, false);
  // A partial run that called a feature broken is a verdict too: a later partial pass for the same change leaves it.
  put("src/new-panel.ts", "export const panel = 2;\n");
  assert.equal(run(["--features", "F-media-02"], { FAKE_VERDICTS: JSON.stringify({ "F-media-02": "broken" }) }).status, 1);
  assert.deepEqual([saved().ok, saved().partial, saved().unfinished], [false, "--features", false]);
  assert.equal(run(["--no-review"]).status, 0);
  assert.deepEqual([saved().ok, saved().partial], [false, "--features"]);
  assert.equal(uxGuard({ branch: "build/sf-1-panel", files: saved().files, record: saved(), notVisible: "nobody will notice", featureList: saved().list }).ok, false);
  // Only a whole run that finishes replaces it.
  assert.equal(run().status, 0);
  assert.deepEqual([saved().ok, saved().partial], [true, null]);
});

test("kit ux tries a feature whose file the change renames away, and saves that feature as covering it", t => {
  const { root, put, run, git } = fixture(t);
  put("scripts/agents/kit.json", JSON.stringify({ project: "x", branches: { land: "dev" }, checks: { css: editorColours }, paths: { visible: ["^src/"] } }));
  git("add", "."); git("commit", "--quiet", "-m", "settings"); git("update-ref", "refs/remotes/origin/dev", "HEAD");
  // F-media-02 lists only the old path; the new one is in no feature. Git reports this as one rename to the new path.
  mkdirSync(join(root, "src/elsewhere"), { recursive: true });
  git("mv", "src/page-builder/media-library-filter.ts", "src/elsewhere/filter.ts");
  assert.equal(git("diff", "--name-only", "HEAD"), "src/elsewhere/filter.ts");
  const output = run();
  assert.equal(output.status, 0, output.stdout + output.stderr);
  assert.match(output.stdout, /^features: F-media-02$/m);
  const record = readUxResult(root, "build/sf-1-panel");
  assert.deepEqual([record.ok, record.nothing, Object.keys(record.files)], [true, undefined, ["src/elsewhere/filter.ts", "src/page-builder/media-library-filter.ts"]]);
  assert.equal(record.files["src/page-builder/media-library-filter.ts"], "gone");
  assert.equal(record.list, coverageHash(root, "origin/dev"));
});

test("kit ux --no-review packs the bundle without a reviewer", t => {
  const { run, agentCalls } = fixture(t);
  const output = run(["--features", "F-media-02", "--no-review"]);
  assert.equal(output.status, 0, output.stderr);
  assert.match(output.result, /^RESULT: ok ux 0 features tried, \d+ scripted findings, bundle \S+$/);
  assert.deepEqual(agentCalls(), []);
  const bundle = /bundle (\S+)$/.exec(output.result)![1];
  assert.equal(existsSync(join(bundle, "ux.json")), false);
  assert.match(readFileSync(join(bundle, "bundle.md"), "utf8"), /Model review: skipped \(--no-review\)\./);
});

test("kit ux scopes the reviewer to the merge-base once work is committed past it", t => {
  const { git, put, run, agentCalls } = fixture(t);
  put("src/page-builder/media-library-filter.ts", "export const filter = 2;\n");
  git("commit", "--quiet", "-am", "work");
  const base = git("rev-parse", "origin/dev");
  const output = run(["--features", "F-media-02"]);
  assert.equal(output.status, 0, output.stderr + output.stdout);
  const [args] = agentCalls();
  assert.deepEqual(args.slice(3, 5), ["--base", base]);
});

test("the real agent.sh review path hands a read-only Claude the bundle copy and its answer parses", t => {
  const { root, env, git, put, run } = fixture(t);
  put("src/page-builder/media-library-filter.ts", "export const filter = 2;\n");
  git("commit", "--quiet", "-am", "work");
  // The fake claude answers only when it can read the bundle the brief names, and records its arguments and prompt.
  // Its folder is outside the worktree: under the key lock a CLI in a PATH folder inside it never starts (key-guard.mjs).
  const tools = mkdtempSync(join(tmpdir(), "kit-ux-tools-"));
  t.after(() => rmSync(tools, { recursive: true, force: true }));
  const bin = join(tools, "bin"), decoy = join(tools, "decoy");
  mkdirSync(bin); mkdirSync(decoy);
  writeFileSync(join(bin, "claude"), `#!${process.execPath}
const { existsSync, readFileSync, writeFileSync } = require("node:fs");
const prompt = readFileSync(0, "utf8"), args = process.argv.slice(2);
writeFileSync(${JSON.stringify(join(root, ".scratch/claude-call.json"))}, JSON.stringify({ args, prompt }));
const bundle = /^Judge only what is in the bundle: (\\S+)\\/bundle\\.md/m.exec(prompt)?.[1];
const seen = bundle && existsSync(bundle + "/bundle.md") && readFileSync(bundle + "/bundle.md", "utf8").includes("# UX bundle");
const result = seen ? "REVIEW_STATUS: complete\\nF-media-02: looks off — S1: a hint line under the filter — screens-contact.webp\\nRules broken: S1" : "REVIEW_STATUS: complete\\nno bundle";
console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, result, session_id: "ux-session",
  modelUsage: { "claude-opus-5-5": { inputTokens: 300, outputTokens: 40 } } }));
`);
  chmodSync(join(bin, "claude"), 0o755);
  // The kit puts the folder of the first node on PATH ahead of everything else. A node link in the fake's folder makes
  // that folder the first one. The decoy folder after it has a node link and a claude that fails, like a machine that
  // keeps the real claude beside its node: without the link in the fake's folder, the decoy would come first.
  symlinkSync(process.execPath, join(bin, "node"));
  writeFileSync(join(decoy, "claude"), "#!/bin/sh\nexit 1\n");
  chmodSync(join(decoy, "claude"), 0o755);
  symlinkSync(process.execPath, join(decoy, "node"));
  const output = run(["--features", "F-media-02"], { KIT_UX_AGENT: "", PATH: `${bin}:${decoy}:${env.PATH}`, ASE_SKIP_DOCTOR: "1", ASE_AGENT_TIMEOUT: "20s" });
  assert.equal(output.status, 0, output.stderr + output.stdout);
  assert.match(output.result, /, 0 fine, 1 looks off, 0 broken, bundle /);
  const call = JSON.parse(readFileSync(join(root, ".scratch/claude-call.json"), "utf8"));
  assert.deepEqual(call.args.slice(0, 7), ["-p", "--model", "claude-opus-5-5", "--effort", "medium", "--permission-mode", "plan"]);
  assert.equal(call.args[call.args.indexOf("--tools") + 1], "Read,Grep,Glob");
  assert.match(call.prompt, /do not open the diff, commit log or refs files/);
  assert.match(call.prompt, /^Review scope: git diff \S+\.\.\.\S+\./m, "agent.sh still appends its scope after the brief");
  const bundle = /bundle (\S+)$/.exec(output.result)![1];
  assert.match(readFileSync(join(bundle, "run.log"), "utf8"), /"claude-opus-5-5"/);
  assert.equal(JSON.parse(readFileSync(join(bundle, "ux.json"), "utf8")).off[0], "F-media-02");
  assert.deepEqual(readdirSync(join(root, ".scratch/agent")), [], "the reviewer's copy and run folder are removed");
});

test("kit ux counts only rulebook ids as broken rules", t => {
  const { root, run } = fixture(t);
  const output = run(["--features", "F-media-02"], { FAKE_ANSWER: "REVIEW_STATUS: complete\nF-media-02: looks off — S9 and S1: a hint line — none\nRules broken: S9, S1" });
  assert.equal(output.status, 0, output.stderr + output.stdout);
  const bundle = /bundle (\S+)$/.exec(output.result)![1];
  assert.deepEqual(JSON.parse(readFileSync(join(bundle, "ux.json"), "utf8")).rules, ["S1"]);
  assert.deepEqual(scoreboard(root).ux.rules, ["S1"]);
});

test("kit ux leaves the scoreboard alone when HEAD moved during its run", t => {
  const { root, run } = fixture(t);
  const output = run(["--features", "F-media-02"], { FAKE_COMMIT: "1" });
  assert.equal(output.status, 0, output.stderr + output.stdout);
  assert.match(output.stderr, /^problem: HEAD moved during kit ux; scoreboard not updated$/m);
  assert.equal(existsSync(join(root, ".scratch/scoreboard/_untracked/1-panel.json")), false);
  // Nor is a result saved for kit pr: what was shot and judged may not be the tree the result would name.
  assert.match(output.stdout, /^note: HEAD or a visible file moved during kit ux, so no result is saved for kit pr; run kit ux again$/m);
  assert.equal(readUxResult(root, "build/sf-1-panel"), null);
});
