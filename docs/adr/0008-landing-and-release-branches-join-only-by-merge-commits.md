# Landing and release branches join only by merge commits

A release lands on the release branch as a merge commit, and the release branch's own commits come back to the landing branch only as a merge made by the kit (TOOLS-325, 2026-11-17). Nothing lands outside `kit pr`, including a merge someone made by hand, which goes through review, the second look and CI as it was made (TOOLS-341, 2026-11-19). We chose merges over rebases or copied commits so the release check can tell for certain that everything live is also on the landing branch.

## Consequences

- History has extra merge commits, and a sync is never a fast-forward.
- A branch that holds its own work is told to start a new branch instead of being synced.

Evidence: commits 864734a, 243b8fa and 22a3fc3 (TOOLS-325); commits b82e3da and a058dee (TOOLS-341).
