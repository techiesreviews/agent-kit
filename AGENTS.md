# Agents

Kitchen rulebook: `scripts/agents/kit rulebook` (the road, who decides, builder and reviewer pins).
Agent commands: `scripts/agents/kit --help`; `scripts/agents/kit <command> --help` for one.
Review loop: `scripts/agents/kit rulebook`, section "Review loop" (3 fix rounds, 5 only for risk; stop when only nits are left; one reviewer; a findings ledger in the PR).
Reviewers: GPT may review since 2026-11-09 (Lex): the second look tries GPT through Codex first, and `kit review --second gpt` asks it on purpose; Claude Opus is the main reviewer, and Claude Sonnet reviews what Opus built.
Glossary and decisions: [GLOSSARY.md](GLOSSARY.md) (the kit's words) and [docs/adr/](docs/adr/) (hard-to-undo decisions and why).

## This repo is the kit

- The kit lives at the top folder (`kit`, `kit-lib.*`, `kit.d/`, `hooks/`, `launcher/`, `systemd/`, `docs/`); `kit update` unpacks `main` from here into every machine's `~/.local/share/agent-kit/`, so whatever is released to `main` reaches every project within the update interval. The exception is `systemd/`: a machine's installed timer files (and the `KIT_REPO`, `XDG_DATA_HOME` and folder of the Node 24 they keep) change only when `kit update --install-timer` runs there again.
- `scripts/agents/kit` here is the launcher like in any project: it runs the machine copy. To try this checkout, set `KIT_HOME` to it (`KIT_HOME=$PWD scripts/agents/kit doctor`), or in a project `KIT_HOME=~/Projects/agent-kit-<branch> scripts/agents/kit unit --affected`.
- Work in a worktree (`git worktree add -b <branch> ../agent-kit-<branch> origin/dev`), land with `scripts/agents/kit pr` into `dev`; `main` only takes `dev`, through `scripts/agents/kit pr --release --base main` from a branch cut at `origin/dev` (`kit pr` refuses to run on `dev` itself), and machines follow `main`. CI runs this repo's tests, then the Native Site Editor's `npm test` and `npm run lint` from its `dev` branch against the changed kit; a kit change lands only when both pass.
- Nothing lands outside `kit pr`. Where kit cannot prove what a merge of `main` into `dev` keeps, a stopped `kit pr --release` or `kit pr --sync-main` names the merge to make by hand, and `kit pr --sync-main` on that branch lands it as it was made, through review, the second look and CI (TOOLS-341; the by-hand `gh pr merge` exception of 2026-11-18 is gone). README, "Releases".
- Projects link into `docs/kitchen.md` by heading, and their tests check those links against the kit they run. Renaming a heading keeps the old anchor as `<a id="old-heading"></a>` beside the new one, so no project's gate fails on the rename (the Native Site Editor's `tests/kit-editor.test.ts` on `dev` reads those anchors and tests a renamed heading).
- Every command is one file in `kit.d/` with a `# kit: <summary>` line and its own `tests/kit-<command>.test.ts` (a command whose cases run too long for one file splits them into shares, as `pr` does with `tests/kit-pr-N.test.ts` and `tests/support/share.ts`; an inside helper such as `version` says `# kit-inside: <summary>`: it runs by name and stays out of the list); shared helpers sit beside `kit`, reached from commands through `import.meta.dirname` or `KIT_HOME`, never through a project's `scripts/agents/`.

## Standards

- Plain words in every message a person reads; every run ends with one `RESULT: ok|fail …` line. The exceptions: `kit --home` (launcher and front door), whose output scripts read, prints only the kit's folder; and `kit go` ends with its `RUNNING: …` line (exit 75) while its job still runs.
- Tests never touch the real `~/.local`, `~/.cache`, `~/.claude`, `~/.codex` or `~/.agents`: temporary `HOME` and `XDG_*` folders.
- **Paid skills never go in this repo** (Lex, 2026-10-29): the skills map (`skills.json`) names skills and gives the kit's own one-line fallback, never a skill's text; no `SKILL.md`, nothing under a `skills/` folder, and no text from a local skill, in any file, commit or test fixture. `.gitignore` keeps them out; `skill-guard.mjs` runs in CI (paths) and in `kit pr` (paths and, on a machine with skill folders, changed lines; licence texts are never compared, see the README). This repo never sets `skillGuard.allow` (a private project's own skills only). Tests use made-up skill text only.

## Messages to Lex
<!-- messages-to-lex:start v2 -->
- Only what matters to him. Start with the question, or what he must do (test, do or answer).
- Number the choices. Add a recommendation when it fits.
- Short, plain, full sentences (he is not technical), under 120 words. He asks if he wants more context.
- Leave out internal process (review rounds, waivers, SHAs, file paths) unless he must act on it.
- Example: "Shall I remove the old export button? Both buttons do the same. I recommend removing it."
<!-- messages-to-lex:end -->
