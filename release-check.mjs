// The release check (kit release-check, and kit pr --release in its own process): nothing unsaved, and HEAD exactly
// origin/<release> (or origin/<land> with `land`) after a fetch, and that what goes live had its review. It returns its outcome; kit.d/release-check prints it.
import { spawnSync } from "node:child_process";
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { ghRestNoToken } from "./gh-rest.mjs";
import { classify, parseChanges } from "./pr-tier.mjs";

const { kitBranch, kitGhCommand, kitGhEnv, kitGhRepo, kitHideUserInfo, kitOwner, kitSettings, kitSettingsFile } = await import(
  pathToFileURL(process.env.KIT_LIB_MJS || resolve(import.meta.dirname, "kit-lib.mjs")).href
);

const plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;

/**
 * The check's outcome for the checkout at `root`: { passed, summary, failure, problems, warnings }.
 * - passed: whether it passed (a lead's `waive` passes it whatever it found, and says what it let through).
 * - summary: the passed check's words after "release-check " ("<sha> is origin/<branch>, nothing unsaved", or "waived by …").
 * - failure: the failed check's words, every problem with its advice.
 * - problems: [{ what, advice }]; warnings: lines shown beside the outcome, never a failure.
 * `env` is the variables its git calls get (a fetch reads the network settings); `git` is the program, or
 * [program, arguments before git's own]. A git call that cannot run throws.
 */
export function releaseCheck({ root, land = false, waive, env = process.env, git = "git" }) {
  const { found, passed, warnings = [] } = problems(root, { land, env, git: [git].flat() });
  if (!found.length) return { passed: true, summary: waive ? `${passed} (waiver not needed: ${waive})` : passed, problems: [], warnings };
  if (waive) return { passed: true, summary: `waived by ${kitOwner()} (${waive}): ${found.map(item => item.what).join("; ")}`, problems: found, warnings };
  return { passed: false, failure: found.map(item => `${item.what}: ${item.advice}`).join("; "), problems: found, warnings };
}

