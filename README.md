# Agent Kit

The shared kitchen every one of Lex's projects runs: one set of agent commands (`kit doctor`, `kit brief`,
`kit review`, `kit pr`, …), the guard hooks for Claude and Codex, and the kitchen rulebook. Each project keeps
only a small launcher and its own settings; the kit itself lives here, once.

## How a project uses it

- On a machine without the kit yet, fetch it once and fill the machine copy:
  `git clone --depth 1 https://github.com/techiesreviews/agent-kit ~/.cache/agent-kit && ~/.cache/agent-kit/kit update`.
- Then turn on the update timer, so every later kit merge reaches the machine within 15 minutes while you are
  logged in (a `systemd --user` timer; `loginctl enable-linger` keeps it running logged out):
  `~/.local/share/agent-kit/current/kit update --install-timer`.
- `kit init` (run once, from the machine copy: `~/.local/share/agent-kit/current/kit init`) writes the project's
  `scripts/agents/kit.json` settings, the launcher `scripts/agents/kit`, the hook launcher
  `scripts/agents/hooks/run.sh`, the hook entries in `.claude/settings.json` and `.codex/hooks.json`, and the
  line `* text=auto eol=lf` in `.gitattributes`, and a one-line `CLAUDE.md` (`@AGENTS.md`) so a direct Claude session loads `AGENTS.md`. It writes only what is missing (and updates the kit's own marked "Messages to Lex" section when the rulebook's version is higher), so it can run again: when the kit
  adds a piece later, `kit doctor` warns about it in every project set up before, `kit init` adds it, and
  `kit init --all` lands it in every project the machine lists, each through its own `kit pr`. A project keeps a
  piece out on purpose by naming it in `"init": { "skip": [...] }` in its settings (`kit init --check` prints the names).
- A project in a **private** GitHub repo lands straight on main: `"branches": { "land": "main", "release": "main", "direct": true }` in its settings, so `kit pr` opens ordinary PRs into main (the same gates as any `kit pr`: checks and review by the change's size, the second look when a model can take it; no `--release` step).
  `kit init` sets this for a new private repo (asked of `gh repo view --json visibility`; if gh cannot tell, it sets nothing and says so), and `kit init --check` prints the exact change for an existing project, whose settings it never edits.
- Every command then goes through the launcher: `scripts/agents/kit <command>`; bare `scripts/agents/kit` lists
  them, `scripts/agents/kit <command> --help` explains one. A project's own commands sit in the folder its
  settings name (`commands`).
- The launcher runs the machine copy, `${XDG_DATA_HOME:-~/.local/share}/agent-kit/current`, filled by
  `kit update` from this repo's `main`. Where there is no machine copy (GitHub Actions, a new laptop) it clones
  `main` once into `${XDG_CACHE_HOME:-~/.cache}/agent-kit`. This repo is public so that needs no token.
- To try a kit branch in a project before it lands: `KIT_HOME=~/Projects/agent-kit-<branch> scripts/agents/kit …`.

## A raw push to a live branch is stopped

- The Bash hook (`hooks/bash-guard.sh`) refuses an agent's `git push` that would reach the project's release branch
  (`branches.release` in `scripts/agents/kit.json`), however it is written (`main`, `HEAD:main`, `refs/heads/main`,
  `+main`, `--force`, `--all`, `--mirror`, a lone `:`, a deletion, `git -C`, after a `cd`, or a bare `git push`
  whose upstream is that branch), and names `kit pr` as the way through. A folder named through a variable,
  `$( … )`, `cd -`, `popd` or `--git-dir`, or a `cd` that did not take, is checked as both the session's folder and
  its project folder. Any remote counts, a fork too. `--dry-run` passes, and so does every push in a project
  without `branches.release`. The hook reads the settings only when a command pushes.
- A landing branch that goes live on every push (a site that deploys from it) is guarded by naming it as the release
  branch too: `"branches": { "land": "main", "release": "main" }`.
- A project that lands on its release branch (`land` equal to `release`, in its settings here and on the remote's branch)
  may let notes go straight to it with a notes list, `"directPush": { "paths": [globs] }` (off unless set; see
  [ADR 0009](docs/adr/0009-a-notes-list-lets-notes-skip-kit-pr.md)); in a dev/main project notes still go through `kit pr`,
  so the landing branch never lacks them. A push then passes only when every file changed anywhere in the pushed range, by
  its old and its new path (a rename counts as a delete and an add), matches a glob (git's `:(glob)` rules: `**/` is any
  number of folders), and none is a named kind of code, script or build file, whatever the list says: `.js .mjs .cjs .ts
  .mts .cts .tsx .jsx .py .sh .bash .zsh .ps1 .psm1 .bat .cmd .vbs .rb .go .rs .php .pl .lua .java .kt .swift .c .h .cc
  .cpp .cs .html .htm .vue .svelte`, anything in a `scripts/`, `automations/`, `hooks/` or `tests/` folder, any
  `kit.json`, `package.json`, `package-lock.json`, `npm-shrinkwrap.json`, `Makefile` or `Dockerfile`, any dotfile or
  dot-folder (`.github/`, `.claude/`), the file `rulebookExtras` names (it picks the builder and reviewer models), a link,
  a submodule or an executable file. Any other kind of file is kept out only by the list, so a list names the kinds it
  means (`**/*.md`, never `**`). The push must also be a lone `git push <remote> <branch>` or `<commit>:<branch>`,
  optionally after `git -C <folder>` (plain or in quotes), with only `-u`/`--set-upstream`, `-q`/`--quiet`,
  `-v`/`--verbose`, `--progress` or `--no-progress` and a trailing `2>&1` (no force, nothing else in the command), of a
  commit on top of the remote's branch. The guard asks the remote where that branch is with a dry run of the same push (no
  prompts, at most 30 seconds), so a remote it cannot reach, or one without that branch yet, means the notes are refused.
  The guard checks the commit the branch names when the command is checked; a branch moved after that, before git runs,
  is not checked again (a known limit, see the ADR). Both lists count: the checkout's list turns the check on (a project
  without one makes no network call), and the list on the remote's branch is the one the files are checked against, so a
  new or wider list lands through `kit pr` first. A list that is set but malformed is named in the refusal and by `kit
  doctor`. A checkout with grafts (`info/grafts`) is refused, and replace refs are ignored. Also refused, to be safe: a
  remote with several push addresses, a `rulebookExtras` path that is not a plain path inside the checkout, and a `git
  -C` folder written with backslashes or a drive letter (use a plain `cd` instead). A refused push says which rule
  stopped it. Chat's list:
  `["**/*.md", "youtube/**/*.json", "youtube/**/*.txt", "youtube/**/*.jpg", "youtube/**/*.png", "youtube/**/*.webp"]`.
- Only agents' shells are guarded: the hook runs in Claude and Codex sessions, so a person's own terminal, CI and the
  Native Site Editor's saves (through the GitHub API) are untouched. The kit's own pushes run inside kit commands
  (`kit pr`'s PR branch, from Node; `kit pr`'s merge goes through
  `gh`), which the hook never sees. That is the allowance for the kit's steps: a step that must push a guarded
  branch belongs in a kit command, never in a raw `git push`.
