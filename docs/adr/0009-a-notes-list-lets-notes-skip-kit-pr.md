# A notes list lets notes skip kit pr

The push guard refuses every agent push to a project's release branch and sends it through `kit pr`. A project made mostly of notes (the chat repo: rules, plans, YouTube project files) then needs a card and a review for every note, and a machine where `kit pr` cannot run (LexTop on Windows) cannot land anything. Chat ADR 0002 (Lex, 2026-12-10: "A") decided that notes land directly and code stays reviewed (TOOLS-578).

So a project may set a notes list, `"directPush": { "paths": [globs] }` in `scripts/agents/kit.json`. A push to the release branch passes the guard only when it is a lone `git push <remote> <branch>`, without force, of a commit on top of the remote's branch, and every file changed in the whole pushed range matches the list and is not code or a script. Without a list every project behaves as before.

## Considered

- Turning the guard off for a project: no safety net for code.
- A separate board for notes: slower for plain notes, and a machine without `kit pr` still could not land.

## Consequences

- Code and scripts never count as notes, whatever the list says: the code extensions, `scripts/`, `automations/`, `hooks/` and `tests/` folders, any `kit.json`, dotfiles and dot-folders, links, submodules and executable files. A wide list cannot let them through.
- The list that counts is the one on the remote's branch, read from this checkout's last fetch, so a list added or widened in a checkout lands through `kit pr` first. A stale fetch can only refuse a push the remote would take, or let the remote refuse a push that is not on top of its branch.
- The guard checks names and modes, not contents: a note is never run by the kit, so its contents are not reviewed.
- Only agents' shells are guarded, as before; a person's own pushes are untouched.

Evidence: hooks/bash-guard.sh (`notes_only`), tests/agent-hooks.test.ts, README "A raw push to a live branch is stopped"; chat docs/adr/0002-notes-land-directly-code-stays-reviewed.md.
