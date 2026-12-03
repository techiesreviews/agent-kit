# Repeat findings

Review findings that came back on two or more cards, and the check that covers each. The first list (TOOLS-515) counts
the review records of agent-kit, the Native Site Editor, script-editor, techies-prompter, video-review and camframe in
the month before 2026-12-02. New rows come from the retro step of the rulebook's
[Review loop](kitchen.md#review-loop): after each card, "how do we never have to say this again?".

## The guard

`kit pr` runs `repeat-guard.mjs` in every project on the lines a branch adds, right after the skill guard, and stops
on a hit before the tests, lint and review. Run it alone with
`node "$(scripts/agents/kit --home)/repeat-guard.mjs" --base origin/<land branch>`.

- A deliberate case passes with a comment on that same line saying why. The guard sees only that a comment is there
  (any `//`, `/*` or `<!--`), not what it says: the review still reads the reason.
- `repeatGuard.skip` in `scripts/agents/kit.json` lists repo paths (files or folders) the guard leaves out, such as a
  test that holds made-up findings.
- A release, or a sync with the release branch, skips it: each change it carries passed on its way in.
- A new check is one entry in `repeatChecks` (its rule, the files it reads, what it finds and the fix), with a test in
  `tests/repeat-guard.test.ts`. A finding a pattern cannot catch can become a lint rule, a kit check or a doctor item.

## The list

| Finding that came back | Seen on | Check |
| --- | --- | --- |
| A catch that throws the error away (`.catch(() => {})`, an empty `catch {}`) | 12 branches in 6 projects | `repeat-guard.mjs`: `silent-catch` |
| A fixed wait in a test (`waitForTimeout`) instead of waiting on what the page shows | 3 to 6 branches | `repeat-guard.mjs`: `fixed-wait` |
| A removed focus outline with no focus ring in its place | 5 branches in 2 projects | `repeat-guard.mjs`: `focus-outline` |
| A ticket closed without evidence | 21 branches | already a check: the evidence lines `tickets.mjs` reads |
| A test that touches the real home folder | 7 branches | already a check in agent-kit's CI: `npm run test:kit-clean` |
| Words a person cannot follow | 115+ citations | judgement: stays a review point |
| Docs left out of date by a change | 65 branches | judgement: stays a review point |
| A proof or a write that does not survive an await, a race, a stale read | about 75 citations | judgement: stays a review point |
| A screen that does not work on a phone | 20 citations | judgement: stays a review point |