- What changes for a lead: docs and ticket commits pushed straight to the landing branch keep working where it is not
  the release branch (the Native Site Editor's `dev`). Where the two are one branch (this repo, a live site), they
  land through `kit pr` (docs tier).

## Review loop

`kit review --pr` and `kit pr` use the same format on every repository, even when GitHub cannot
report its visibility. A review comment shows whether the report was readable, a known model name
(or `unknown`) and counts. A complete report can still contain blockers. The PR's review block
gives the verdict and the exact commit for the release check. The findings table uses IDs, severity
and fixed outcomes. Follow-ups and waivers show counts. When a PR enters the queue, the waiver says `Queued`.

Kit repeats a card code in the description only when the explicit or existing PR title ends in that
code in parentheses, such as `(TOOLS-672)`. It omits the ticket text and file name. On a retry,
Kit stops before updating the description if it cannot tell where its earlier notes end.

The Tests section lists which checks ran, which were skipped and whether any spec files needed
a retry. The run folder under `.scratch/pr/` holds `local-checks.md` with commands and output details,
and `local-follow-ups.md` when there are notes. Full reviews stay under `.scratch/reviews/` in
the main checkout. Kit keeps review notes out of tracked tickets and card updates. If Orbit refuses
a queued brief's UX notes, Kit saves them in the run folder and prints the file name.

**Before the first PR using a new Kit version**, verify the actual outgoing requests with the fake
GitHub tests in `tests/kit-pr-cases.ts` and `tests/kit-review.test.ts`. Check the first create or update,
both review comments and retries. Editing an unsafe post afterward can leave it in GitHub history.
For Kit's own PR, set `KIT_HOME` to the absolute path of the tested checkout. In a consuming project
such as Draw on Screen, use that same verified version once authorized. Check `scripts/agents/kit --home`
and the Kit commit before running the project's doctor, independent review and normal landing checks.
Keep the same `KIT_HOME` for every command, including `kit go` and retries. Check the title, commit
subjects, tracked changes and human sections separately. Kit publishes these as project content.
A dry run shows the proposed opening text only. Neither `--no-merge` nor `review --pr` is a preview.

When a change needs a fresh review, `kit pr` checks machine resources before running project tests (CPU load,
available memory, memory pressure, shared Kit memory, free storage and inodes on ubulex or a Linux machine with Kit's
job slice; storage on every other machine). It reads them again before each review. If only CPU load or
memory pressure is high by then, its own tests may be the cause, so it waits 90 seconds and reads once more. Busy or unknown resources defer visibly to GM without starting a review, consuming a count, spinning,
skipping a check to land, or granting a waiver. A saved review that covers unchanged work needs no new review.
The second look keeps its fallback models only for real provider unavailability.

Reviews have no fixed round, project, weekly or per-PR count ceilings (TOOLS-682). Every blocker (P0, P1) and
should (P2) blocks on every round on both Claude's review and the second look, and a review that returns only
nits ends the loop. Round 2 and later review only the code changed since the last review and the open finding ids
(`R1-1`, …), each marked resolved or still open; `kit pr` puts the line "Reviewed with review-loop: N rounds with
<model>. Verdict: approved" and a findings ledger in the PR. The rule's one source is the "Review loop" section of
`docs/kitchen.md`; briefs carry it and `kit init` points projects at it. Its last step is a retro: a finding that
came back becomes a check the kit runs every time, listed in `docs/repeat-findings.md`.

The PR's review block says "Verdict: pending" while a new head (after a "behind" rebase) is reviewed and "not approved" when that review stops the landing or does not finish; a review with only nits is reused after a rebase with the same patch; the ledger lists the second look's findings as SL-<n> rows. A second look that no provider could take appears as "Second look: skipped." with the reason in the local log; one that ran is named there in plain words, such as "Second look by gpt-6.1-sol (GPT through Codex).". A look that read another commit than the pushed one (a commit made in the worktree while kit pr ran) stops the landing; the next run pushes and reviews that commit (TOOLS-662).

After a merge from the base, the "changes since the last review" file lists only the branch's own commits (merges left out, so a conflict fixed inside a merge commit is not in it). A lead who lands a builder's branch answers the builder's rounds, so the PR line counts them and names every model the rounds used.

A lead may give `--waive` more than once: ids count in any of the reasons, and counts add up (once any reason names an id, the counts are not read). Nor does anything hand a helper's declined findings to the next review any more (`kit fix` set `ASE_REVIEW_DECLINED` and saved them; `kit review` no longer reads it, TOOLS-293): a decline goes, with its reason, in the helper's private report, and the lead waives it by id.

Kit also saves full follow-ups in a local `--ticket` brief outside the repository or ignored by Git.
It makes no commit for that brief.

Known limits (waived follow-ups): a review that leaves an id out is rejected as incomplete: run `kit review` again by hand. The fix brief points at the newest complete review.

The OpenCode second look reads only: it may read, search and list files, nothing else. The kit works with OpenCode 1 and 2 (before each OpenCode review it reads `opencode run --help` to tell them apart, usually well under a second, about 30 seconds at most if the CLI hangs; it stops in plain words when the help names neither). OpenCode 2 has no switch to turn plugins off, so there the kit turns the branch's own OpenCode settings off and gives each review an empty settings folder of its own, and drops a settings file or folder named in `OPENCODE_CONFIG` or `OPENCODE_CONFIG_DIR`: no plugin from the branch under review or from `~/.config/opencode` loads, and the machine's OpenCode settings (default model, global instructions) do not apply to the review either.

## Browser runs

For projects with browser tests, `kit pr` runs the main review after the other local checks and before
the browser tests. A blocking finding stops the run before the push. Once the tests pass, the kit posts
the review outcome and counts on the PR and runs the second look. If the commit changes during testing, run `kit pr` again.
After a rebase, a clean review or one with only nits can carry over if the same paths changed and each
file matches the review in both versions, before and after the edit. File modes and spaces count.
If an upstream commit changed another line of a file you edited, the kit reviews it again.

`kit specs` and `kit shots` share the browser lock with `kit pr`. Help and `kit specs --list` stay free.
Run `kit pr` directly. On Linux, Kit stops if a parent holds the browser lock through `flock`.
Otherwise the parent would wait for Kit while Kit waits for the parent to let go.
`kit ux` holds the lock while it takes screenshots and releases it before review.
`kit unit` and `kit pr` check test files for common Chrome and Playwright calls.
Inside a Linux PR check, a nested Kit command asks the parent to hold the lock over a private
connection. Closing the connection hands the browser to the next waiter. The check still has
read-only access to the lock file. If the parent disappears, the browser step stops.

`kit go` and `kit bg` recognise a direct call to the project's `specs` or `shots` script in its commands
folder. For a standalone suite, use `kit go photos --browser -- npm run test:e2e`. The job waits
its turn and releases the lock on exit. `kit bg --list` shows the owner and local start time.
For other scripts the log says that the job has no browser lock. In a script that also builds or
reviews, call `kit specs` or `kit shots` at the browser step. Each call takes the lock for that step
and reuses it for nested calls. A browser started outside kit or hidden in an unrecognised helper
can still overlap another run. These locks need `flock` and do not apply on Windows.

`kit pr` runs one browser step at a time per machine. A waiting job shows who holds the lock and since when. A
failed spec file the change did not touch is rerun once alone. If it passes, the local `RESULT:` line and
`flaky.jsonl` name the file. The PR shows the retry count. A file the change touched must pass in the full run,
and a run that did not report every file it ran is never forgiven. The settings' `timing` spec files run after the
rest, each alone; with a `timing` list the selection is listed first, and a change that selects nothing takes no lock.
By default, the quiet lock makes new jobs wait during a timing test or retry. Jobs already running carry on.
You can still use `go <job>` to check a job, `bg --list`, `bg --stop`, `wait`, `version`, `rulebook` and help.
If `flock` is missing, `kit doctor` warns you and runs go unlocked.
The project's specs command reports its selection to `kit pr` with `--list`. It prints
one `<file> [<groups>] …` line per selected file, or ends `RESULT: ok specs none affected` (or `0 selected`); a run
prints `✓ <file> (…)` or `✗ <file>: <test> — <error>` per file and ends `RESULT: fail specs N of M failed` when any
failed. The weekly `kit sweep` bundle names a file flaky 3 or more times in 7 days.

A project whose `kit specs` opens no browser sets `"specs": { "browser": false }` in `scripts/agents/kit.json`. Its full
run then neither waits for another project's browser run nor holds one up. A `timing` file and a lone rerun still take
their turn, one at a time per machine.

### Optional job queue on Linux

The queue is off by default. It needs Linux, `flock`, and readable memory and load counters.
To try it for one user, create an empty `queue.enabled` in
`${XDG_STATE_HOME:-$HOME/.local/state}/agent-kit`. Wait for jobs to finish before changing the setting.
All projects that use that state folder share a queue. `kit bg --list` shows each job, who started it,
when it started or began waiting, and why it waits. A job also logs each change in the reason.

Run a build or a suite with `kit go`. Add `--browser` for a standalone browser suite. For a measurement,
use `kit go speed --quiet -- <command>`. Add both flags if the measurement needs a browser.
Kit waits for other heavy jobs to finish before starting a quiet run, including a timing test in
`kit pr`. The time allowed by `--max` starts when Kit admits the job. A nested Kit command shares
its parent's place until both finish. Nested jobs that share a parent take turns. If a shell
starts a larger suite, Kit checks for room before the suite starts. A foreground command keeps
its place and waits for every process in its group to exit so that Stop can still reach them.
To stop all the tests in a queued unit run, use Ctrl-C in the foreground or `kit bg --stop`
for a background job. Stopping only the inner `kit unit` process can leave tests running.
A server left running in that group will keep the command open. A program that starts a separate session outside Kit
leaves that group. To keep the browser reserved after a suite crashes, Kit checks for
surviving tests in the same group that inherited the suite's environment marker.
It cannot identify tests that clear the marker or hide their environment. Queued
foreground commands keep standard input but have no controlling terminal. A program that needs to open `/dev/tty` for a password or PIN may fail.
Direct calls to `kit pr`, `kit unit`, `kit specs`, `kit shots`,
`kit ux`, `kit build`, `kit test`, `kit e2e` and `kit check` join the queue too. A standalone
`kit review` reserves space or asks GM to retry. Its usual checks still run before each review.
Other jobs wait and check again. If Kit cannot read the counters three times in a row, the job
stops and the log names the missing reading.

Kit cannot schedule programs started outside Kit, unrecognised project commands run directly,
or jobs under another user or state folder. For background jobs, Kit asks systemd to put each job in its own scope
under `app-kitjobs.slice`. Kit samples their anonymous memory every 100 ms. Short spikes can
fall between samples. Kit uses the last successful background run's peak for the next run.
For `kit pr`, it keeps the highest peak because different changes need different checks.
Foreground commands use these estimates but do not save new ones.
Kit keeps estimates for the 1,024 most recently measured commands, plus every job that
reached the memory limit. It uses the defaults below for missing readings and old peaks
that include file cache.
A peak at the 10 GiB limit stops the next run. After reducing the job's memory use, stop
Kit jobs and delete only the entry named in the message. Kit will measure the next run.

Only one job can use a worktree, land on a given branch or run a browser suite at a time.
A ready release goes first. It freezes its project's landing branch and reserves the browser for its checks.
Kit starts work only if at least 8 GiB will stay available and Kit jobs will use less than 10 GiB of
anonymous memory. It allows for each job's measured peak, or 6 GiB for a full suite or landing and
3 GiB for a smaller job. Kit also assumes 3 GiB for a command it does not recognise as a suite.
Kit looks for the oldest ordinary job that will fit once running jobs finish. After it has
waited two minutes, newer ordinary jobs can start only if they leave it enough room and
do not take its folder, branch or browser. Releases and quiet measurements still go first. The one-minute load must be below 12 and memory pressure (`some avg60`) below 1.
Below 5 GiB available or above 5 for `full avg60`, Kit pauses starts and names the newest job.
The queue never stops a running job. The usual memory and time limits still apply.

## Unit runs

`kit unit` and `kit pr` run unit test files on half the cores this run may use, so other work keeps going;
`ASE_UNIT_CONCURRENCY` sets another number, and a `--test-concurrency` in `unit.run` wins over both. With
`"unit": { "local": "affected" }` in `scripts/agents/kit.json`, a full-tier `kit pr` runs only the unit files the change
reaches when the repo has a pull request workflow, which must run them all; a shared file, `--full` and a release still
run every file here. Any other value is a settings mistake: `kit pr` stops on it at the start, and `kit doctor` names it.

## Messages to Lex

One short rule for every message to Lex (question or what he must do first, numbered choices, a recommendation, short
full sentences, under 120 words, no internal process): the "Messages to Lex" section of `docs/kitchen.md` is its only text. `kit rulebook` prints it,
every `kit brief` carries it, and `kit init` copies it into a project's `AGENTS.md` between markers. A later change
to the rule reaches those copies the same way: the rule carries a version (`v2` in its start marker, raised with
every text change); `kit doctor` and `kit init --check` report a marked section with a lower version as outdated (not missing), and `kit init`
updates it in place. A machine with an older kit never undoes a newer copy. A project whose "Messages to Lex" heading has no
markers keeps its own words. A project set up before the rule gets the section like any new piece: `kit doctor`
warns, `kit init` (in the project) or `kit init --all` (every listed project, each through its own `kit pr`) adds it.

## Spending API credit on the kit's own Claude calls (opt-in, off by default)

- **Turn on:** put your API key alone on one line in a file, run `chmod 600` on it, and start the kit with `KIT_API_KEY_FILE=<that file>` in the environment (optional: `KIT_API_CONFIG_DIR`, default `~/.claude-api`).
- **What it covers:** the kit's headless Claude calls (`kit review`, `kit ux`). Interactive sessions are not touched; Anthropic's credit does not cover them.
- **Jobs systemd starts for you** do not see your shell's variables: run `systemctl --user import-environment KIT_API_KEY_FILE KIT_API_CONFIG_DIR` first (leave out the second if you use the default), or export them in the shell that starts the kit; to turn the route off for those jobs, run `systemctl --user unset-environment KIT_API_KEY_FILE KIT_API_CONFIG_DIR` as well.
- **Turn off:** unset `KIT_API_KEY_FILE`. The kit then uses the subscription as before.
- **Safety:** only the child process that runs `claude` passes the key on (the kit itself reads the key file's first line just to see it is not blank, and never keeps, prints or logs it, or puts it on a command line), and Claude Code is told to keep it out of everything else it starts (`CLAUDE_CODE_SUBPROCESS_ENV_SCRUB`): the shell commands a builder runs, hooks from settings or plugins, nested kit calls. The flag is on for every call except one kind: a call with a tool list of plain readers only (`Read`, `Grep`, `Glob`) that starts no hooks (`--bare`, or `--setting-sources` with an empty value) and no other program (`--strict-mcp-config` with no MCP servers, no `--plugin-dir`, `--plugin-url`, `--settings` or `--agents`), such as a review, because the flag makes claude leave empty `.env`, `.npmrc`, `yarn.lock` files in the folder it runs in. A call with no tools, an empty list, a list over several lines with anything else in it, or a `--tools`, `--bare`, `--setting-sources`, `--strict-mcp-config` or `--mcp-config` that is not an option of the call (the value of another option, or after `--`) keeps the flag on. A machine with managed (admin-installed) settings (a `managed-settings.json`, a `managed-mcp.json`, or a filled `managed-settings.d/` folder, in `/etc/claude-code`, or in `/Library/Application Support/ClaudeCode` on macOS) keeps the flag on for every call, because those settings can hold hooks that neither `--bare` nor an empty `--setting-sources` is known to switch off, and MCP servers that `--strict-mcp-config` is not known to keep out. The key file and the config folder must be absolute paths, the key file with mode 600; otherwise the call stops with a plain message. What this does not stop: a process of yours with the same user name can still read the Claude process's own environment, since Claude has to hold the key to use it.
- **Limits:** the API config folder starts empty, so skills and settings from `~/.claude` are not used on the route (link them in if you want them); a saved session does not resume across switching the route on or off (start a fresh run); a run killed before it printed its cost counts as unknown, and doctor says so.
- **Known limits (follow-ups):** the spend total misses a run whose runner was killed outright (no line is written); `kit doctor` shows the total only while the route is on and healthy; a config folder that exists but cannot be written gets the CLI's own error, not a plain refusal; a Claude started from a builder's shell on the route cannot sign in to the subscription (its `CLAUDE_CONFIG_DIR` still points at the API folder).
- **Check it:** `kit doctor` says whether the route is on or off, the key file's mode, and the total spent; every run adds a line (time, command, model, tokens, cost) to `~/.local/state/agent-kit/api-spend.log`.

### Cut and merged commands (TOOLS-235, releases 1 and 2)

Lex approved the kit trim on 2026-11-14. Its first release cut three commands and merged three, so `kit --help` lists
22 shared commands instead of 28. Each old name still answers, with one plain line saying where its job went and a
`RESULT: fail <name> cut|retired|moved` line (exit 2):

- `kit ask` (retired 2026-11-13: its API credit ran out): write with a subscription helper, a T3 `delegate_task` to
  Sonnet or Opus.
- `kit status`: `kit ticket list` shows the cards, T3 the linked pull requests and their checks; the weekly
  `kit sweep` bundle lists spec files `kit pr` forgave as flaky 3 or more times in 7 days.
- `kit feedback`: Lex's corrections go to the chat memory, which the weekly learning reads. Old feedback logs are still
  read.
- `kit learn` is now `kit sweep --learn` (same `--since` and `--project`; its code is `learn.mjs`).
- `kit card` was merged into the session-start hook, which shows the card; `node "$(kit --home)/context-card.mjs"`
  prints it.
- The UX confidence ladder was dropped from the rulebook, but `kit score --html` still draws its section until the build
  page itself is decided after 30 Nov (the trim plan); it no longer moves, since nothing writes feedback logs now.
- Release 2 (2026-11-15) cut the old factory, so `kit --help` lists 18 shared commands:
  - `kit slice`: a build runs as a T3 helper thread (`delegate_task` with `isolation: "worktree"`) with
    `kit brief <KEY>` as its task; the helper builds, proves each Done when item and lands with `kit pr`.
  - `kit fix`: the helper fixes its own review findings in its own thread and runs `kit pr` again;
    `kit brief <KEY> --stage fix` writes a new helper's brief.
  - `kit next`: the Board drive schedule picks the next cards; `kit ticket list` shows them. A ticket in a `group:`
    is briefed one at a time, or the whole group as one `kit brief --task`.
  - `kit heartbeat`: the Board drive schedule (a T3 `schedule_task` every 2 hours) checks the helper threads.
  - `kit pr` on a merge queue leaves the card open and says to close it once the PR lands, with the brief’s UX notes on
    the card at once. Review notes stay local.
- `kit version` stays as an inside helper: `kit doctor` shows the kit's commit and age, and the doctor's kit home check
  still runs it. A file in `kit.d/` whose header says `# kit-inside: <summary>` runs by name and stays out of the list.

## Generated briefs, long jobs that wait

- `kit brief <ticket> [--stage build|review|second-look|fix] [--note "<text>"]` prints the whole brief for a
  delegated child from the ticket, the project's settings and the rules: owner, worktree setup, pins, commands and
  evidence, the house rules, the wait rule, the skills for the ticket's files (the skills map, `skills.json`), the
  talk style (plain English; very short English with `KIT_TALK_STYLE=en`) and the report's last line. A build brief also carries the grill and prototype step and
  asks for proof of each "Done when" item in the private report. Only the results go in the PR.
  It ends with a marker line, `kit-brief: <kit version> <ticket> <stage>`.
  A lead passes it to `delegate_task`; a rule changes once, here. The ticket may be an Orbit card key in any project; in
  one that keeps ticket files the kit neither claims nor closes the card, so the build brief has the builder ask the lead
  to close it after the merge.
  A job with no ticket file or card uses `kit brief --task "<title>" --owner <id> --note "<the task>"`.
- `kit go <job> -- <command>` starts a long job (a long `kit pr`, specs, a build) with `kit bg`, in its own user
  systemd scope, and waits in the foreground for at most 9 minutes per call. The scope stops a job that uses more than
  14G of memory, without swap; set `KIT_BG_MEMORY_MAX` (such as `16G`, or `off`) for a bigger job. While the job runs it ends with
  `RUNNING: <job> (…). Run again: scripts/agents/kit go <job>` and exit 75; once the job ends it prints the job's
  RESULT line and exits with the job's code (1 for a job's own 75, or for a job whose RESULT line says fail
  although it exited 0).
- `kit share -- <command>` shows the worktree's app on a temporary private Cloudflare link, so Lex can try a branch
  before it merges. `{port}` in the command and `PORT` in its environment name the port to listen on. A project can set
  `"share": { "run": "npm run dev", "port": 5178 }` in `scripts/agents/kit.json` and then needs only `kit share`;
  `kit share --port N` shares an app that already runs. The link holds a random key (other visitors get a 404) and
  search engines are told to stay out. It closes on `kit share --stop`, when the app or the tunnel ends, when the
  worktree is removed, or after `--max` (4 hours unless set, 24 at most). It needs `cloudflared` on `PATH`.
- `kit bg` and `kit go` take one lock per job name while they start or stop it. Linux and macOS use `flock`.
  Windows has no `flock`, so there the lock is a file, `<worktree>/.scratch/kit-jobs/.<name>.lock`, made in one
  step with the create-only flag and holding `<pid> <token>`. A second start or stop of the same name is refused
  at once with `bg <name> is busy; retry after its current operation` (the lock is never waited for). The file is
  removed when the command ends; the file of a process that died, or one older than five minutes (a reused pid), is
  taken over, one taker at a time (under a `.<name>.lock.recover` guard file), so a killed launcher never blocks a
  name. `KIT_BG_LOCK=file` or `flock` picks the lock by hand (tests).
- On Windows (no `setsid`, process groups, `/proc` or systemd) `kit bg` starts the job as a hidden, detached
  process tree: the wrapper is spawned with `detached` and `windowsHide`, gets the same launch handoff on fd 3, and
  ends with the session (the start prints the same note as a machine without a user systemd). A process is alive by
  `process.kill(pid, 0)`; its parent and start time come from one `Get-CimInstance Win32_Process` call (the start as
  a file time, never mixed with `Get-Process`), and the job's identity record is `{ "pid", "started" }` as JSON. The
  job is the process tree below its pinned processes (the wrapper, its command process, and the command itself, kept
  in a `work` record; Node ends a process's non-detached children with it on Windows, so the work ends with its
  command process unless it broke away from Node's job object, and the inner processes stay attached so they keep a
  hidden console and a console program they start opens no window), walked by parent pid in one process list; a child counts only when it started at or after its
  parent, since Windows reuses pids and never re-parents, and a process whose parent has ended (and is not pinned) is
  no longer followed (as with `taskkill /T`); the hidden `conhost.exe` each console process gets is not counted.
  `--max` is a timer in the wrapper that holds until the job's whole tree has ended. An exit record keeps any 32-bit
  Windows exit code; `kit go` gives 1 for one above 255 (a shell keeps only its low 8 bits). The time limit and the
  command's pin read the process list too: a limit that meets an unreadable list looks again a second later, and a
  command that cannot be pinned runs on unpinned, with a line in its log. `kit bg --stop` ends the whole tree at
  once with `taskkill /PID <pid> /T /F` (Windows has no graceful stop) and records `ended` and exit 143 itself; only
  the top of the tree goes to taskkill (the wrapper, or what is left below it when it died). A process list that
  cannot be read fails the command (`kit bg --list` shows the job as `unknown (…)`), never reads as an ended job;
  only when it keeps failing while a job that has finished waits for its leftover processes does the job give up
  after ten tries and record its own exit status, and its log says so.
  `kit go` looks once a second there (a process list takes about 0.4s). `KIT_BG_PLATFORM=win32` picks the Windows way
  by hand (tests, with fake `powershell.exe`, `taskkill`, `bash.exe` and `cmd.exe`). A job's command is started
  without a shell, as on Linux, unless it is a `.cmd`, `.bat` or shell script: Windows starts only a program itself
  (an `.exe` or `.com`; Node refuses a `.cmd` or `.bat` without a shell), so its first word is looked up as Windows
  does (a word with a folder in the job's folder; a bare name in the job's folder, then on `PATH`, a `PATH` folder in
  quotes (which may hold a `;`) without them, a relative one taken from the job's folder, as Node looks): a bare name
  first as `.com`, `.exe`, `.bat` or `.cmd` in each of those folders, then as the name itself; a name that already has
  an extension (`job.sh`) in each folder in turn, first exactly as written, then with `.com`, `.exe`, `.bat` or `.cmd`
  added. A `.cmd` or `.bat` runs through `cmd.exe /d /s /c` (`ComSpec`, else `System32\cmd.exe` in the Windows
  folder), each argument quoted and every cmd special character escaped with `^` (cross-spawn's way), so each argument
  stays in its quotes when the batch file reads it again (`%1`, or `%*` handed on); an argument with a `"` of its own,
  which would end those quotes early, one that ends with a backslash, which the batch file and a program it calls
  cannot both read as given, or one with a line break, is refused, and so is a `.cmd` or `.bat` job whose folder is a
  network share (`\\server\share`), where cmd.exe cannot work. Any other file that is not a program and is a shell
  script (one with a `#!` line, such as `scripts/agents/kit`, or one without whose name has no extension or ends in
  `.sh` or `.bash`) runs through Git Bash's `bash.exe`: on `PATH`, else beside the `git.exe` on `PATH`, else under
  `ProgramW6432`, `ProgramFiles`, `ProgramFiles(x86)` or `LOCALAPPDATA\Programs` in `Git\bin`, never WSL's `bash.exe`
  in the Windows folder or `WindowsApps`. Git Bash would glob bare words of a command line and take `'` as a quote, so
  the words reach it in `KIT_BG_ARGC` and `KIT_BG_ARG_<n>`, which a fixed script reads and clears before it runs them
  (by `exec` for a file with a `#!` line, which Git Bash follows; as a bash script for one without); as in any Git
  Bash, a program it starts that is not Git Bash's own gets path-like words in Windows form. Without Git Bash such a
  job does not start: `kit bg` fails with a plain message and records nothing. A file without a `#!` line and with
  another extension (`.ps1`, `.py`, `.js`) is refused, to be started through its own program, and a Windows program
  with no extension at all is refused too (Node adds `.com` or `.exe` to such a name). A program, or a word not found,
  starts as given, as before.
- A machine without `gh` (LexTop's Windows) still runs `kit pr`, `kit review --pr` and `kit wait ci`: when `PATH` has
  no `gh` (on Windows no `gh.exe` or `gh.com`), or with `KIT_GH=rest`, the kit does the few gh commands it uses
  itself through GitHub's API (`gh-rest.mjs`; `KIT_GH_API` points it elsewhere, for tests;
  `KIT_GH_TIMEOUT` limits each request, in seconds, 60 by default). Its token is `GH_TOKEN` or `GITHUB_TOKEN` (`GH_ENTERPRISE_TOKEN` or `GITHUB_ENTERPRISE_TOKEN` off github.com), else the one git's credential
  helper keeps for the host (`git credential fill`, never asking). The token goes only to those calls and is never
  printed or written down. With no token at all, `kit pr` still pushes the branch, prints the PR's title and body and
  ends with `RESULT: fail pushed <branch> <sha>; PR not opened (…): open it at <compare link>, or set GH_TOKEN and run
  kit pr again`; a release or sync stops before it pushes, since it needs GitHub to land. `kit review --pr` keeps its
  review and says `review: not posted on PR #<n>: …`. On Windows `kit wait pid` asks Windows whether the process is
  still there. It takes the pid Git Bash shows, while that process runs, or the Windows pid; a number that is both
  counts as the Git Bash one. `kit wait output` ends on the quiet period alone, since nothing lists which process
  holds the file; neither needs `sleep`. Linux works as before.
- Two hooks back this up. `brief-guard` (Claude `PreToolUse` on `mcp__t3-code__delegate_task` and `Agent|Task`)
  refuses a brief without the marker. A research task (`role: "research"`) and the read-only agent types (Explore,
  Plan, web-fetch, claude-code-guide) pass as they are; review-only and question tasks start with
  `kit-brief: none (<reason>)`. `stop-guard` (Claude and Codex
  `Stop`) refuses to end a turn while a `kit go` job of the worktree, or a `kit-*` systemd unit working in it, still
  runs; it lets the turn end for a job past its time limit, after six refusals in a row, or with
  `KIT_ALLOW_STOP=1`.
- `status-nudge` is a third, opt-in hook: `kit init` never writes it. A project turns it on by adding
  `scripts/agents/hooks/run.sh status-nudge` under Claude `UserPromptSubmit` in its own `.claude/settings.json`. For a
  prompt that is a finished helper's result (first line `Delegated task <id> (<title>) [completed|failed|interrupted]`)
  it adds context asking the lead to say first anything Lex must answer or do, and to end its reply with the
  two-line status (Done; then Running and Next). It only adds context: it never blocks, never loops, and stays
  silent for every other prompt. `node status-nudge-check.mjs <transcript.jsonl>` (run it by the kit's folder,
  `kit --home`) lists the replies after a finished helper that lack the status, for the weekly learning review; it
  ends with one RESULT line of counts.

## Tickets are moving to Orbit (in stages)

- Tickets are moving from markdown files to Orbit cards, one project at a time. Stage 1 is here: the Orbit client and
  `kit ticket` (`kit ticket --help`): create, get, list, update, dates, repeat, note, comment, sub-tasks, members, next-lex and
  clear-next-lex, trash, setup. `--assignee NAME|ID|none` on create and update assigns by member name; `next-lex` also assigns the member called Lex and `clear-next-lex` takes only him off. It reaches every board the token covers, from any project folder or with `--project`.
- Each command that asks Orbit for its boards (`kit ticket list --project all` or `--project KEY`) saves their keys in
  `~/.local/state/agent-kit/orbit-boards.json`, so Kit knows a card when a branch or PR names one. A card of another
  project's board counts in capitals only (CHAT-2, not chat-2). A project's own board, read in any case, is its `orbit.project`
  setting, else the board with the same name as its main folder.
- A project's `scripts/agents/kit.json` says which store it uses: `"tickets": "files"` (the default) or `"orbit"`, and
  `"orbit": { "project": "TOOLS", "parent": "TOOLS-10" }` names its board and the card new tickets go under (parent is
  optional). Stage 2: with `"orbit"`, `kit brief`, `kit pr` and `kit init --issues` read and
  write cards through `ticket-store.mjs` and `ticket-cards.mjs` instead of ticket files. Stage 3 moves a project's
  ticket files to cards (below); removing the file store from the kit comes last, once every project has moved.
- On Orbit: a lead's `kit brief <KEY>` claims the card (below); when the PR lands, `kit pr` sets the card to Done
  and adds a dated comment naming the PR and merge SHA; when that write fails the merge still counts and the RESULT line says so.
  `kit init --issues` makes a card per open GitHub Issue in
  the project and parent (its "GitHub Issue:" line holds the link and number), then closes each Issue with a comment
  naming its card; a rerun finds the cards it made, and an Issue whose text holds a secret stays open.
- The rules are built in: reads work for anyone; writes need `ORBIT_ROLE=lead`, read the latest version first and retry
  once on a version conflict. A move to a Publish status or a tick on "Scheduled in Radaar" needs `--lex-said "<his exact
  words>"`; so does `trash`, which only moves a card to Orbit's trash (the kit has no permanent delete). A date needs a
  `--source`, written on the card's "Planned dates" line; a plain date is a whole day in Europe/Amsterdam. `--dry-run`
  on every write prints the exact change and sends nothing. Each write adds one line (time, card, fields, who) to
  `~/.local/state/fleet/orbit.log`.
- Secrets live in `~/.config/fleet/orbit.json`: mode 600, outside every git work tree, refused otherwise, never printed
  or logged. `kit ticket setup` makes it, with a hidden prompt for the token or `--from-file <path>` (read, then
  deleted); `--from-mcp-config [file]` copies the Cloudflare pass from the MCP settings (default `~/.claude.json`) only
  after a yes. `kit ticket setup --help` gives the steps.
- Only leads write, so an agent the kit starts never inherits `ORBIT_ROLE` (`agent-run.mjs`): a lead sets it in
  its own shell for its own `kit ticket` calls.
- `kit doc` (`kit doc --help`, TOOLS-633): Orbit Docs pages. `list [--project ID]` (Orbit's project id), `get ID`, `create --title T
  [--markdown-file F|-] [--icon I] [--parent ID | --private]`, `update ID [--title] [--markdown-file] [--icon|--clear-icon]`
  and `upload ID FILE` (prints the file's url and a ready `![alt](url)` line, or a plain link for a file that is not an image). Same rules as `kit ticket`: writes need
  `ORBIT_ROLE=lead`, every write takes `--dry-run`, update sends the version it read and retries once (never over a field someone else changed), text that holds a
  secret is refused and each write is logged. It has no delete of any kind. `docs/public-api.md` lists the routes.
- **The key lock** (`key-guard.mjs`, TOOLS-285, Lex 2026-11-15): an agent the kit starts through `agent-run.mjs` (a
  `kit go` build, a `kit review` or `kit ux` reviewer, a second look) cannot read the machine's key files:
  `~/.config/fleet` (the Orbit secrets), `~/.config/gh`, the Cloudflare/wrangler folders, `~/.ssh`, `~/.netrc`, `~/.npmrc`,
  cloud and registry logins (the list is `homeKeyPaths` in `key-guard.mjs`: AWS, Azure, gcloud, kube, Docker, Podman,
  rclone, cargo, RubyGems, Kaggle, DigitalOcean, Fly, Netlify, Vercel, Hugging Face; a store that is not on it goes in
  `KIT_KEY_PATHS`), `~/.claude.json` (it holds MCP Authorization headers), `~/.Xauthority`, the API route's key file, the
  other CLIs' logins, Claude's `settings.json` for the other CLIs (it can hold a token), a git config with a token in a
  URL and a shell start-up file that sets a token (quoted, `+=` and default forms too: `export "GH_TOKEN=…"`,
  `GH_TOKEN+=…`, `${GH_TOKEN:=…}`; with the files they pull in, however long the chain: a shell file's relative
  `source ./x.env` is read from the folders a shell runs in, HOME, the worktree and the lead's folder), folders and
  files that variables name (`GH_CONFIG_DIR`, `KUBECONFIG`, `GNUPGHOME` …), what links
  inside those folders point to (a link to a folder holding HOME or the worktree, or to a system folder, stops the run:
  the lock cannot hide it; so do a key folder that cannot be listed and key folders too large to search, over 200000
  entries), the SSH agent and session-bus sockets where their variables point, and the desktop's runtime folder
  (keyring, session bus, agent sockets); a relative name counts from both the worktree and the lead's folder.
  `KIT_KEY_PATHS` adds more (full paths, separated by the system's path separator; an entry that is not a full path is
  not locked, and the run's log and `kit doctor` say so). Claude, Grok and OpenCode run inside bubblewrap (`bwrap`, which
  exists on Linux only; Grok's own sandbox cannot start inside
  it, so Grok runs with `--sandbox off` there and the lock itself is read-only for a Grok review, but its own state
  folder and the temp folders); Codex, whose own
  sandbox cannot start inside another, gets a permissions profile with the same paths unreadable. Variables holding tokens, passwords, agent
  sockets and the display are dropped; each CLI keeps only its own sign-in. Known limits: a CLI's own login stays
  readable to it (Claude's `~/.claude/.credentials.json`, Grok's `~/.grok/auth.json`, OpenCode's data folder, whose
  `opencode.db` holds every provider key saved there; Codex hides its own), loopback
  services and abstract sockets stay reachable, the repository's own Git config stays readable (git needs it; keep
  tokens out of remote URLs), proxy variables (`HTTPS_PROXY` …) are kept with any password in them
  (the CLI needs them to reach its service), and a helper thread T3 starts (`delegate_task`) is not started by the kit
  and is outside the lock. At start-up the lock tries, from inside bubblewrap, to read through `/proc` (where that works,
  as with a setuid bwrap, it refuses to run) and to reach the X display without its cookie: a display that lets the user
  in by name (some desktops set `xhost +si:localuser` at every start) stays reachable, which `kit doctor` and the run's
  log say as a warning while the lock stays on. A build on the API route is refused under the lock (its Claude sandbox cannot start inside it).
  `ASE_KEY_GUARD=off` runs without the lock and writes a warning in the run's log.
- **Where the key lock is off** (TOOLS-285 fix round, the lead's decision of 2026-11-16: Lex's Windows laptop must keep
  working). Bubblewrap exists on Linux only. On a system without it (macOS, Windows) the kit's Claude, Grok and OpenCode
  runs start unwrapped and can read the key files, and say so in one line, in the run's log and in `kit doctor`:
  `key lock: off on this machine (no bubblewrap); builders can read key files (token variables are still dropped, and
  Codex keeps its own profile)`. Those two parts need no bubblewrap, so they stay. `ASE_KEY_GUARD=on` stops such a run
  instead (for a machine that must never run unwrapped). On Linux nothing changed: a missing bubblewrap stops the kit's
  Claude, Grok and OpenCode runs with its install step (`apt install bubblewrap`; WSL counts as Linux), and so does one
  that is installed but cannot start (the system blocks it, the `/proc` check fails). `kit doctor`'s `key lock:` line
  searches the key folders as a run in that worktree would, so it says "on" only where a run would really start: a
  key folder that cannot be listed, is too large or links to a folder the lock cannot hide shows there first.
- **Write fence (TOOLS-397).** A locked build and `kit pr`'s locked checks see the disk read-only, with writes only to
  their worktree, Git common folder and private run state. Home setup files, including `.gitconfig`, `.bashrc`,
  `.profile`, `.local/bin`, `.config/systemd/user` and `.ssh`, stay read-only or hidden. CLI state and caches use private
  folders rather than writable home folders. This uses the same bubblewrap mount boundary as the clean room in
  `git-safety.mjs`, facing the other way: the build keeps its work and loses write access to the rest of the machine;
  git's ssh keeps the keys and loses access to the build. No string filter decides where a write may go. The kernel
  also refuses writes through a worktree link into HOME. Codex keeps its own profile, with only the run's private
  folder writable rather than all of `/tmp`, on every platform Codex supports. Claude's build state starts with copies of its own login and settings;
  `CLAUDE.md`, `output-styles`, skills and other resources are read-only links. A locked build refuses a `CLAUDE_CONFIG_DIR`
  (or a linked login or settings file) that leads into the worktree or Git folder; move `CLAUDE_CONFIG_DIR` outside them. A build's artifact folder holds a `cli-state` link to its private
  state folder under `${XDG_STATE_HOME:-~/.local/state}/agent-kit/fence/`, so a resume keeps its session across reboots.
  The path to `cli-state` must have no links inside the worktree, Git folder or other writable roots; fresh starts and
  resumes through such a link are refused.
  The parent fence folder is masked and read-only inside locked runs, and each session has an owner record tied to its
  `cli-state` path and worktree, so sibling sessions and their login copies stay hidden from other builds, reviews and
  checks, another build cannot claim a session, and a build cannot rename its own state root. That folder may contain
  the CLI's refreshed login; on resume, a newer home login is copied into the private folder inside the write fence, while an untrusted build's
  copy is never written back to HOME. Resuming a pre-fence Claude build with no `cli-state` migrates only that session's
  transcript from the original Claude folder into its new private state. `worktrees.sh --prune` removes saved fence folders belonging to pruned worktrees;
  when removing artifacts by hand, read the `cli-state` link and remove that state folder too. A removed session gives a message to start a new build. The lead must check a real Claude login refresh
  before merging a change to this isolation. Checks' private temporary folders are removed when `kit pr` exits.
  Locked `kit pr` checks also get a fresh per-run `XDG_CONFIG_HOME` inside their private folder so tools such as Wrangler
  can write local state (for example `metrics.json`) while the real `~/.config` key folders stay masked; non-secret
  `git/config`, `git/ignore`, `git/attributes` and `fontconfig` entries from the user's config folder are linked in
  read-only (other `~/.config` settings are not seen by checks). A file `git/config` pulls in by a relative include
  (`include.path = identity.conf`, an `includeIf` path, and so on down the chain) is linked in read-only at the same
  relative path, so the identity it holds stays, unless it holds a key (then it stays masked), sits in the worktree or
  its Git folder, is not a plain file, or the path climbs out of the fresh folder.
  `kit pr`'s browser specs step (`specs`, except `--list`) also allows writes to the shared port lock files
  (`$ASE_LOCK_DIR/ase-<port>.lock`, default `/tmp`, ports from `ASE_PORTS`, else `ASE_POOL`, else the 8-slot pool
  `5226`–`5296`, at most 64 space-separated port numbers between 1 and 65535). `ASE_LOCK_DIR` must be a direct folder
  with no links on the way, outside home setup and system folders, owned by the current user or sticky root-owned (such
  as `/tmp`); each lock file must be a single-link regular file owned by the current user. The lock folder itself stays
  read-only while each lock file is mounted by open handle (`--bind-fd`, or `--bind` on older bubblewrap) so `flock`
  coordinates across runs on the host.
  A push to a folder remote allows writes only when the destination is a direct bare Git repository folder outside home
  setup and system folders with no links on the way, validated through an open directory handle and re-checked up to
  launch. A destination already inside the worktree or Git common folder needs no separate mount. For an outside folder,
  bubblewrap 0.10 or newer mounts it by handle (`--bind-fd`), blocking replacement through mounting; older bubblewrap
  (such as Ubuntu 24.04's 0.9) falls back to mounting the verified path, so an unlocked process swapping that outside
  folder for a relative link in the short gap between the launch check and mount is not blocked (a locked build still
  cannot write outside its worktree to make that swap). Its hooks still see no keys. Tools that
  insist on writing to a fixed home path fail; use their cache or state setting to put those writes in the worktree or
  `$TMPDIR`. On Linux, installed Playwright browsers remain readable at their original cache path when `PLAYWRIGHT_BROWSERS_PATH`
  is unset. There is no bubblewrap fence where the lock is off or runs unwrapped (macOS and Windows); Codex keeps its native profile there.
- **What the key lock does not do.** On Linux with bubblewrap, a locked build and `kit pr`'s locked checks write only to
  their worktree, Git common folder, private run state and — for `kit pr`'s browser specs step only — the validated
  shared `ase-<port>.lock` files (Write fence, above), and what a build leaves inside its
  worktree and Git folder still runs later with whoever starts it. Where the lock is off or runs unwrapped (macOS,
  Windows, or `ASE_KEY_GUARD=off`), a build writes wherever the user can (the worktree, the repository's Git folder and
  settings, files under HOME). The kit's own later steps are covered (TOOLS-303):
  - **Git calls.** Every git call the runner and `kit pr` make on a build's worktree (`kit pr`'s own, the kit's helpers
    in its process (the release check, the review and the second look among them), and those of the programs it
    starts (`gh` among them)) runs with `git-safety.mjs`'s settings: no hooks (`core.hooksPath=/dev/null`), no file
    system monitor, no signing or signature checks, no automatic maintenance or submodule recursion, and the settings
    in the repository's own config that name a program set empty, which starts nothing: those whose name ends in
    command, cmd, program, helper, driver, textconv, editor, pager, askpass, proxy, pack, hook, filter, clean, smudge,
    process or external (a filter, `diff.external`, a text converter, a merge driver,
    `core.sshCommand`, `core.alternateRefsCommand`, a credential helper...), every alias, per-command pager and trace2
    target. Settings that only commands `kit pr` never runs read (`difftool.<tool>.path`, `submodule.<name>.update`) are
    not matched. A call without the network reads no global or system Git config (an earlier unlocked build may have changed `~/.gitconfig`); the
    user's name and e-mail, the excludes file and the line-ending settings come along. A fetch or push keeps the global
    config (its credential helper) and is refused while the repository's own config holds `http.*` or `credential.*`
    settings. Every call allows only the transports git has itself (file, git, http, https, ssh), and a fetch or push
    also refuses a remote helper the repository's config names (`remote.<name>.vcs`, a `<helper>::` URL or rewrite), so
    no `git-remote-<name>` from PATH starts. Git's ssh for a fetch or push is the lead's `GIT_SSH_COMMAND`, else
    `core.sshCommand` from the lead's own config (the repository's is set empty), else `GIT_SSH`, else `ssh`.
    - **On Linux it runs in a clean room (TOOLS-390).** The key lock cannot hold it: ssh needs the keys that lock
      hides. So it runs in the mirror image, a bubblewrap room (started by its full path) where the worktree, every
      other worktree of the repository and the Git folder are empty folders, while the rest of the machine is as it is,
      so ssh still reads its keys, its agent and `known_hosts`. Root-owned, safely permissioned client config files in
      `/etc/ssh/ssh_config` and `/etc/ssh/ssh_config.d`, and files their `Include` lines name, get private, read-only
      copies in the room, with the same bytes. Includes from the user's config and an explicit `ssh -F` config are
      followed too, including globs and links. This keeps OpenSSH's owner check working when the user namespace shows
      the machine's root as nobody. Nothing in the machine's config changes. The other worktrees are the main one (the
      folder that
      holds the Git folder as `.git`, or the one its `core.worktree` names) and each linked one whose entry in the Git
      folder and `.git` file point at each other, as git checks them. Since a build can write the Git folder, a folder
      named there is not hidden when it is `/`, holds the home folder, `/opt`, `/tmp`, `/var` or a system folder
      (`/usr`, `/etc`, `/run`, …), or lies inside a system folder; only a folder below `/usr/local/src` or `/usr/src`, such as a checkout in
      `/usr/local/src/project`, is hidden there, PATH folders in it too. The
      room has a process list of its own and starts in `/`. A path that leads into the build's folders ends in "not
      found" there, however it is written: a `/proc/self/cwd/ssh` link on PATH, a link folder such as
      `<worktree>/tools-link`, another process's `/proc/<pid>/cwd`, or a link a build changes after the kit looked and
      before the room starts; the kit then adds one line that names the empty folders. So the lead's own ssh command
      runs as written (a wrapper script, `env`, `sh -c`, a `$` word), with none of the line rules below, and git keeps
      telling its kind of ssh from the lead's first word (`GIT_SSH_VARIANT`, unless the lead set one). An ssh command
      that lives in one of those folders (another worktree of the same repository) is not found either. Each fetch or
      push ends every process its room started, so an ssh `ControlPersist` connection does not outlast it. Where the
      room cannot start (bubblewrap missing or blocked), or would hide the home folder or ssh's agent (a repository
      that holds them), a call to an ssh remote stops with a line that says why (`ASE_KEY_GUARD=off` runs it
      without). Inside `kit pr`'s lock for its checks no second sandbox starts (see `kit pr`'s checks, below), so
      git's ssh there keeps the path filter; the key files are hidden there anyway. `kit doctor` says which:
      `keyed steps: clean room on`, or not on this machine.
    - **What the room does not close.** Git itself still reads the Git folder before it starts ssh; its settings stay
      guarded as above (no hooks, program settings set empty). The room alone does not protect home setup:
      `~/.gitconfig` (a fetch or push reads the global config), `~/.bashrc`, a PATH folder such as `~/.local/bin`, or
      `~/.ssh/config`. A remote over https never starts ssh at all: it signs in through the credential helper the
      global config names. The write fence above (TOOLS-397) now keeps locked builds and checks from changing those
      files. Files left by earlier unlocked runs still need review. A process from an unlocked build still running
      when the room is up could move a hidden folder aside and put another folder at its path, which the room does not hide; a
      link into it then reaches that folder. And a main worktree the Git folder does not record (a Git folder made with
      `--separate-git-dir` and no `core.worktree`) stays visible during a fetch or push from a linked worktree.
    - **On macOS and Windows (no bubblewrap) it is as before:** git's ssh starts by its full path (TOOLS-320), found as
      the programs below are, with the command's other words kept, and where a PATH folder holds a link into the
      worktree or the Git folder, or into `/proc` (`ssh -> /proc/self/cwd/ssh`, or `/dev/fd/../cwd/ssh`, the same through
      `/dev/fd`; TOOLS-390), or itself leads there (Programs by name, below), the command's PATH leaves that folder
      out, for a program it starts by name in turn (`timeout 30 ssh`, a wrapper script). A command whose program cannot
      be told (shell syntax beyond words and quotes, an expansion, `env` by any name or started in turn, a shell
      started from it, or anywhere in it a `PATH=` or a shell variable that runs code from elsewhere, below;
      TOOLS-329), or an ssh PATH holds only as such a link, is swapped for one that says so and fails, so only a call
      to an ssh remote stops. A link a build changes after that check is not caught there.

    `kit pr` pushes to a folder remote (whose hooks
    git runs without these settings) inside the key lock. It weighs every push address the remote lists, rewrites
    applied, the global and system config's too, as the push reads them (TOOLS-320, TOOLS-329): a folder beside other
    addresses (which need the credentials the lock hides), or an address on this machine itself
    (localhost, the machine's own name, or a host any of whose addresses is loopback or one of the machine's own, whose
    hooks run outside any lock), stops the push.
    `safe.directory` names only the worktree and its Git folder. The runner's own git calls also run inside the lock where
    bubblewrap runs. The runner finds the Git folder from the worktree's files before its first git, so that git is
    never one a link on PATH leads into the worktree or a linked worktree's shared Git folder for (those files are the
    worktree's own: a build that rewrote its `.git` file to name another folder takes the real one out of that lookup).
    `ASE_KEY_GUARD=off` turns these settings off with the lock. Settings a project uses on purpose are switched off too:
    hooks such as a pre-push check do not run in `kit pr`, and Git LFS (set up in the global config, which `kit pr` does
    not read) does not run there at all, so `kit pr` stops before its rebase when the branch's or the land branch's
    `.gitattributes`, or the repository's own attributes file, names `filter=lfs` (land such a change with
    `ASE_KEY_GUARD=off`).
  - **`kit pr`'s checks.** The project's check, unit, lint, colour, tickets and spec commands come from the worktree's
    own settings and run the build's code, so they run inside the key lock (every CLI's login hidden too, the token
    variables dropped). A check may start the key lock itself (the kit's own tests do), and many systems block a sandbox
    inside another (Ubuntu's `kernel.apparmor_restrict_unprivileged_userns=1`), so this lock leaves a mark only a
    process inside it sees (a random token in the runtime folder it masks, matched by `KIT_OUTER_LOCK`, in a user
    namespace of its own): a kit run there that cannot start bubblewrap starts without it and says so in its log, since
    the outer lock already hides the key files; the kit's tests of bubblewrap itself skip there. Where bubblewrap does
    not exist (macOS, Windows) or `ASE_KEY_GUARD=off`, the checks run as before and the PR's test lines say `checks: not
    locked (…)`.
  - **Programs by name.** The runner and `kit pr` start git, `gh`, bubblewrap and a CLI by their full path, found only
    in PATH's full-path folders outside the worktree and the repository's Git folder (links followed, and a folder
    reached through a link there, such as `<worktree>/tools-link -> /usr/bin`, or one that leads into `/proc`, through
    `/dev` too (`/dev/fd/../cwd`), counts as inside; TOOLS-390), and a script's
    interpreter the same way: a `#!/usr/bin/env node` CLI, or the API route's `#!/usr/bin/env bash` wrapper, starts the
    interpreter by its full path, never a link someone made into the worktree (an `npm link`, a dotfiles `bin`). A
    `#!/usr/bin/env -S MODE=review node` first line is split as env splits it (quotes, escapes, `NAME=value` words, which
    env still sets; blanks are space, tab, carriage return, vertical tab and form feed, as env reads them), and one env
    would expand (`${NAME}`) or that holds another env option is refused (TOOLS-320), as is one that starts env again,
    as its program or among its words (`busybox env`, `timeout 30 env`), or that sets anywhere in it (joined to an `-S`
    option or inside one quoted string too) `PATH` or a shell variable that runs code from elsewhere: `BASH_ENV`, `ENV`,
    a `BASH_FUNC_<name>%%` function, `SHELLOPTS`, `BASHOPTS`, `PS4`, `ZDOTDIR`, or `SHELL` (the shell ssh runs a
    `ProxyJump` through) (TOOLS-326, TOOLS-329). An env under another name (GNU env installed as `gnuenv`) joins a
    name split by quotes, so `'PA''TH=…'` counts as `PATH=` too, and
    an `-S` string among the words (`--split` and other short forms of `--split-string` too) that holds `${…}`, which
    that env could fill in as `PATH=`, is refused; so is a word, or a piece of a `sh -c '…'` string, with only name
    characters before a `$` and an `=` after it (`"PA${EMPTY}TH=…"`), or with a `$(…)` or backtick in it, while
    `ssh -i $HOME/…` still runs. A backtick counts even inside single quotes, where sh leaves it alone, so
    ``ssh -o 'SetEnv=X=`…`'`` is refused too. (Git's ssh command meets these line rules only where it has no clean
    room, Git calls above.) No shell starts from git's ssh command or from an env -S first line (Lex's
    decision, TOOLS-329), since a shell can build `PATH=` out of pieces no word holds (`"$1$2"`, `"${1}${2}"`, `IFS=`
    with `"$*"`): a line that names `sh`, `bash`, `dash`, `zsh`, `ksh` or another shell (by name, by a path or a link
    that leads to one, a relative one counted from the worktree too, from a variable sh fills in such as `$SHELL`, or
    inside a quoted string, also as an env -S string joins or ends it: `ba's'h`, `\_bash`, `sh\c`), behind a wrapper too
    (`timeout 30 sh -c '…'`, `nice bash`, `busybox sh`, `gnuenv zsh`), is refused, and so is a pattern sh would expand
    there (`*`, `?`, `[`, or a `{` outside quotes, which a bash run as sh expands). A `$NAME` counts as sh fills it in
    (`"$E"sh` is `sh`), and a `$NAME` outside quotes whose value holds a pattern or a blank or is empty is refused, as
    is a `~user` or `~+` path (only `~` and `~/…` are HOME), and so is a variable sh sets itself whatever the run holds
    (`$BASH`, `$_`, `$PWD`, `$PPID` and the like, and `$SHELL` where the run has none). ssh's `ProxyCommand` or
    `LocalCommand` is refused too, also in a bundle of flags (`-4oProxyCommand=…`) or with its name quoted (not a plain
    `none`; a quoted `"none"` is a command), since ssh runs it through the user's shell. ssh runs `ProxyJump` (`-J`)
    through that shell too, as a command of its own with the jump hosts written into it, so a `ProxyJump` with more
    than `user@host:port` names in it is refused, and so is one beside a word with a `'` in it or an `-F` path with
    more than plain characters (ssh writes a host written there and that path into the same command). `rc`, `es` and
    `nu` count only where they name a program PATH or a path leads to, and a copy of a shell under a name of its own is not
    recognised; a program file a path or PATH leads to in `/proc` or `/dev` counts as a shell (`/proc/self/exe` is whatever
    program opens it, the shell itself when a shell runs it), and git's ssh, a first line's program and an env -S
    line's program that are themselves a path into `/proc` or `/dev` are refused outright. A plain ssh command (`ssh -i ~/.ssh/key`, `timeout 30 ssh`, `-J git@jump.example.com`,
    `PermitLocalCommand=no`) and an ssh wrapper script still run; an env -S first line may still name the script's own
    shell (`#!/usr/bin/env -S bash -eu -o pipefail`), as long as it is not told to run a string (`-c` or `+c`, fish's
    `-C` and any start of `--command` or `--init-command`, nu's `-e`, `--commands` and `--execute`, or pwsh's
    `-Command` and its short forms) and gets only options: no script of its own, nothing after `--` or a lone `-`, and
    no `-s` (a value after `-o` or `-O`, and after pwsh's options that take one, such as `-ExecutionPolicy`, still
    counts). Options are read in order by that shell's rules, and a word taken as a value is never read as an option:
    the sh family, zsh, fish and nu get only a short list of plain options that load no file (`-eu`, `+x`, `--norc`,
    `--noprofile`; login and interactive options such as `-l`, `-i`, `--login` and `--interactive`, and pwsh's
    `-Login` and `-l`, are refused, since they read start-up files; bash runs `—payload` as a script, `bash --rcfile -o payload` runs `payload`, and zsh's `-b` ends its
    options), with a value only after the sh family's `-o` and `-O` and zsh's `-o`, never at the end of the line, and
    only from a short list of names (`pipefail`, `errexit`, `nounset`, `extglob` and the like; `zsh -o shinstdin` is `-s`);
    other shells (rc, es, csh, tcsh and the like) get no options at all; and pwsh only the option names and
    short forms it documents, written out in full, apart from `-ConfigurationFile` and `-SettingsFile`, which load
    code from a file (it runs `-payload.ps1`, or a `-File:` word, as a script). A plain first line that names a shell
    (`#!/bin/bash -eu`) is read by the same rules, so `#!/bin/bash <worktree>/payload` and `#!/bin/bash -s` are refused. The run's PATH leaves those folders out, so
    `<worktree>/node_modules/.bin` (which npm puts on PATH) supplies none of them; a link elsewhere stays on PATH,
    and the next program on PATH starts in its place, or the run stops and says so. `kit pr` puts links to the git,
    node, gh, bash and sh it found that way in a private folder in the temp folder, first on PATH (and `KIT_NODE` is
    its own Node), so the kit's helpers in its process (the review and the second look, and the reviewer they start)
    and the programs it starts (`gh` among them) take those too; its own git and gh, and the release check's git, start
    by the real path. The checks see that folder read-only where they run locked; checks that run unlocked (no
    bubblewrap), another build running meanwhile, or one run without the lock can write it: `kit pr` checks the links
    before every program it starts and after every check and stops if one changed, but a program it started (`gh` with its token among them) may take a
    changed one in between. The API route's wrapper, which reads the key outside the lock, takes its own tools from the
    system's folders (`command -p`). On Windows the system follows a PATH folder's links and junctions, also to a
    folder not made yet, and letter case does not count: a folder counts as inside where it leads there or is written
    there, but not where it only passes through a worktree link on the way, as before (TOOLS-390 SL-1).
  - **The machine's kit.** A locked build or review and `kit pr`'s locked checks see the kit copy that runs them and
    `${XDG_DATA_HOME:-~/.local/share}/agent-kit` (every copy `kit update` keeps, its `current` link and clone)
    read-only, so they cannot change the kit `kit pr` and the runner then run with the keys (TOOLS-320); a key path
    inside them stays hidden. A kit inside the worktree or its Git folder (a build of the kit itself with `KIT_HOME` at
    its worktree) is the build's own code and stays writable, and so does a kit folder that holds either.
  - **Start-up files.** `BASH_ENV` and `ENV` (the file every non-interactive bash or sh reads first) are dropped for a
    run and for everything `kit pr` starts (not with `ASE_KEY_GUARD=off`), and the file they name is locked like any
    start-up file when it sets a token.
  What is still not covered: the lead's own commands outside the kit, files left by an earlier unlocked run (home setup,
  a Node kept under HOME, or a global Git or ssh config), the machine's kit copy where builds and checks run
  unlocked (no bubblewrap, or `ASE_KEY_GUARD=off`; Codex's own sandbox keeps it read-only), a `kit pr` started through
  `npm run` (its own `#!/usr/bin/env node` is found before `kit pr` can look), what a program an env -S first line or
  git's ssh command without a clean room starts does with its own words (only the line's words are read, not the files
  they name, so `node payload.js` there runs a file a build may have written in the worktree; a program other than a shell can
  set PATH in its own way, and `timeout 30 node` looks node up by name on the run's PATH, where a link elsewhere into the worktree
  stays), variables there that have a loader or a runtime load code (`LD_PRELOAD`, `LD_LIBRARY_PATH`, `NODE_OPTIONS`,
  `PYTHONPATH` and the like) or move another shell's start-up folder (`HOME` for zsh, `XDG_CONFIG_HOME` for fish), a
  fetch or push reading an existing global Git config (its credential helper among it, for an https remote),
  what git's ssh in the clean room reads from HOME, and what ssh itself starts from an existing config under HOME (`~/.ssh/config`'s
  `ProxyCommand`, `Match exec`, or a host name it maps to this machine) or that `ssh -F` names, the host git adds from
  a push address a build wrote, which an ssh older than 9.6 (unpatched for CVE-2023-51385) with a `ProxyJump` writes
  into a command its shell runs, which shell that is (ssh starts the run's `SHELL` for a `ProxyJump`), and a push host whose address changes between
  `kit pr`'s check and the push. For those the lead's guard is the review before anything a build wrote is run (`kit
  review` is read-only).
- Keyed steps happen only in the lead's own process, never inside a locked run. Already the lead's: `git push`, `kit pr`
  (push, PR, merge, card close) and `kit pr --release` (the build contract leaves a builder's changes unstaged). Moved to
  the lead for locked runs: reading Orbit cards (`kit ticket get|list`, which need the token too), GitHub calls (`gh`,
  `kit wait ci`, a fetch from a private remote), Cloudflare deploys (`kit preview`, `wrangler`) and installs that need a
  registry token from `~/.npmrc`. A brief carries what the builder needs from the card: `kit brief` puts the card's text
  and comments in it and sends no builder to the board, and its "Key lock" line, like the build contract every
  kit-started build gets, names these steps as the lead's (the builder reports each one it left as `Lead: <step>`). A T3
  helper thread is outside the lock (card TOOLS-302) and still lands its own work with `kit pr`, as its brief says.
- `kit doctor` on a project with `"tickets": "orbit"` names its board and asks Orbit once, with a short limit: connected,
  token refused or expired, Cloudflare blocked it, Orbit not answering, setup file needs attention, or not set up, with
  the days left when the saved file records the token's expiry. The line never fails doctor, and `kit doctor --quiet` makes no call.
- Labels are set by name on the card's own board (`--label NAME,NAME`, `--clear-labels`, `kit ticket labels`); a name
  Orbit does not list is refused, and the kit never makes a label (the public API has no way to). Adding a label with the
  word publish in its name (any letter case) needs `--lex-said`, like a move to a Publish status.
- Orbit's public API has no task relations, so blockers are a `Blocked by: KEY-n, KEY-m` line in the description
  (`--blocked-by`). Its docs: `docs/public-api.md` in github.com/coollabsio/orbit; which parts the kit uses and which it
  leaves out, and why: [docs/public-api.md](docs/public-api.md).
- `kit ticket repeat <KEY> --every [N ]day|week|month|year [--on mon,thu] [--from due|completion]` makes a card repeat
  (Orbit's `recurrence`): closing it makes Orbit create the next one. `--stop` ends it, `get` shows a "Repeats:" line,
  and an Orbit without repeating tasks yet gets nothing sent.
- How a project moves (`ticket-import.mjs`; a lead, `ORBIT_ROLE=lead`, in the project, from a fresh branch:
  `git switch -c tickets-to-orbit origin/<land>`): `kit ticket migrate [--project KEY] [--parent KEY-n] [--dry-run]`
  runs every step in order and stops at the first problem. (1) It refuses while a build runs (an open AFK ticket with an
  assignee, a claimed card, or an imported card In Progress); run it again once the build lands. (2) `kit ticket import` makes one card per ticket file
  (every map's `tickets/` and `build/tickets/`, as `tickets.mjs` reads them) under the parent card (a board other than
  kit.json's gets none unless `--parent` names one, and migrate then drops kit.json's old parent; a typed `migrate --parent KEY` also moves cards an earlier import made under that parent, whatever parent they had, and the parent card itself stays where it is): the first line
  "Imported from: <path> (project <name>)" names the file, so a rerun finds the card and makes no second one; then the
  frontmatter (Type, Assignee, Builder, ...), a "Blocked by:" line with the blockers' card keys, and the ticket's text,
  whose links to other tickets point at their cards. Each entry of a "## Comments" section becomes a card comment; the
  closing notes (Done, Resolution) stay in the text. Status: closed is Done, wontfix Cancelled, an open "task (AFK)"
  Todo, the rest Backlog (a "File status:" line keeps needs-info and the like). (3) `kit ticket parity` compares files
  and cards (count, title, status, text, comments, blockers) and lists every difference; any difference stops the move.
  (4) A tag `tickets-in-files-YYYYMMDD` on the commit that still holds the files, pushed to origin
  (`git show <tag>:<path>` reads a file back). (5) One commit through `kit pr`: the ticket files removed,
  `"tickets": "orbit"` and the board in `scripts/agents/kit.json`, and links in docs that named a ticket file now name
  its card (a ticket path in backticks gets "(Orbit KEY)"). Maps, research notes, ADRs and other docs stay as they are.
  `import --dry-run` and `migrate --dry-run` print every card, comment and change and send nothing.
- `kit brief <KEY>` on an Orbit project builds the brief from the card: its title, text and comments, in place of a
  ticket file's. A build brief run by a lead (`ORBIT_ROLE=lead`) claims a card nobody holds for its owner (In Progress and
  "Claimed by:"), so no second helper starts on it; a Todo or Backlog card that is
  blocked or waits for Lex is refused, and any other card is left as it is, with a warning that says why (someone else
  holds it, it waits for Lex, it is Done or in another status; on a board with no Todo status, every status not yet
  started counts as Todo).
- The card standard (`docs/orbit-card-standard.md`: one short card, history in comments, parts as sub-tasks, questions in a
  desk thread) is kept by the tickets tool, not by guesswork: `kit ticket note KEY text` posts a dated comment (the
  description is not touched); `create` and `update` print a warning, and still exit 0, when a new description is over 12
  lines with text, has a `## Notes` section or a checklist line, or has no `Done when:` line (the kit's own Next step,
  Planned dates, Blocked by and Claimed by lines do not count); `kit ticket check KEY | --project KEY | --all [--json]`
  lists every card that breaks it and which rule, for any role; `kit ticket next-lex KEY "reason" [--comment "details"]`
  also posts a comment that starts with `@Lex` (never the same text twice) and moves a Backlog or Todo card to In Progress;
  `kit ticket tidy KEY --dir FOLDER [--dry-run]` posts `comments.txt` (split by a line with only `-----`), sets
  `description.txt` and creates each sub-task of `subtasks.json` (`[{title, description, assignee}]`, assignee `Lex` by
  member name), skipping what is already there, so a run again after a failure finishes the rest and never doubles anything.
  A card that waited for Lex and was given back by `clear-next-lex` stays In Progress; a build brief may claim it again when it has no claim line, no assignee and no `Next step (Lex):`. A claim never takes an unassigned card in
  another started status (In Review, say). `kit ticket check` leaves sub-tasks with no description alone, except a bare card under the project's own parent card (with `--all` only that project's parent is known), and does not count
  a `Next step (fleet):` line toward the 12 lines.
  Projects that keep ticket files (`"tickets": "files"`) keep how `kit brief` and `kit pr` work today; `kit ticket` itself always talks to Orbit, as before.

## Rolling back a direct project

- `kit rollback <first> [<last>]` undoes landed commits in a direct project (`branches.direct`), where `kit pr` refuses to run
  on main. It fetches origin, cuts `rollback/<first>-<last>` at `origin/<land>`, runs `git revert --no-edit <first>^..<last>`
  and lands the branch with `kit pr` (its checks, review and merge). `<first>` and `<last>` are the commits `kit pr` printed as
  `landed:` (`<last>` defaults to `<first>`). It needs a clean tree, both commits on `origin/<land>` with `<first>` not after
  `<last>`, and no merge commit in the range; a revert that conflicts is undone and the checkout goes back to its branch.

## Nothing unsaved goes live

- `kit release-check` is the second half of that gate: it fails unless the working tree is clean (no changed or
  untracked file outside `.scratch/`) and HEAD is exactly `origin/<release>` after a fetch (`branches.release`,
  the branch the push guard reads). A project's own live deploy command runs it first
  (`scripts/agents/kit release-check && <deploy>`); `kit pr --release` runs `kit release-check --land` before it
  opens the release PR, so the release is cut from exactly what landed (then `origin/<release>` is merged into it, never replayed; see "Releases" below for how it lands).
  It pushes nothing; ignored files (a built `dist/`) do not count.
  Without `--land`, and with a GitHub origin, it also fails when the newest landing on `<release>` that is more than
  docs had no review (TOOLS-647): it came in without a PR, or its PR lacks the review `kit pr` writes into it, or got
  only a docs check, or that review is still pending, was stopped, or saw another head than the one that landed. It
  asks GitHub, and fails when GitHub does not answer; a machine without GitHub access is told to get it. It looks at
  that one landing only: an unreviewed one below a reviewed one passes.
  What counts as docs is what the project's settings said before each landing, and a change to those settings is never
  docs, here and in `kit pr`. A shallow clone (a CI checkout) fetches the history it lacks, and fails only when origin
  does not send it.
  Only a `*-lead` owner may pass it with
  `--waive "<reason>"`, which its `RESULT:` line names with what was let through; `kit pr --release --waive` hands
  its reason on, so one waiver covers both the review findings and the check.
  The findings that stop a landing (above P3) are waived only by id or by count: `kit pr --waive "R1-2, SL-1: <reason>"` or `--waive "2 findings: <reason>"`;
  a finding the waiver does not name, or one that is new at a head a rebase brought (at the start of the run too), stops `kit pr` with a plain reason that lists it (P3 findings, test gaps and docs wording need no names).
- Re-cutting a release (TOOLS-310): reset the release branch to `origin/<land>` and run `kit pr --release` again. The
  merge of `origin/<release>` into the cut is dated by its newer parent, not by the clock, so the same dev and the same
  release branch always make the same commit, run by the same git identity (`user.name` and `user.email` are part of
  it, so a re-cut by another lead or machine set-up is a new commit): its saved review and second look are reused and a
  lead's waiver for their findings is taken. There is no need to force `GIT_AUTHOR_DATE` or `GIT_COMMITTER_DATE` any
  more (a merge signed by `commit.gpgSign` never repeats either: a signature differs each time). After dev changed, the new cut answers the
  earlier cut's review as a later round: the reviewer reads the plain diff from the earlier cut (what dev changed since
  then and the merge itself).

