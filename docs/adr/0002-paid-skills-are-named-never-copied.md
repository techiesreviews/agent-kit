# Paid skills are named, never copied

The kit names the skills a step should use, with its own one-line fallback, and never copies a skill's text into this repo, its commits or its test fixtures (Lex, 2026-10-29). Bought skills stay on the machine that holds them; because the kit is public (see [0001](0001-one-public-kit-that-machines-follow.md)), copying one would publish it. A guard checks every pull request for skill text.

## Consequences

- A machine without a named skill still works from the fallback line, so the kit never depends on a skill being installed.
- Rules that come from a skill are written in the kit's own words, never quoted.

Evidence: AGENTS.md, Standards, "Paid skills never go in this repo"; commit 6c53f32 (2026-10-29).