/** What stops this checkout going live: a list of { what, advice }, and the words an ok result prints. */
function problems(root, { land, env: given, git: [program, ...before] }) {
  // git's own messages in English, so a missing branch is told apart from a failed fetch in any locale; no HTTPS
  // credential prompt (an SSH origin keeps the project's own ssh setup, prompts included).
  const env = { ...given, LC_ALL: "C", GIT_TERMINAL_PROMPT: "0" };
  const run = { program, before };
  const git = (...args) => spawnSync(program, [...before, "-C", root, ...args], { encoding: "utf8", env });
  const found = [];
  const settings = kitSettings(root), release = kitBranch("release", settings);
  // Changed and untracked files, one path each; .scratch/ holds the kit's own logs and evidence.
  const status = git("-c", "core.quotepath=false", "status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames");
  if (status.status !== 0) throw new Error(`git status failed: ${status.error?.message ?? status.stderr.trim()}`);
  const files = status.stdout.split("\0").filter(Boolean).map(entry => entry.slice(3))
    .filter(path => !path.startsWith(".scratch/")).sort();
  if (files.length) {
    const named = files.length > 5 ? `${files.slice(0, 5).join(", ")} and ${files.length - 5} more` : files.join(", ");
    found.push({ what: `unsaved files (${named})`, advice: "commit them through kit pr or remove them before going live" });
  }
  if (!release) {
    found.push({ what: `no branches.release in ${kitSettingsFile}`, advice: "name the branch that goes live there" });
    return { found };
  }
  // Where land and release are one branch (a live site), kit pr alone puts a commit live; else kit pr --release does.
  const landing = kitBranch("land", settings), one = landing === release, branch = land ? landing : release;
  // Only git's "No such remote" (exit 2) means there is no origin; other failures surface at the fetch.
  if (git("remote", "get-url", "origin").status === 2) {
    found.push({ what: "no origin remote", advice: `the check compares HEAD with origin/${branch}` });
    return { found };
  }
  const fetch = fetchBranch(root, branch, env, run);
  if (fetch.status !== 0 && /couldn't find remote ref/i.test(fetch.stderr)) {
    found.push({ what: `origin has no branch ${branch}`, advice: land || one
      ? `land work on ${branch} through kit pr first` : "push nothing by hand; land the release with kit pr --release" });
    return { found };
  }
  if (fetch.status !== 0) {
    const reason = kitHideUserInfo(fetch.error?.code === "ETIMEDOUT" ? `no answer within ${plural(fetch.seconds, "second")}`
      : fetch.error ? fetch.error.message : fetch.stderr.trim().split(/\r?\n/).at(-1) || `git fetch exited ${fetch.status}`);
    found.push({ what: `could not fetch origin (${reason})`, advice: "try again once origin answers" });
    return { found };
  }
  const head = git("rev-parse", "--verify", "-q", "HEAD^{commit}").stdout.trim();
  if (!head) {
    found.push({ what: "no commit checked out", advice: `check out origin/${branch} before going live` });
    return { found };
  }
  const short = git("rev-parse", "--short", head).stdout.trim();
  const counts = git("rev-list", "--left-right", "--count", `HEAD...refs/remotes/origin/${branch}`);
  if (counts.status !== 0) throw new Error(`git rev-list failed: ${counts.stderr.trim()}`);
  const [ahead, behind] = counts.stdout.trim().split(/\s+/).map(Number);
  // Under --land, a cut whose own commits all landed already (an earlier kit pr --release merged
  // origin/<release> into it) is cut again; git cherry marks each commit past origin/<release> that origin/<land> has with "-".
  // A commit that never landed is landed first, so the advice never drops work.
  // A clone without origin/<release> (single-branch, CI) leaves the limit out: release-only commits then show "+",
  // and a failed git cherry counts as not landed, so both give the safe advice.
  const limit = release !== branch && git("rev-parse", "--verify", "-q", `refs/remotes/origin/${release}`).status === 0
    ? [`refs/remotes/origin/${release}`] : [];
  const cherry = land && ahead ? git("cherry", `refs/remotes/origin/${branch}`, "HEAD", ...limit) : undefined;
  const landed = !cherry || (cherry.status === 0 && cherry.stdout.split(/\r?\n/).filter(Boolean).every(line => line.startsWith("-")));
  const update = land
    ? landed ? `cut the release again from origin/${branch} (git reset --keep origin/${branch}) and rerun kit pr --release`
      : `a release carries only what landed on ${branch}; land it with kit pr first`
    : `update the checkout to origin/${branch} before going live`;
  const unlanded = land ? update : one ? `what goes live must be on ${branch}; land it with kit pr`
    : `what goes live must be on ${branch}; land it on ${landing} with kit pr, then kit pr --release`;
  // A split HEAD holds commits of its own: without --land it gets the ahead advice, which never drops them.
  if (ahead && behind) found.push({ what: `HEAD ${short} and origin/${branch} have split (${plural(ahead, "commit")} ahead, ${behind} behind)`, advice: land ? update : unlanded });
  else if (ahead) found.push({ what: `HEAD ${short} is ${plural(ahead, "commit")} ahead of origin/${branch}`, advice: unlanded });
  else if (behind) found.push({ what: `HEAD ${short} is ${plural(behind, "commit")} behind origin/${branch}`, advice: update });
  // kit pr --release (--land) reviews the release itself; a live deploy is where a landing made around it shows.
  if (!land && !ahead && !behind) {
    const deepen = (count, ms) => fetchOrigin(root, [`--deepen=${count}`, "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`], env, run, ms);
    const missing = unreviewed(root, { release, landing, env: given, git, deepen });
    if (missing) found.push(missing);
  }
  return { found, passed: `${short} is origin/${branch}, nothing unsaved`, warnings: one ? [] : outside(root, { landing, release, branch, env, git, run }) };
}

/** The PRs GitHub ties to one commit, with what reviewMissing reads. REST promises merged ones for the default branch's commits only. */
const pullsOf = `query($owner: String!, $name: String!, $oid: GitObjectID!) { repository(owner: $owner, name: $name) { object(oid: $oid) {
  ... on Commit { associatedPullRequests(first: 50) { nodes { number merged baseRefName headRefOid body } } } } } }`;

/**
 * What says the newest landing on <release> had no review, as { what, advice }, or undefined when it had one. kit pr writes its
 * review into the PR's text, so a landing without a PR, or whose PR has no such block, went around kit pr. Docs-only landings get
 * no review and are passed over, down to the newest one that changed anything else. An older landing is not looked at: its own
 * deploy was the time to stop it. An origin that is not on GitHub has no PRs to ask about.
 */
function unreviewed(root, { release, landing, env, git, deepen }) {
  const repo = kitGhRepo(root, env);
  if (!repo) return undefined;
  const seconds = waitSeconds(env);
  const { commit, cut } = newestCode(git, { deepen, seconds });
  if (cut) {
    return { what: `this clone does not hold the commit before ${git("rev-parse", "--short", cut).stdout.trim()}, and origin did not send it`,
      advice: "fetch the full history (git fetch --unshallow origin), then try again" };
  }
  if (!commit) return undefined;
  const short = git("rev-parse", "--short", commit).stdout.trim();
  // The kit's own GitHub calls stop by themselves too; a little later, so this limit is the one that speaks.
  const ghEnv = { ...kitGhEnv(env, root), KIT_GH_TIMEOUT: String(seconds + 5) }, program = kitGhCommand(ghEnv);
  const [owner, name] = repo.split("/").slice(-2);
  const asked = spawnSync(program.command, [...program.args, "api", "graphql", "-f", `query=${pullsOf}`, "-f", `owner=${owner}`, "-f", `name=${name}`, "-f", `oid=${commit}`],
    { cwd: root, env: ghEnv, encoding: "utf8", timeout: seconds * 1000, maxBuffer: 64 * 1024 * 1024 });
  let pulls;
  try { pulls = asked.status === 0 ? JSON.parse(asked.stdout).data.repository.object.associatedPullRequests.nodes : undefined; } catch { /* Not an answer. */ }
  if (!Array.isArray(pulls)) {
    const reason = kitHideUserInfo(asked.error?.code === "ETIMEDOUT" ? `no answer within ${plural(seconds, "second")}`
      : asked.error?.message || asked.stderr.trim().split(/\r?\n/).at(-1) || "its answer could not be read");
    // Trying again helps only where GitHub was slow or broken; a machine without access needs the access first.
    // GitHub also answers 403 to a machine that asked too often, which waiting does solve.
    const words = asked.stderr ?? "";
    const access = (program.rest && asked.status === ghRestNoToken) || (/\bHTTP 40[134]\b|gh auth login|Could not resolve to a Repository|not accessible by|required scopes/.test(words) && !/rate limit/i.test(words));
    return { what: `could not ask GitHub whether ${short} was reviewed (${reason})`, advice: access
      ? "give this machine GitHub access (gh auth login or GH_TOKEN), or a lead passes it with --waive" : "try again once GitHub answers" };
  }
  const landed = pulls.filter(pull => pull.merged && pull.baseRefName === release);
  const states = landed.map(pull => ({ number: pull.number, missing: reviewMissing(pull) }));
  if (states.some(state => !state.missing)) return undefined;
  const advice = landing === release ? "revert it with kit pr, then land it again through kit pr, which reviews it"
    : `land what is missing on ${landing} with kit pr, then kit pr --release, which reviews the release`;
  return states.length
    ? { what: `PR #${states[0].number} put ${short} on ${release} ${states[0].missing}`, advice }
    : { what: `${short} is on ${release} without a PR, so without a review`, advice };
}

/**
 * The newest commit on HEAD's first-parent line that changed more than docs, as { commit }; {} when there is none; { cut } names
 * the commit whose parent a shallow clone lacks and origin did not send within the time limit. What counts as docs is what the settings said before the commit, so no commit
 * can call its own code docs, and a change to those settings is never docs.
 */
function newestCode(git, { deepen, seconds }) {
  const read = (...args) => {
    const result = git(...args);
    if (result.status !== 0) throw new Error(`git ${args.find(arg => /^[a-z]+-?[a-z]+$/.test(arg))} failed: ${result.stderr.trim()}`);
    return result.stdout;
  };
  const deadline = Date.now() + seconds * 1000, has = sha => git("cat-file", "-e", `${sha}^{commit}`).status === 0;
  let sha = read("rev-parse", "HEAD").trim(), more = 1;
  for (;;) {
    // The commit itself names its parents, also the ones a shallow clone left out; git's own walks hide those.
    const parent = /^parent ([a-f0-9]+)$/m.exec(read("cat-file", "-p", sha).split("\n\n")[0])?.[1];
    if (!parent) return { commit: sha };
    if (!has(parent)) {
      // Each fetch asks for twice as much, so a long run of docs commits takes few round trips.
      const left = deadline - Date.now();
      if (left <= 0 || deepen(more, left).status !== 0 || !has(parent)) return { cut: sha };
      more *= 2;
    }
    const changes = parseChanges(read("-c", "core.quotepath=false", "diff", "--name-status", "--no-renames", parent, sha));
    if (changes.length && !onlyDocs(changes, git("show", `${parent}:${kitSettingsFile}`))) return { commit: sha };
    sha = parent;
  }
}

/** Whether every change is docs by the settings git showed. Settings that are missing or broken make nothing docs. */
function onlyDocs(changes, shown) {
  if (shown.status !== 0 || changes.some(({ path }) => path === kitSettingsFile)) return false;
  try { return classify(changes, { settings: JSON.parse(shown.stdout) }).tier === "docs"; } catch { return false; }
}

/**
 * What is wrong with the review in a merged PR's text, in words that follow "put <commit> on <branch>", or undefined when the
 * review covers what landed. kit pr starts the block with "Verdict:" only while a new head waits for its review or after that
 * review stopped the landing. A block without "Reviewed head" is from before kit pr wrote it, so its verdict alone counts.
 */
function reviewMissing(pull) {
  const block = /<!-- review-loop -->\s*([\s\S]*?)(?:<!-- \/review-loop -->|$)/.exec((pull.body ?? "").replace(/\r\n?/g, "\n"))?.[1];
  if (block === undefined) return "without a review";
  if (block.startsWith("Verdict:")) return "before its review passed";
  // No model reads a docs-tier PR, and code reached this point, so that PR's docs check says nothing about it.
  if (/^Review: Claude's review skipped \(docs tier\)/m.test(block)) return "with only a docs check";
  const head = /^Reviewed head: ([a-f0-9]{40,64})$/m.exec(block)?.[1];
  return head && head !== pull.headRefOid ? "with commits its review never saw" : undefined;
}

/**
 * The warning for commits origin/<release> holds outside origin/<land>'s history (TOOLS-325): a release that landed as copied
 * commits (a rebase or squash merge) splits the two, and the next release conflicts. Merges are left out: a release lands on
 * <release> as a merge commit, which is no split. The branch the check did not fetch is fetched too; a fetch or a git call that
 * fails leaves the warning out rather than failing the check.
 */
function outside(root, { landing, release, branch, env, git, run }) {
  const other = branch === landing ? release : landing;
  if (fetchBranch(root, other, env, run).status !== 0) return [];
  const listed = git("log", "--reverse", "--no-merges", "--format=%h %s", `refs/remotes/origin/${release}`, `^refs/remotes/origin/${landing}`);
  if (listed.status !== 0) return [];
  const commits = listed.stdout.split(/\r?\n/).filter(Boolean);
  if (!commits.length) return [];
  const named = commits.length > 5 ? `${commits.slice(0, 5).join(", ")} and ${commits.length - 5} more` : commits.join(", ");
  return [`warning: origin/${release} has ${plural(commits.length, "commit")} outside ${landing}'s history (${named}): copied by a rebase or squash merge, ` +
    `or made straight on ${release}; join them with kit pr --sync-main (where it cannot join them by itself, it names the merge to make by hand, then lands that merge)`];
}

/**
 * Fetch one branch by name (a single-branch or CI clone that does not track it still gets it), stopped after
 * KIT_RELEASE_CHECK_TIMEOUT seconds (default 120). Its stderr goes to a file, not a pipe, so an ssh or helper git
 * started cannot hold the check open after git is stopped.
 */
function fetchBranch(root, branch, env, run) {
  const seconds = waitSeconds(env);
  return { ...fetchOrigin(root, ["origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`], env, run, seconds * 1000), seconds };
}

function fetchOrigin(root, args, env, { program, before }, ms) {
  const directory = mkdtempSync(join(tmpdir(), "kit-release-check-")), log = join(directory, "fetch.err");
  const fd = openSync(log, "w");
  try {
    const run = spawnSync(program, [...before, "-C", root, "fetch", "-q", ...args], { stdio: ["ignore", "ignore", fd], timeout: Math.ceil(ms), env });
    return { status: run.status, error: run.error, stderr: readFileSync(log, "utf8") };
  } finally {
    closeSync(fd);
    rmSync(directory, { recursive: true, force: true });
  }
}

/** The time limit for each wait on origin or GitHub: KIT_RELEASE_CHECK_TIMEOUT seconds, 120 by default. */
function waitSeconds(env) {
  return Number(env.KIT_RELEASE_CHECK_TIMEOUT) > 0 ? Number(env.KIT_RELEASE_CHECK_TIMEOUT) : 120;
}
