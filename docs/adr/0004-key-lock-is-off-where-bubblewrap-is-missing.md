# The key lock is off where bubblewrap is missing

Builders and reviewers run behind a key lock that hides the machine's secret key files from them (TOOLS-285, 2026-11-15). The lock depends on bubblewrap, which exists only on Linux. On macOS and Windows the kit runs unlocked and says so in the run's log and in `kit doctor`, rather than refusing to run, so Lex's Windows laptop keeps working (the lead's decision of 2026-11-16, in the TOOLS-285 fix round). On Linux a missing bubblewrap still stops the run with its install step.

## Consequences

- On macOS and Windows a builder can read key files; token variables are still dropped there. A machine that must never run unlocked can force the lock on, and then refuses instead.
- Steps that need keys (board reads, GitHub calls, deploys) stay with the lead in a locked build.

Evidence: README, "Where the key lock is off"; commits 8bc324f, b5b5641 and 502047f.
