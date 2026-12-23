# Kitchen extras: <project>

Copy to `docs/agents/kitchen-extras.md`, name it in `scripts/agents/kit.json` as
`"rulebookExtras": "docs/agents/kitchen-extras.md"` and keep only the lines this project needs.
`scripts/agents/kit rulebook` prints the shared rulebook, then this file. Where they differ, this
file wins.

## Branches, checks and the shared file

- **Landing branch `<land>`, release branch `<release>`** (`branches` in `scripts/agents/kit.json`).
  The push guard reads only `branches.release`: a landing branch that deploys on every push needs
  `"release"` set to it in `scripts/agents/kit.json`, or an agent's raw `git push` to it is not stopped.
- **Notes list** (`directPush.paths`, like `["**/*.md"]`), or none: the files an agent may push straight to the
  release branch without `kit pr`, only where `land` equals `release`. Code, scripts and build files never count as notes.
- **Checks:** the commands in `checks` (`check`, `lint`, `test`) and when each runs.
- **Own check commands** (the `commands` folder): which to run for which change.
- **Shared file:** the file the weekly sweep watches for growth (`sharedFile`), or none.
- **Sweep paths:** the folders (or single files) that hold this project's code, which the weekly sweep
  reads (`sweepPaths`, like `["src", "public"]`; `"."` is the whole project). Without it the sweep reads
  `src`, `worker`, `shared` and `scripts`. The sweep warns when the folders it reads hold no code outside
  `scripts/agents/`.
- **Docs the shared rulebook names:** where this project keeps its runner guide, issue tracker
  guide, UX rulebook and routines, or that it has none.

## Visible changes

- **Feature list** (`featureList`) and the user-level check (`kit ux`), or none.
- **Screenshots:** how to shoot today's screens and a visible change.

## After a merge

- The after-merge step (a preview deploy and its `RESULT:` line), or none; where Lex tries a change.

## Release

- The release steps after `kit pr --release` (a direct project, `branches.direct`, has no such step: its steps
  follow the merge into <release>), the first-hour check, and where the live version is recorded.
- **First step of the live deploy command:** `scripts/agents/kit release-check &&` before the deploy
  itself (nothing unsaved, HEAD exactly `origin/<release>`, its newest landing reviewed); a preview deploy needs none. A lead who
  must deploy past it runs `scripts/agents/kit release-check --waive "<reason>"` and then the deploy's
  own steps. A deploy that uploads a built folder builds it in the same command, as ignored files
  are not checked.

## Other

- Anything else only this project does: out-of-bounds folders, sibling projects, its history links.
- **Pins:** a `| Builder, every build |` or `| Review, every change |` row here (same columns as the
  shared Who cooks table) replaces that pin for this project; `kit brief` reads it.
