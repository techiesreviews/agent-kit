# Renamed rulebook headings keep their old anchors

Projects link into the rulebook by heading, and their own tests check those links against the kit they run. So a renamed heading keeps its old anchor beside the new one, and no project's checks fail because the kit was edited (commit deb8e1f, 2026-10-29). The 2026-11-15 rulebook trim, which folded the twelve stations into the road's seven steps, kept every old anchor the same way (commit 63c717c).

## Consequences

- Old anchors pile up in the rulebook over time; removing one needs every project that links to it changed first.

Evidence: AGENTS.md, the line on projects linking into `docs/kitchen.md` by heading; commits deb8e1f and 63c717c.
