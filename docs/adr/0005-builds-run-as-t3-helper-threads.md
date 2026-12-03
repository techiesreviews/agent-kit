# Builds run as T3 helper threads, not the old factory

Every build runs as its own T3 helper thread in its own worktree, started by the lead with the kit's brief (Lex, 2026-11-13). The kit's earlier self-running factory (`kit slice`, `kit fix`, `kit next` and `kit heartbeat`) was cut on 2026-11-15 in the second trim release of TOOLS-235, after Lex approved the trim on 2026-11-14. Each old command name now fails and says where its job went, and the Board drive schedule took over the regular check of the helper threads.

## Consequences

- The lead, not the kit, decides when a build starts and talks to Lex; helpers never write to the board.
- Bringing the factory back would mean rebuilding the commands and their guards, not switching a setting.

Evidence: docs/kitchen.md, "Builds run as T3 helper threads" and the note on the old factory; commits c55e67e (2026-11-13) and e269c23 (2026-11-15).
