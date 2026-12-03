# Private repos land directly on main

A project in a private GitHub repo uses one branch for landing and release, so a change goes live as soon as it passes the same gates as any other change, without a separate release step or Lex's "ship it" (Lex, 2026-11-05: "yes", his own sites too). A public repo keeps a separate landing branch and release branch, and only goes live after Lex's go.

## Consequences

- Setting up a new private repo picks this on its own from the repo's visibility; an existing project is told the change but its settings are never edited for it.
- For his two websites, the lead tells Lex in plain words right after each change goes live.

Evidence: docs/kitchen.md, "Private repos land directly on main"; commit cdd4e5b (2026-11-05).
