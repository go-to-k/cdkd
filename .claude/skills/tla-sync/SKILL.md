---
name: tla-sync
description: Review whether the TLA+ models in specs/tla/ still match the code they cite after this branch's changes, update them when they are behind, and set the `tla-sync` markgate marker on a PASS. Run when tla-sync-gate blocks a merge, or before opening a PR that touches a cited file.
---

# TLA+ model sync review

The `tla-sync` gate (`.markgate.yml`) holds `gh pr merge` while this branch
changes a file the models cite, until this review passes. Trace validation in
CI (`specs/tla/run.sh trace`) already checks the lock model against the code
paths its harness drives; this review is for what it cannot see.

## Steps

1. **List the in-scope delta**:
   `mise exec -- markgate status tla-sync --explain` (the `scope:` block is on
   stderr). Every file there needs a verdict; a model file in the list means the
   models changed and step 3 applies to it as well.
2. **Map each file to its model**: the "Cited files" block in the header of
   `specs/tla/lock/CdkdLock.tla`, `journal/CdkdJournal.tla`,
   `dag/CdkdDag.tla`, `traits/CdkdTraits.tla`,
   `rollback-order/CdkdRollbackOrder.tla` (a file may be cited by more than one).
3. **Review each file against each model citing it** — read the branch's diff
   of that file (`git diff origin/main...HEAD -- <file>`) and the model's
   actions that cite it. Answer, with a `file:line`:
   - **Reflected?** Does a changed behavior (an S3 call, its condition, an
     ordering, an await between two writes, a retry, a give-up path) appear in
     the model's actions? If the model is now wrong, update it, re-run
     `specs/tla/run.sh ci` (and `bugs` for a model with bug configs), and fix
     every citation line number the diff moved.
   - **Unexercised path?** Does the change add a path the trace harness
     (`tests/unit/state/lock-trace.test.ts`) never drives? Either extend the
     harness or name the path in the verdict.
   - **New vocabulary?** An S3 call on a key the model does not have, or a new
     protocol step (a read-modify-write, a second object), is a model change,
     not a comment.
   - **Invariants still intended?** If the change alters what the code
     promises (a refusal becomes a warning, a fence moves), the invariant must
     follow, and a config's CI / bug classification in `run.sh` with it.
4. **Verdict**: PASS only when every file is reflected or genuinely
   irrelevant to its model's abstraction (say why, one line each). Otherwise
   FAIL with the list; fix and re-run from step 1.
5. **On PASS only**: `mise exec -- markgate set tla-sync` from this worktree,
   and put the per-file verdicts in the PR body under "TLA+ sync".

Never set the marker to get past the hook. A file that is in scope but
unrelated to every model is removed from both the model's "Cited files" block
and `.markgate.yml`'s `tla-sync.include` in a reviewed change
(`tests/unit/scripts/tla-sync-scope.test.ts` keeps the two consistent).
