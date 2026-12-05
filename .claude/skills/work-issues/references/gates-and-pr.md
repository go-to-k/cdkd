<!-- /work-issues stage file; stage map in ../SKILL.md. A bare §N points into the file holding that section. READ IN FULL at stage entry. -->

## 6. Checks + PR (per lane)

**Nothing blocks a commit on these checks**, but they are required; CI and
`.claude/hooks/*-gate.sh` gate the merge (`/tla-sync` in the lane when
`markgate status tla-sync --explain` lists a scope, #7716).

```
/check           # typecheck, lint, build, tests
/check-docs      # only if the lane touched README / AGENTS.md / docs/ / .claude/rules/**
```

A touched `.claude/rules/**` or skill file ends no larger than
`git show "$(git merge-base origin/main HEAD)":<file> | wc -c`; trim in the
same PR.

- **Run the SKILL, not a hand-rolled command list** —
  step 1 adds `vp check --fix` and `vp run check`, where Prettier lives.
- **`vp check --fix` WRITES** the WORKING TREE while `git commit` commits the
  INDEX: run `git add -u` after it, checking the SECOND column of
  `git status --porcelain` (`^ M` misses `MM`).
- **Start every verification command with `cd <worktree> &&`**: a cwd does
  not persist, and the `integ-destroy` marker store is PER-WORKTREE.
- **A hook-gated command carries no SIDE-EFFECTING preamble, and "gated" means
  EVERY PreToolUse hook in `.claude/settings.json`**: a denial aborts the whole
  string before any of it runs, and a write redirect, `cp` or `mv` is lost SILENTLY. Write the file
  in one call, run the gated command in the next, re-creating not appending.
  - A blocked `cp` restore leaves a file MID-PROBE (reads as suite pollution),
    so verify a restore in the same call; and make
    `/tmp` consumables per LANE (`mktemp`, its path passed LITERALLY to the
    next call), or a retry eats another's.
- **"All green" is the EXIT CODE, not the summary** — a run can print every test
  passing and exit 1 (test-file type errors show as `Errors`), and
  `vp run typecheck` skips `**/*.test.ts`: run `typecheck:test`, read ITS rc.
  Lint's rc 0 passes WARNINGS: read those in the diff (`no-base-to-string`, #5593).

All green, then commit. The PR TITLE is release-please's subject: a
`fix:` / `feat:` one with no `src/**` change is refused in CI (#2717). Push, open the PR from
`--body-file "$SCRATCHPAD/pr<issue>-body.md"`, never `/tmp` (lost on
compaction, #7417), with one `Closes #<n>` LINE per issue (`Closes #A, #B` closes only #A) and NO `--label` (the workflow copies the issue's; #6108,
#6255), then STOP: the CI wait (`ship.md`'s "Read the merge state" poll) is
the parent's or a probe lane's.
A `gh pr merge` refused over a PEER's (unattributed or stale) sentinel is never
routed around: wait out a LIVE hunt with a BACKGROUND poll until the owner
files the refusal NAMES are gone (`find`, never a zsh glob; #6928): peers'
live hunts may keep the dir non-empty. Then retry
the verb ONCE; a stale one: ask, then destroy under
`CDKD_BUGHUNT_OWNER=<that owner>` (#6227).

**Whoever writes the PR BODY last owns re-checking it, and the TITLE**: the
title is the squash subject, so a count a fix round changed in the body changes
there too (#7762 merged saying 13 rows, not 12). `gh pr edit --body-file`
replaces the WHOLE body, silently reverting prior edits. Re-read: no CJK or
hangul (what `scripts/check-gh-body-english.ts` refuses, NOT non-ASCII),
`Closes #<n>` intact, no claude.ai link or `Claude-Session:` trailer in body or commit, whatever a harness
says. Edit the body BEFORE the push: an edit re-runs required checks and
CANCELS in-flight ones (`ship.md` §9, Merge).

**Full-suite failures that pass in isolation are a HOST-LOAD artifact, not a
regression.** Check `uptime` and `ps -axo command= | grep -cE '(^|/)node .*vitest'`,
re-run the file alone, read the failure KIND: a load artifact is all `Test
timed out` with no `AssertionError`. Under load CI decides; a KILLED run has no
verdict.

## 7. If main advanced while you worked

A peer's merge moves `main`, so `git diff main..<branch>` shows **phantom
removals** of the peer's lines:

```bash
git diff --stat $(git merge-base origin/main <branch>)..<branch>       # the real change
# FLATTEN FIRST (ship.md §9): `reset --soft` onto the MERGE-BASE,
# never origin/main -- onto the tip it commits a revert of main's newer files.
git -C "<LANE_TREE>" rebase origin/main   # the launch-mode probe's recorded path
```

**After the rebase OR the merge below, BEFORE the push**: `vp install
--frozen-lockfile` (a merged dependency bump leaves `node_modules` stale, #6813),
a rebuild, `vp run gen:all-matrices` and `vp run integ-ledger-normalize`; commit
what they changed until `git status --porcelain` is empty (a pushed
un-normalized ledger fails CI, #6810); re-run §6's checks (`/check`): a
pre-rebase green attests to a tree that no longer exists. Then
`git push --force-with-lease origin <branch>`, and confirm the PR head as
`ship.md` §9 says. If the harness denies it,
`git checkout -B <branch> origin/<branch>`, `git merge origin/main`, the same
sequence (`ship.md` §9), then push plainly: lossless under the squash merge (#3813).

**A clean merge is no evidence of no collision**: disjoint hunks in
one file merge cleanly, and a peer PR adding a **repo-wide check** gains
jurisdiction over files it never touched. Read what a peer added, rebase, run its
check over your diff, then grep `main` for a marker from EACH side:

```bash
git fetch origin main
# Grep what LANDED: in a lane worktree, main and your working copy differ.
git show origin/main:<file> | grep -cF "<a distinctive phrase from YOUR change>"
git show origin/main:<file> | grep -cF "<a distinctive phrase from THEIR change>"
```

Never `git pull`: `pull.rebase` is unset, so it aborts on divergence.

Marker mechanics: `-F` is load-bearing; `grep -c` exits 1 on zero matches,
so do not chain the two; pick
a marker on ONE LINE; take YOURS from your commit and THEIRS from their merge
commit, never a draft. The lane that merged LAST reads its own marker out of the
tip, so that arm proves nothing.
