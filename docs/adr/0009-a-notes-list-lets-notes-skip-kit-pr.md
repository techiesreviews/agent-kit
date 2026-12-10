# A notes list lets notes skip kit pr

The push guard refuses every agent push to a project's release branch and sends it through `kit pr`. A project made mostly of notes (the chat repo: rules, plans, YouTube project files) then needs a card and a review for every note, and a machine where `kit pr` cannot run (LexTop on Windows) cannot land anything. Chat ADR 0002 (Lex, 2026-12-10: "A") decided that notes land directly and code stays reviewed (TOOLS-578).

So a project may set a notes list, `"directPush": { "paths": [globs] }` in `scripts/agents/kit.json`. A push to the release branch passes the guard only when it is a lone `git push <remote> <branch>`, without force, of a commit on top of the remote's branch, and every file changed in the whole pushed range matches the list and is not one of the guard's named kinds of code, script or build file. Without a list every project behaves as before.

## Considered

- Turning the guard off for a project: no safety net for code.
- A separate board for notes: slower for plain notes, and a machine without `kit pr` still could not land.

## Consequences

- The guard's named kinds of code, script and build file never count as notes, whatever the list says: the common code extensions, `scripts/`, `automations/`, `hooks/` and `tests/` folders, `kit.json`, `package.json` and its lock files, `Makefile`, `Dockerfile`, dotfiles and dot-folders, links, submodules and executable files. Any other kind is kept out only by the list, so a list names the kinds it means (`**/*.md`, never `**`).
- The guard asks the remote where its branch is, with a dry run of the same push (`git push --dry-run --porcelain`, no prompts, no hooks, at most 30 seconds), and checks the range from there. A first version read this checkout's tracking ref instead, with no network call; a second look showed an agent can set that ref to any commit and so hide code below it. The dry run costs one network call, made only for a push to the release branch in a project whose checkout sets a list.
- The list that counts is the one on the remote's branch, so a list added or widened in a checkout lands through `kit pr` first. The checkout's list only turns the check on; a list that is set but malformed is named in the refusal and by `kit doctor`.
- Replace refs are ignored and a checkout with grafts (`info/grafts`) is refused, so every check reads the commits the push really sends.
- Known limits: a remote that cannot be reached means notes are refused (they go through `kit pr` or wait); and a person who sets a lying transport in git config (a custom receive-pack, ssh command or remote helper) could fool the dry run. That is deliberate tampering with the checkout's config, which the guard does not try to stop.
- The guard checks names and modes, not contents: a note is never run by the kit, so its contents are not reviewed.
- Only agents' shells are guarded, as before; a person's own pushes are untouched.

Evidence: hooks/bash-guard.sh (`notes_only`), tests/agent-hooks.test.ts, README "A raw push to a live branch is stopped"; chat docs/adr/0002-notes-land-directly-code-stays-reviewed.md.
