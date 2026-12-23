<!-- /work-issues stage file; stage map in ../SKILL.md. A bare §N points into the file holding that section. READ IN FULL at stage entry. -->

## Gotchas

- **A pushed branch with no PR is a live lane**, as is a worktree holding
  unpushed commits — the window only the claim covers (§2 owns the probes).
- **The filer may already have classified the issue**: a `Session-fit: next` body
  names the cycle it needs, so take it only if this run can pay, saying why in
  the claim (#1791).
- **Never merge a PR whose destroy path is unverified, and never bypass
  `/run-integ`** (§8-c owns what COUNTS as one).
- **A Bash cwd silently drifts back to the main tree between calls, and PARALLEL
  calls share one shell** (one call's `cd` can win the other's): prefix every
  verification command with `cd <worktree> &&`, use `git -C <lane tree>`, and send
  a `git switch` ALONE (addressing rules: `references/launch-mode.md`).
  - **A KILLED or REFUSED call is a reset trigger that also lies about the
    filesystem**: a refusal aborts the WHOLE call, so a later `cd`'s `mkdir`
    never ran — run `pwd`. A BACKGROUNDED call starts from the session cwd
    too: EDIT by absolute path.
  - **Its worst form is a FALSE GREEN**: a check run from the main tree passes
    on unmodified `main`; a short test COUNT calls for a `pwd`, not a pass.
  - **After a stray main-tree edit the obvious repair is refused** (`git
    checkout` trips `dirty-path-restore-gate`): re-apply the edit in the
    worktree by ABSOLUTE path, then
    `git -C <main> stash push -m <label> -- <path>`, dropping that stash only
    once `stash@{0}` is yours.
- **An EMPTY test-file list runs the FULL suite; an UNSPLIT one matches no
  file** — a lane's run and the parent's own alike: `$(grep -rl ...)` matching
  nothing, or a zsh substitution aborted by an unquoted glob
  (`--include=*.test.ts`: "no matches found"), leaves a bare `vp test run`, and
  zsh passes a bare `$FILES` as ONE argument. Quote globs, join the list onto
  ONE line (a newline inside `bash -c` starts a new command), and use ONLY:
  `FILES=$(grep -rl ... | tr '\n' ' ')`, then
  `[ -n "$FILES" ] && bash -c "vp test run --maxWorkers=2 $FILES"`. Over 20
  files is never run locally: push and read the PR's CI (#8391).
- **An IN-PLACE run ends with its lane branch still reading as unmerged**, since a
  squash-merged branch stays ahead of `origin/main`. Removing that worktree is
  forbidden (SKILL.md "Launch mode"): confirm the PR is MERGED and clear the tree
  only by LEAVING the lane branch (§9's IN-PLACE arm).
- **AWS credentials expiring mid-run PAUSE the run**: ask the maintainer to run
  `aws-relogin` (never `aws login` or written keys) and arm a background
  until-loop on the probe below. Expiry (or a session over ~12 h) may refuse
  only Cloud Control, CloudFormation (describe answers), SSM instance
  associations and calls a service forwards (an ELB listener's ACM certificate:
  bare `AccessDenied`; DataSync writing a secret or reaching FSx; ElastiCache
  reading S3; a denied `iam:CreateServiceLinkedRole` the policy simulator
  allows), not STS/EC2/S3/Logs. On a token or caller-credential refusal, or any
  of these, run
  `aws cloudcontrol list-resources --type-name AWS::EC2::PlacementGroup
  --region us-east-1` first (#7132). Its pass does not clear
  a FORWARDED call: re-run that after `aws-relogin` before calling it a cdkd bug
  (#8938). The PARENT runs it before DISPATCHING any AWS lane and its OWN first
  CC measurement — `sts get-caller-identity` passes on expiry
  (#8105); a lane brief before EACH phase, with a stop on "security token
  invalid" (#7538).
- **A usage-limit interruption need not end the run: leave a one-shot checkpoint
  at the reset time**, scheduled when the limit is ANNOUNCED.
- **Qualify every published issue/PR reference as `owner/repo#N`** — a bare `#N`
  renders against whichever repo reads it.
- **A `SendMessage` answering "queued" (or `Resuming agent`) is NOT delivery** —
  a lane STOPPED (at merge-ready, or on a question mid-round, #5719) drains no
  queue and may hand back unaware: re-send, confirm in the TREE.
- **An agent KILLED by a usage limit or a 429 keeps its context — `SendMessage`
  it, never re-dispatch**, and tell it its OWN reviewer subagents died too: only
  it can resume them. A HOST RESTART may kill it outright (`SendMessage` first,
  re-dispatch on its tree only if it cannot answer) and wipes the scratchpad:
  rebuild any helper kept there.
  **Read the TREE and the DIFF first** (an unpushed commit survives): the agent
  may already have committed, pushed and opened the PR, and **uncommitted changes
  there may be the round's real fix, not an abandoned probe**; §5-g covers one
  that finished quietly. One killed MID-INTEG also owes, before the resume: no
  `pgrep -fl verify.sh` hit whose cwd (`lsof -a -p <pid> -d cwd`) is inside its
  tree, a clean `/run-integ` step 4 scan for its fixtures, and its tree's HEAD
  against the pushed branch.

## Important existing rules this skill leans on

- **AGENTS.md's standing rules apply unchanged** — PR-only changes, worktree
  placement, unit tests with every fix, squash merges, English-only published
  artifacts, untrusted content (§0).
- **Drive each lane to MERGED, not to "pushed"** — §9 is the finish line for a
  LANE, §10 for the RUN; low context is no NOT-CLOSEABLE excuse.
- **Wrap with Remaining-work + State + Session-close** (`AGENTS.md`; its scope
  rule excludes triaged-but-not-picked issues).
- **Classify every deferral `now` / `next` the moment you defer it**, in the
  issue body (fields: `AGENTS.md`; test: §5-f).
- **This flow parks a LOT; the State line says where**: lane
  subagents, `gh pr checks --watch` and `/run-integ` are all **WAITING**, one
  line each naming its signal; STOPPED only when every lane is merged.
- **A user decision (a lane's or a triaged issue's) goes through
  `AskUserQuestion`, never prose**, which ends the turn as STOPPED. It is CHAT,
  so in the USER's language, and it states the problem and each option's fix in
  plain words plus what CloudFormation / the AWS CDK CLI does for the same
  shape, where one applies, what sibling providers do, SURVEYED not recalled
  (#5699), and which option you recommend as the ideal tool behavior and why;
  without those the maintainer asks back instead of choosing (#2868).
  Until it is answered, its answer stays out of every public text, and a reply
  that asks back is no answer (#5637).
  Everything else you decide.
