# A notes list lets notes skip kit pr

The push guard refuses every agent push to a project's release branch and sends it through `kit pr`. A project made mostly of notes (the chat repo: rules, plans, YouTube project files) then needs a card and a review for every note, and a machine where `kit pr` cannot run (LexTop on Windows) cannot land anything. Chat ADR 0002 (Lex, 2026-12-10: "A") decided that notes land directly and code stays reviewed (TOOLS-578).

So a project may set a notes list, `"directPush": { "paths": [globs] }` in `scripts/agents/kit.json`. A push to the release branch passes the guard only when it is a lone `git push <remote> <branch>`, without force, of a commit on top of the remote's branch, and every file changed in the whole pushed range matches the list and is not one of the guard's named kinds of code, script or build file. Without a list every project behaves as before.

## Considered

- Turning the guard off for a project: no safety net for code.
- A separate board for notes: slower for plain notes, and a machine without `kit pr` still could not land.

## Consequences

- The guard's named kinds of code, script and build file never count as notes, whatever the list says: the common code extensions, `scripts/`, `automations/`, `hooks/` and `tests/` folders, `kit.json`, `package.json` and its lock files, `Makefile`, `Dockerfile`, dotfiles and dot-folders, links, submodules and executable files. Any other kind is kept out only by the list, so a list names the kinds it means (`**/*.md`, never `**`).
- The list that counts is the one on the remote's branch, read from this checkout's last fetch, so a list added or widened in a checkout lands through `kit pr` first. A fetch that is behind the remote can only refuse a push the remote would take, or let the remote refuse a push that is not on top of its branch.
- One case is not covered: if someone rewinds the remote's branch after this checkout fetched it, a notes push on top of the old fetch puts back the removed commits, code included, which the guard never sees. Checking the remote itself would put a network call in every push the hook checks; a rewind of a live branch is rare and done by a person, so this stays a known limit.
- The guard checks names and modes, not contents: a note is never run by the kit, so its contents are not reviewed.
- Only agents' shells are guarded, as before; a person's own pushes are untouched.

Evidence: hooks/bash-guard.sh (`notes_only`), tests/agent-hooks.test.ts, README "A raw push to a live branch is stopped"; chat docs/adr/0002-notes-land-directly-code-stays-reviewed.md.
