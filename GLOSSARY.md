# Agent Kit

Agent Kit is the one shared set of rules, commands and guards that every coding agent uses in every one of Lex's projects. It turns a card on the board into a checked, reviewed and landed change, and keeps the people and agents involved to the same road.

## Language

### People and roles

**Lex**:
The owner of every project and the head chef of the kitchen; he decides what waits for him and gives the go for a release.
_Avoid_: user, client

**Lead**:
The agent that directs a card's work, writes to the board, talks to Lex and may waive a finding.
_Avoid_: orchestrator, manager

**Builder**:
An agent thread that builds one card from its brief and reports back to its lead; it never writes to the board.
_Avoid_: helper, worker, child

**Fleet**:
Any agent, as opposed to Lex; a card's next step names one of the two.
_Avoid_: bots, the team

**Reviewer**:
The agent that checks a builder's change without editing it; it is never the agent that built the change.
_Avoid_: critic, checker

### The road

**Road**:
The fixed order every change follows: card, grill, prototype, build and prove, land, Lex tries it, his go.
_Avoid_: pipeline, process, stations

**Grill**:
The question round with Lex about a card, held before any build, in the card's own desk thread.
_Avoid_: interview, review day

**Prototype**:
A throwaway show-and-tell of anything Lex will see or click, which he tries and approves before the build starts.
_Avoid_: mock-up, demo

**Proof line**:
One line per "Done when" check that says what was really tried on the real thing and what happened.
_Avoid_: test result, evidence summary

**Done when**:
The two to four checks on a card that say when its work is finished.
_Avoid_: acceptance criteria, definition of done

### Cards and briefs

**Card**:
One piece of work on the Orbit board, kept short, with its history in dated comments and its parts as sub-tasks.
_Avoid_: ticket, issue, task

**Ticket file**:
A card kept as a file inside a project that has not yet moved to the Orbit board; the one place "ticket" stays, besides command names.
_Avoid_: card file

**Desk thread**:
The conversation thread where Lex answers the questions for one card or one topic.
_Avoid_: chat, desk

**Brief**:
The written order a builder builds from, made only by the kit from the card and its comments, and marked so a guard can tell it is genuine.
_Avoid_: prompt, instructions

**Claim**:
Taking a card for one owner, so no second agent builds it at the same time.
_Avoid_: lock, assign

### Review

**Review loop**:
The rounds of review and fixing a change goes through before it lands, scheduled by available machine resources with full standards on every round.
_Avoid_: review cycle

**Fix round**:
One round of fixing what a review found that was worse than a nit; rounds continue while resources allow until only nits remain or a lead waives named findings.
_Avoid_: iteration, pass

**Finding**:
One problem a review names, with an id and a severity: blocker, should or nit.
_Avoid_: comment, issue

**Ledger**:
The table in a pull request that lists every finding with its severity and what became of it.
_Avoid_: findings log

**Decline**:
A builder's choice not to fix a finding, with the evidence for why, written in the report and the pull request.
_Avoid_: reject, ignore

**Waiver**:
A lead's decision to land a change with a named finding still open; only a lead may give one.
_Avoid_: override, skip

**Second look**:
The extra review by a different model that every pull request gets on its way to landing, or a note that it was skipped and why.
_Avoid_: second opinion, second review

**Tier**:
How much checking a change needs, chosen from what it changes; a change to documents alone needs the least.
_Avoid_: level, size

**Visible change**:
A change to anything a person sees, which must be tried on the screen before it can land.
_Avoid_: UI change, front-end change

**UX check**:
The kit's try-out of a visible change on the screen, which must be fresh before such a change lands.
_Avoid_: visual test, screenshot test

### Landing and release

**Land**:
Merging a checked change into the project's landing branch, always through the kit and never by hand.
_Avoid_: merge, ship

**Landing branch**:
The branch where finished, checked work collects; it must always work.
_Avoid_: dev branch, integration branch

**Release branch**:
The branch that is live; only a release puts work on it.
_Avoid_: production branch

**Release**:
Moving the landing branch's work onto the release branch after Lex's go.
_Avoid_: deploy, ship it

**Direct project**:
A private project whose landing branch and release branch are the same, so a change goes live when it lands and needs no separate go.
_Avoid_: main-only project

**Notes list**:
The kinds of file a project lets an agent push straight to the release branch without `kit pr` (`directPush.paths` in its kit settings); the guard's named kinds of code, script and build file never count as notes.
_Avoid_: allowlist, docs bypass

**Release check**:
The check before a release that nothing unsaved or unlanded is about to go live.
_Avoid_: preflight

**Sync**:
Bringing the release branch's commits back into the landing branch, so the two never drift apart.
_Avoid_: back-merge, rebase

**Rollback**:
Undoing a release that went wrong.
_Avoid_: revert, hotfix

### Safety

**Key lock**:
The guard that keeps a builder or reviewer from reading the machine's secret key files while it works.
_Avoid_: sandbox, jail

**Keyed step**:
A step that needs a secret key, such as reading the board or opening a pull request; a locked builder leaves it to its lead.
_Avoid_: privileged step

**Write fence**:
The guard that lets a locked build write only to its own checkout and its own run state; the rest of the machine stays read-only.
_Avoid_: write lock

**Clean room**:
The sealed space where a lead's keyed git step, such as a push, runs without seeing any checkout, so nothing a build left behind can run with the keys.
_Avoid_: git guard

**Paid skill**:
A skill that was bought and may be named but never copied into any repo.
_Avoid_: premium skill, private skill

### Routines

**Board drive**:
The schedule that reads the board every two hours, checks the builder threads, restarts stalled work and opens desk threads.
_Avoid_: heartbeat, factory

**Weekly sweep**:
The weekly look over all projects for drift, stale work and lessons from the past week.
_Avoid_: audit, cleanup

**Sweep paths**:
The folders (or single files) holding a project's own code, which the weekly sweep reads for file sizes and hand-typed CSS; set as `sweepPaths` in the project's kit settings.
_Avoid_: scan roots, source dirs

**Scoreboard**:
The count of how the kit's work went: what landed, what bounced and what repeated.
_Avoid_: metrics, dashboard

**Repeat finding**:
A finding that reviews keep raising across changes, which the kit turns into a rule so it stops coming back.
_Avoid_: recurring bug

### Settings and rulebook

**Kit**:
This repo: the one copy of the rules, commands and guards that every project runs.
_Avoid_: toolkit, framework, scripts

**Machine copy**:
The kit as it is installed on one computer, kept in step with the kit's live branch.
_Avoid_: local kit, cache

**Launcher**:
The small entry point inside each project that hands every command to the machine copy.
_Avoid_: wrapper, shim

**Rulebook**:
The house rules for the road, who decides what, and which models build and review; also called the kitchen.
_Avoid_: handbook, policy

**Extras**:
A project's own additions to the rulebook, which win over the shared rules where they differ.
_Avoid_: overrides, local rules

**House style**:
The shared rules for how anything a person sees should look and behave.
_Avoid_: design system, style guide

**Easy to undo**:
A choice the kit may make on its own with a sensible default, because changing it later costs little.
_Avoid_: safe default

**Hard to undo**:
A choice that waits for Lex, because changing it later is costly.
_Avoid_: risky change

**Old factory**:
The kit's earlier set of self-running build commands, cut in favour of builder threads.
_Avoid_: legacy kit
