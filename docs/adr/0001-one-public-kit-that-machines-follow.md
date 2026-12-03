# One public kit that every machine follows

The kit lives once, in this repo, and every project runs it through a small launcher that hands each command to the machine's own copy, which `kit update` keeps in step with this repo's `main` (every 15 minutes through a timer since 2026-10-29, commit 74a300e). So whatever is released to `main` reaches every project within the update interval, and a rule is changed in one place only. The repo is public, so a machine without a copy (GitHub Actions, a new laptop) can fetch it without a token.

## Consequences

- A release to `main` reaches every project within minutes, so `main` only takes `dev` through a release, and a kit branch is tried in a project with `KIT_HOME` before it lands.
- Nothing secret or bought may ever be written into this repo (see [0002](0002-paid-skills-are-named-never-copied.md)).

Evidence: README, "Every command then goes through the launcher"; AGENTS.md, "This repo is the kit"; commits fa6b316 and 74a300e.