## Releases

Dev and main stay joined: main only ever takes dev by a merge commit, so every commit on main is in dev's history or
is one of those merges (TOOLS-325). A release once landed on main as copies of dev's commits (a rebase merge), so the
two split, the next release conflicted, and a "sync main into dev" PR had to be merged by hand.

- `kit pr --release --base main` (after Lex's go) cuts the release from `origin/dev`, merges `origin/main` into the
  cut, opens the PR and, once CI passes, lands it with `gh pr merge --merge --match-head-commit <head>`: a merge
  commit, never a rebase, squash or cherry-pick. `--no-merge` only opens it and names the `kit pr` run that lands it:
  the same options (a waiver, the ticket, the title) without `--no-merge`, never a `gh pr merge` command to run by hand
  (TOOLS-360). If merging main moved the cut, the line first does a
  `git reset --keep` back to where the run started: origin/dev in an ordinary release (see "Re-cutting a release"
  above). A dry run
  without `--no-merge` says the real run lands it as a merge commit. The line
  `landed: <sha> merges <head> into main (a merge commit)` says what landed. A merge queue lands by its own method,
  whatever gh asks, so a release or a sync goes into one only when the queue makes merge commits; a queue set to squash
  or rebase, one whose method cannot be read, or a lookup that cannot tell whether there is a queue, stops the run
  before anything is queued. The queue is read before the push, and again right before each merge (the first and
  every retry), so one turned on while the checks ran is seen too (gh adds a PR to a required
  queue whatever method it names, so `--no-merge` then prints why instead).
- Kit joins main by itself only when it can prove what the merge does; it never guesses. Merges left out, each commit
  main holds outside dev's history is one of three kinds: a copy (one of dev's commits' change exactly: git marks
  it with `git log --cherry-mark`, which leaves spaces out, so its `git patch-id --verbatim`, its files' modes
  and kinds and a binary file's contents must match too: a rebase merge), a commit whose change dev's files already hold (its diff applies in
  reverse to them, context lines too, and each file whose mode it changes has the mode it gave: a squash merge of work dev has not changed since, a hotfix dev took inside
  another commit), or a
  change dev's files lack (a hotfix or rollback made on main, or a squashed copy of work dev has changed since).
  - Only the first two kinds, with main's files dev's files at a dev commit made since dev and main were last joined: the cut's
    merge keeps dev's files (`git merge -s ours`, said as `merge: origin/main's files are dev's at <sha>, so the cut
    keeps dev's files`). Where main's files match no such commit, the merge is a plain one and must change no file.
  - Only changes dev's files lack: the merge is a plain one, and it stands when its files hold every one of those
    commits and it changes no file dev changed since dev and main were last joined, so a hotfix or a rollback made
    on main is carried. A hotfix that a later commit on main undid exactly, spaces and all (its revert, matched with `git patch-id
    --verbatim`), is left out with that commit
    first: main took it back itself.
  - Anything else stops the run, with nothing merged: a change dev's files lack beside the first two kinds (a rollback
    of a copied commit looks like a hotfix there, and no merge keeps it), a conflict, or a merge that would bring back
    what dev changed since. The stop names the commits or files and the merge to make by hand: `git switch -c
    <name> origin/dev`, `git merge --no-ff origin/main` (keep each change of main's that dev lacks, and dev's side
    wherever dev changed or removed something since), then `kit pr
    --sync-main` on that branch, which lands the merge as it was made (below). Main is then inside dev's history, so
    the next cut has nothing left to weigh and the stop cannot come back. Nothing lands outside `kit pr` (TOOLS-341
    ended the by-hand `gh pr merge` exception of 2026-11-18).
  - A rollback on main of a change it copied from dev is never one more copy, whatever it rolls back: indentation,
    line endings, a rename, the case of a file's name, a binary file, a submodule's commit, an executable bit or a
    file turned into a link. Each is a change dev's files lack, so beside copies the run stops. A repository's own
    settings do not loosen this: spaces count whatever `apply.whitespace` and `apply.ignoreWhitespace` say, and
    submodules are shown whatever `ignore` in `.gitmodules` or `diff.ignoreSubmodules` says (a sync's "no file
    changes" is checked by the two trees). So does a merge
    commit on main that changes files itself (its files are not what `git merge-tree --write-tree` makes of its
    parents) beside copies or commits dev's files hold: it could roll a copy back with no commit to show it.
  - These proofs need git 2.39 or newer (`git patch-id --verbatim`; `git merge-tree --write-tree` is from 2.38).
    On an older git no commit counts as a copy: each is weighed like any other commit of main's, so one whose change
    dev's files still hold is kept out as before, and any other stops the run with the join by hand. Before git 2.38
    any merge commit on main beside such commits stops the run too.
  After an ordinary release main's own commits are only merges, so the merge stays plain.
- `kit pr --sync-main` lands a "sync main into dev" merge into dev. From a branch cut at `origin/dev` it merges
  `origin/main` into the branch (its own merge commit, never a fast-forward, keeping dev's files under the same rule),
  refuses unless the merge changes no file on dev (`the sync would change <files> on dev: main holds changes dev
  lacks; land them on dev first (git cherry-pick <shas> on a new branch cut at origin/dev, then an ordinary kit
  pr)`: such a cherry-pick is an exact copy, so the next sync joins it), and lands it as a merge commit, never
  rebased (an ordinary `kit pr` rebases, which flattens such a merge away). Where the release would stop, the sync
  stops with the same merge to make by hand. Kit makes its own merge dated by its parents, so a rerun on the same dev
  and main makes the same commit and one on a newer dev or main makes it again there. The empty diff has nothing to
  review, so the review and the second look say so, and CI still gates the merge. A branch with work of its own is
  refused, with advice to cut a new branch at `origin/dev`. Kit still recognizes older ticket-only follow-up commits (TOOLS-352), only
  one-parent commits with kit's exact message that change the ticket alone, held by neither dev nor main, on a merge
  dev does not hold.
  A rerun sets them aside while it weighs the merge or makes it again, then puts them back on it (`sync: kit's own
  follow-ups commit <sha> from an earlier run stays on the merge`); one that no longer applies on a merge made again
  (each is put back on its own) is left out. The original commit keeps its notes. It needs `branches.release` apart from `branches.land`.
- A merge of main into dev made by hand (TOOLS-341): when the branch's tip is a merge whose first parent is
  `origin/dev` and whose second is in main's history, `kit pr --sync-main` lands that merge as it was made, never made
  again: at once when it changes dev's files, and, when it keeps them, only once kit's own merge fails. Its diff
  against dev is reviewed like any change, the second look and CI run, and it lands as a merge commit (`sync: ok (the
  merge <sha> joins main at <sha> into dev as it was made: it changes N files on dev, and drops no change of main's
  that dev does not hold)`). It lands only when it drops nothing kit cannot prove: merges left out, each commit main
  holds outside dev's history must be
  - a copy (one of dev's commits' change exactly, the same rule as above),
  - held by the merge's files (its diff applies to them in reverse, context and modes as above; a file the merge took
    exactly as main has it holds every change main made to it),
  - a range copy: it takes main's files from dev's files at one commit to dev's files at a later commit (a squash
    merge of that work, made while the two branches held the same files), or
  - a hotfix and its revert, both on main;
  and each merge on main that changes files itself (its files are not what `git merge-tree --write-tree` makes of its
  parents; a conflict it fixed counts too) must have that change held by the merge's files. A merge on main
  whose files are one of its parents' in dev's history (a release cut that kept dev's files, which main then took) is
  a join made already: at it main held nothing that parent's history lacks, so the exact copies of that parent's
  commits behind it (an old rebase merge copied them) are joined too. Anything else behind it is weighed like any
  other commit, so a hotfix, a squash or a rollback of copied work there still counts. A merge that leaves something
  out stops with what it leaves out (`the merge <sha> leaves out changes of main's that dev does not hold (<sha>
  <subject>, …)`) and the way on: keep them in the merge, or land them on dev first with an ordinary `kit pr`. The
  limit: where dev changed lines near a change of main's, the change no longer applies to the merge's files with its
  context, so a merge that keeps dev's lines there is refused even when dev took the same fix; such a merge keeps
  main's lines there and dev's change lands after it with an ordinary `kit pr`. A merge made on an older dev that
  changes files is refused, with the steps to make it again on `origin/dev`; one that keeps dev's files is made again
  by kit on the newest dev and main, and where kit cannot make it there, it stays on the branch and the run stops with
  the steps to make it again.
- `kit release-check` (on its own and inside `kit pr --release`) warns, without failing, when `origin/main` holds
  commits outside dev's history, merges left out: `warning: origin/main has N commits outside dev's history (<sha>
  <subject>, …): copied by a rebase or squash merge, or made straight on main; join them with kit pr --sync-main`
  (where it cannot join them by itself, it names the merge to make by hand, then lands that merge).

## Changing the kit

- Work in a worktree (`git worktree add -b <branch> ../agent-kit-<branch> origin/dev`) and land with this repo's
  own `scripts/agents/kit pr`; it opens the PR into `dev`, waits for CI (up to 60 minutes; this repo's CI takes
  about 30) and merges. `main` only takes `dev`, through `scripts/agents/kit pr --release --base main` from a
  branch cut at `origin/dev` (`kit pr` refuses to run on `dev` itself); machines keep following `main`.
- CI runs three jobs in parallel. One tests and lints the kit. Another checks that tests leave no trace.
  The third runs `npm test` and `npm run lint` on the Native Site Editor's `dev` branch with the changed kit.
  The `kit` check requires all three jobs to pass before a merge.
- After a release to `main`, `kit update` brings it to every project on the machine. `kit update --install-timer`
  (once per machine, and again after a change to `systemd/`, `KIT_REPO`, `XDG_DATA_HOME` or the folder of the Node
  24 it found, which the timer keeps) runs it every 15 minutes through a `systemd --user` timer; `kit update --remove-timer` takes it out.

## Layout

| Path | What |
| --- | --- |
| `kit`, `kit-lib.sh`, `kit-lib.mjs` | the front door and the shared library (a rule the shell and Node both need has one copy, in `kit-lib.mjs`, which the shell asks through Node, the project root, the RESULT line and hiding a URL's user info included; the front door finds Node first and, without Node 24 or newer, or when `kit-lib.mjs` does not load, says so and runs nothing but `--home` and `kit update` (the way to repair the kit); in both cases `kit_result` keeps a small fallback of its own that writes the status and words but holds back each word with a URL; the Node lookup lives only in `kit-lib.sh`, and it never runs or takes a `node` in the worktree or its Git folder, found from the worktree's own files as in Programs by name (the Git folder is found from the `.git` and `commondir` files, which a build can rewrite, so that part trusts the build; the home folder itself is never one of these folders); it walks each node's path as given, part by part and link by link, refuses it when any part, or the folder any link sits in, lies in those folders (a link there that leads outside too), then checks the real path it got once more and starts only that path, from the root folder, where no version manager reads a project's files, to ask for its version and the program it runs (`process.execPath`); that program must pass the same check, is asked again when it is another path, and is the only one the lookup keeps as `KIT_NODE`, runs and returns, so a link changed after the check cannot change which program runs, and a shim (Volta, mise, asdf, nodenv, snap) cannot start a Node the project's files name (a launcher reached by a link named `node`, such as Volta's `volta-shim`, a mise shim or `/snap/bin/node`, is started through its last link named `node`, as it picks what to run by that name); the folder it, and the update timer's service, put first on PATH, for programs that ask for `node` by name, is the first PATH folder that passes the same check and leads to that Node, not the real folder with the other programs installed beside it or named after one Node version (an npx or nvm cache Node, a pin no PATH folder leads to, or, for `kit_node`, a Node a shim starts puts its own folder first, since the shim's folder would start it from the project's folder again; the timer's service, which starts outside every project, keeps the shim's folder, such as `~/.volta/bin`, when the shim started from the root folder starts that Node, and only a cache Node or a pin gives it a folder named after one version); and when it found no Node but skipped one it does not trust, or one did not start from the root folder (a shim with Node 24 set only in a project), it says so and how to fix it (TOOLS-412) |
| `kit.d/` | one file per shared command, each with a `# kit:` summary line (an inside helper such as `version` says `# kit-inside:` and stays out of the list) |
| `hooks/` | the guard hooks (`bash-guard`, `agent-cap`, `session-env`, `brief-guard`, `stop-guard`, and the opt-in `status-nudge`) and their `run.sh` |
| `context-card.mjs`, `learn.mjs`, `worktree.sh`, `tickets.mjs`, `unit.sh`, `review-findings.mjs`, `second-look.json`, … | helpers beside `kit` that commands and a project's forwarders run through `kit --home` |
| `orbit-client.mjs`, `ticket-store.mjs`, `doc-store.mjs`, `orbit-setup.mjs`, `ticket-import.mjs` | the Orbit API client and its secrets file, the ticket store's rules and guards, the doc store behind `kit doc`, `kit ticket setup`, and moving a project's ticket files to cards |
| `ticket.mjs`, `ticket-cards.mjs` | the one seam `kit brief` and `kit pr` ask about the ticket a run works on, with its files adapter, and its Orbit adapter (reading, claiming and closing a card) |
| `skills.json`, `skills.mjs`, `brief-lib.mjs` | the skills map (names and the kit's own one-line fallbacks, never a skill's text), and the brief `kit brief` writes |
| `share-proxy.mjs`, `share-name.mjs` | the locked door in front of an app that `kit share` shows, and the checks that its link opens (both tested in `tests/kit-share.test.ts`) |
| `launcher/` | the two launchers `kit init` copies into a project |
| `systemd/` | the update timer and service `kit update --install-timer` writes into `~/.config/systemd/user/` |
| `docs/` | the shared kitchen rulebook, the template for a project's extras, and the flow chart (`flow-chart.html`) |
| `skill-guard.mjs` | keeps paid skills out of every repo (below) |
| `repeat-guard.mjs` | stops `kit pr` in every project on a line that repeats a review finding that kept coming back (a swallowed error, a fixed wait, a removed focus outline); `docs/repeat-findings.md` lists them, and `repeatGuard.skip` in the settings leaves paths out |
| `tests/` | one test file per command or helper; `kit pr`'s cases run as shares (`tests/kit-pr-N.test.ts`, see `tests/support/share.ts`) |

## Paid skills never go public

No skill file or skill text from `~/.claude/skills`, `~/.agents/skills`, `~/.codex/skills` or plugins ever goes
into this repo or any project. `.gitignore` keeps skill folders out; `skill-guard.mjs` fails CI on a tracked
`SKILL.md` or anything under a `skills/` folder, and `kit pr` (in every project) also fails when a changed line
matches a line from the local skill files. Licence texts are shared word for word, so they are never compared:
a skill's licence files (`LICENSE`, `UNLICENSE`, `COPYING`, `NOTICE`, a longer name ending in `LICENSE` such as
`x-1.0.LICENSE.md`, or a font's `OFL.txt` / `Font-OFL.txt`) give no skill lines, and a project's own licence in its
top folder (a licence name on its own, such as `LICENSE`, `LICENSE.md`, `LICENSE-MIT`, `COPYING` or `UNLICENSE`),
or a font's `OFL.txt` or any filename ending in `-OFL.txt` (any case) in any folder, is left out of the changed
lines `kit pr` checks.
Those whole-file exceptions skip all content in those files; `--history` still reads them, and the skill path
check still applies. The skill-side licence exclusion also accepts a dot before `OFL.txt`.
Standard MIT, Apache-2.0, BSD-3-Clause and ISC text in any skill file is also left out of the
index, including comment headers and different line wrapping. `licence-texts.json` holds the standard texts
(MIT from tsx, Apache-2.0 and Regents BSD from Debian's common licences, generic BSD-3-Clause and ISC). Only lines contained in those texts
are excluded; outside the whole-file exceptions, a copied skill line alongside a licence still fails, including
in a vendored `LICENSE.txt`. Generic HTML headers (doctype, html, head, charset, viewport and http-equiv meta tags,
outside font, stylesheet and icon links, and short titles) give no skill lines, even when combined on one line
with either quote style, unquoted attributes or reordered meta/link attributes. Other content on that line remains skill text; a copied skill line inside a
longer or minified page still fails. Tests use made-up skill text only.

A private project may keep its own skill (not a paid one): list each such folder by its repo path in
`"skillGuard": { "allow": [".claude/skills/<name>"] }` of `scripts/agents/kit.json` (a repo of skills lists
`"<name>"`). The path check lets exactly
those folders' own files through (never a `skills/` folder or another skill's `SKILL.md` below them, so a parent
such as `.claude` lets no other skill through), an entry that cannot be one skill folder (a whole `skills/` folder,
`.`, `..` or an absolute path) fails the guard, and the line check against the local skills still reads every line in them. Nothing is
allowed by default; `kit doctor` lists the allowed skills when the list is set.
