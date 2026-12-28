---
name: tla-sync
description: Review whether the TLA+ models in specs/tla/ still match the code they cite after this branch's changes, update them when they are behind, and set the `tla-sync` markgate marker on a PASS. Run when tla-sync-gate blocks a merge, or before opening a PR that touches a cited file.
---

# TLA+ model sync review

The `tla-sync` gate (`.markgate.yml`) holds `gh pr merge` while this branch
changes a file the models cite, until this review passes. Trace validation in
CI (`specs/tla/run.sh trace`) already checks the lock and journal models
against the code paths their harnesses drive; this review covers the rest.

## Steps

1. **List the in-scope delta**:
   `mise exec -- markgate status tla-sync --explain` (the `scope:` block is on
   stderr). Every file there needs a verdict; step 3 applies to a model file
   in the list too.
2. **Map each file to its model**: the "Cited files" block in each model's
   header (`specs/tla/*/Cdkd*.tla`, not `*Trace.tla`; a file may be cited by
   more than one).
3. **Review each file against each model citing it** — read the branch's diff
   of that file (`git diff origin/main...HEAD -- <file>`) and the model's
   actions that cite it. Answer, with a `file:line`:
   - **Reflected?** Does a changed behavior (an S3 call, its condition, an
     ordering, an await between writes, a retry, a give-up) appear in
     the model's actions? If the model is now wrong, update it, re-run its
     configs, `BUG_CONFIGS` witnesses included (CI skips them), by
     `specs/tla/run.sh one <model>/<config>`, never `ci` / `bugs`, and re-point
     each `file.ts#symbol` citation the diff renamed or moved, never to a line.
   - **Unexercised path?** Does the change add a path the trace harnesses
     (`tests/unit/state/lock-trace.test.ts`, `journal-trace.test.ts`) never
     drive? Either extend the harness or name the path in the verdict. A new
     S3 write or AWS call in the journal's area needs a `JournalEvent` and a
     `CdkdJournalTrace.tla` mapping, then `run.sh trace` on fresh traces
     (`specs/tla/VERIFICATION.md`, "Trace validation").
   - **New vocabulary?** An S3 call on a key the model lacks, or a new protocol
     step (a read-modify-write, a second object), is a model change,
     not a comment.
   - **Invariants still intended?** If the change alters what the code
     promises (a refusal becomes a warning, a fence moves), the invariant must
     follow, and a config's CI / bug classification in `run.sh` with it.
   - **Property tests and MBT follow?** Apply `specs/tla/README.md` → "When
     one technique misses, the next step". A new invariant gets a property
     twin. A bug fix outside a model's abstraction extends the model with a
     `-prefix` witness. A model change regenerates `run.sh mbt <model>` and
     maps any new label (`VOCABULARY`), then runs the model's `<model>-mbt.test.ts`.
     A mutation of the fix must fail both the property test and MBT. How:
     `specs/tla/VERIFICATION.md`.
4. **Verdict**: PASS only when every file is reflected or genuinely
   irrelevant to its model's abstraction (say why, one line each). Otherwise
   FAIL with the list; fix and re-run from step 1.
5. **On PASS only**: `mise exec -- markgate set tla-sync` from this worktree,
   and put a verdict line for EVERY file step 1 lists at that sha in the PR
   body under "TLA+ sync" (#9453).

Never set the marker to get past the hook; a rebase that only moved offsets
is re-set without a review (work-issues `verify.md` §8-b). A file that is in scope but
unrelated to every model is removed from both the model's "Cited files" block
and `.markgate.yml`'s `tla-sync.include` in a reviewed change
(`tests/unit/scripts/tla-sync-scope.test.ts` keeps the two consistent).
