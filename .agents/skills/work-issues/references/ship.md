<!-- /work-issues stage file; stage map in ../SKILL.md. A bare §N points into the file holding that section. READ IN FULL at stage entry. -->

## 9. Ship: merge → pull → rebuild → cleanup

The PARENT's serialization point: run your own review round on a merge-ready
lane (`verify.md` §8-i, before EVERY merge; #3906). Grant it its turn only once that round AND its
delta reviews are CLEAN, since every fix round voids an integ started beside
them (#5337). Run `/run-integ` and `gh pr merge` yourself FROM THAT LANE'S
WORKTREE — never the lane agent: integs of lanes on DIFFERENT fixtures run in
parallel (each from its own tree's `dist/` and marker), merges one at a time. The
auto-mode classifier can refuse the PARENT's calls too: any refused call goes
to `AskUserQuestion`, never a reworded retry (#4059); only
`/run-integ` step 9's one retry (marker set or ledger push) is exempt.
Ship from a SECOND sibling on the PR's branch while that tree holds a follow-up
or another PR's branch (gates read the CWD, #8230)
(`git -C <MAIN_CHECKOUT> worktree add .claude/worktrees/<name> <branch>`,
then `mise trust` in it: untrusted, markgate lists no scope and `tla-sync-gate`
refuses, #8149), running BOTH the integ and the merge there. An integ starts in a
lane's tree only once that lane reports STOPPED, and no fix brief goes to it
until `verify.sh rc=` prints (#8391) nor, while `autoMergeRequest` is non-null,
before the ledger bullet's GraphQL disarm (#8547). A `src/**` fix
round DURING an integ edits a `--detach` sibling, never the integ's tree, not
even commit-without-push (the marker hashes that tree's delta, not the sha its
`dist/` ran, #6475), pushes
`HEAD:<branch>` (bash reads `verify.sh` live), and fast-forwards the integ's tree
before the marker, re-running an integ the fix touches. Never two
merges at once, nor two integs on the SAME fixture (one stack name, one state
prefix, #6048): queue
the later lane behind the earlier one's merge and rebase it. A
merge during another lane's integ is allowed but moves `main` under it (#4864): before ITS merge, re-read its marker per `verify.md` §8-b and
re-run if main changed a scoped file it changes or code its fixture
exercises. A fixture fix blocks no other lane.
**Every integ in flight across lanes is ONE parallel set under `/run-integ`
step 4** — its isolation rules are not per-lane:
- a `SAFETY NOTE` fixture gets its OWN region;
- a `cdkd gc` or `custom-resource-provider` fixture runs ALONE (`/run-integ` step 4);
- `local-*` fixtures run one per HOST: `/run-integ` step 10 and many `verify.sh`
  traps remove EVERY `cdkd-local-*` container, run-task pins a subnet (#6353);
- every PR's set leaves the shared defaults from its FIRST run, not after a
  collision: its own buckets (`cdkd-state-iso<PR>-<acct>`, a reader or planter
  `cdkd-state-iso<PR>-<n>-<acct>`, by `/run-integ` step 4's bootstrap and `cls3`),
  and a region other than `us-east-1` wherever step 4's region pick and
  `verify.sh` allow one (pins: `grep -nE '^REGION="us-east-1"|"us-east-1" *\]'
  verify.sh`, an `if [ ... = "us-east-1" ]` branch is none; a pinned fixture keeps it and
  step 4's live-peer wait). A peer session shows no lock between its runs nor
  from another host (#5104 is why readers fail closed); a hard-coded global
  name (an IAM role) collides in any region (step 4's probe);
- cap fixtures in flight per region at what the account's VPC / EIP / NAT
  quotas carry, else spread across regions;
- a building fixture runs alone in its tree (`/run-integ` step 1's grep,
  per fixture ADDED, #6438).

The PARENT checks all six before granting each further lane's integ. For ANY
wait the user can see (CI, integ, a lane), tell its ETA and queue unasked, at its start and every ~30 min (#6762).
A subagent running a turn's
integs, marker and ledger has no interim report: a handback ENDS it until a `SendMessage`
(#5245); only the `.live` Monitor below shows progress. Its brief
makes marker and ledger due once the last PID
exits — a no-edit brief still names the ledger row it owes (#6332); while the
lane's branch holds UNPUSHED commits the runner commits nothing and writes the
rows to `<scratch>/integ-<PR>.rows` by step 11's `printf` alone (TAB-joined,
the MEASURED `duration_s`: a space-joined name or `0` fails the merge-time
normalize, #6852); the parent appends them per `/run-integ` step 11 (normalize,
commit) after its own push (#6610), or in the last PR of several queued —
names only fixtures `ls tests/integration/` lists in the PR's OWN repo, PASTES `/run-integ` step 5's block
with its `<region>` / `<bucket>` filled (#5150) —
for the runner to run AS WRITTEN and UNWRAPPED in ONE launch call per fixture (its `wait` works only in the
shell that ran the `&`), never step 5's SET loop (zsh leaves `set -- $p` unsplit;
the brief QUOTES this ban, #6438) under the PARENT's budget from that block, named per
fixture (never the runner's own, #5657), take each
verdict from that fixture's stdout file's `verify.sh rc=` line
(#5519), wait on ONE command exiting with that PID — hand back only after
every wait it started (integ, rx, CI) exits (#7506) — and stop every
background Monitor before the final report (#5413), bans attribution
lines in the ledger commit (#5104), sets no env var beyond `AWS_REGION`,
`STATE_BUCKET` and what the fixture's `verify.sh` header documents, keeps its logs and scripts in a lane-unique `<scratch>/<lane>/` (#7883), relaunches (stdout under a NEW name, `.run2.log`; never `rm` by glob)
only after `pgrep -f verify.sh`
plus each PID's cwd (`lsof -a -p <pid> -d cwd`) shows no `tests/integration/<fixture>` (#5695), and STOPs on an unreadable state record (`/run-integ` step 7). A FAIL names the file EMITTING its message (`grep -rlF` a `${}`-free fragment over `src/`
and the fixture): the PR is blamed when that file is in its diff — unless that file
only WRAPS an AWS error code, naming the call, not the cause (AWS's text: CloudTrail
`errorMessage` (lags), else a `--region` replay, deleting what it makes, #6079): CloudTrail's
create/delete sequence for that resource decides blamed vs cleared (a race
already on `main`, #5744) — cleared when the grep hits only outside the diff,
else UNATTRIBUTED (#4981). Size it for ONE context (§8-d probe alone, then
batches), each run's fixture,
`pid=<N>` (bare digits), log, state
prefix appended as a line to `<scratch>/integ-<PR>.live` at launch. BEFORE
dispatching, the PARENT greps every `<scratch>/integ-*.live` and every runner
brief still out for the fixture (a lock exists only once a deploy starts: two
runners got `route53` at once, #7683 batch 9), runs `/run-integ` step 4's live-lock check and lists
open PRs touching each fixture: a held one gets a lock watcher, not a runner
(#5190). An open peer PR changing `src/` the lane's new arm RELIES ON or exercises
merges first, and the lane rebases before its integ (#6673). The PARENT Monitors those PIDs (`timeout_ms` 1800000,
re-armed on expiry; in `bash -c`: zsh won't split `$pids`),
read only from each line's `pid=` field (`grep -oE 'pid=[0-9]+'`),
`SendMessage`s the runner as each exits, and alarms when no PID has run for 15
min unreported.
A stand-down lands on the NEXT tool round: `TaskStop` it once its PIDs exit.
The PARENT fixes a cleared FAIL whose fixture main outgrew (a narrowed IAM
policy missing a call main added) in its OWN PR from a sibling worktree, merged
first; the lane then rebases and re-runs (#6782).

- The `integ-destroy` marker is read from the tree the command runs in, so a
  merge from the main tree consults the WRONG store (#2363); read
  it by hand with `mise exec -- markgate`, as PATH's may predate `hash: diff`. Its
  `hash: diff` covers this branch's delta against `origin/main`, so run the
  integ AFTER the flatten/rebase below (`verify.md` §8-b says which
  rebases stale it). While a scoped file this branch changes is busy on `main`
  (#4183), run the set as ONE parallel batch (building fixtures per
  `/run-integ` step 1), then set the marker, record, push and merge without
  starting other work between them (the Merge bullets below still apply).
  Set the `tla-sync` marker (`/tla-sync`) in its OWN call before
  `gh pr merge`: the gate judges before the command runs, so a marker set in
  the same command is refused (#7538).

### Flatten, then rebase

**FLATTEN BEFORE YOU REBASE — the PARENT's default step, not a remedy.** A
RUNNER never flattens: its brief names the MERGE ARM below, as the classifier
refuses a subagent's `--force-with-lease` (#8097). Never `gh pr update-branch`:
GitHub's merge re-runs no generator, so CI's generated-matrices check fails
(#8084). Every integ lane adds
a ledger row at the same place (and a `specs/tla/*.tla` citation list,
#7538; resolve: `main`'s side, lines re-derived by content, #8042), so a per-commit rebase re-conflicts on each
commit; squash merges mean flattening loses nothing. Both rewrite a PUSHED branch,
so FIRST push plainly until `git rev-list origin/<branch>..HEAD` is empty (a
denied plain push is re-authorized, never routed through the arm). Then,
when the harness denies the `git reset`, the rebase or the `--force-with-lease`
push, take §7's MERGE ARM from `origin/<branch>` (#4327) in
`<LANE_TREE>` by literal path:
`checkout -B <branch> origin/<branch>`, `merge origin/main`, re-run the
generators and `vp run integ-ledger-normalize` (`merge=union` hides the ledger
conflict locally), commit what changed, push plainly. When the arm's checkout
or merge is denied TOO, `git merge --abort` any half-done merge and ask the
maintainer (`AskUserQuestion`) to authorize the flatten. With no denial, or
on that yes:

```bash
git reset --soft "$(git merge-base origin/main HEAD)"   # one commit
# From another tree, `.claude/hooks/bughunt-clean-gate.sh` refuses `-C "$VAR"`
# on a `git commit` / `gh pr create|merge` segment: use the LITERAL path, in this
# line's `$(git -C <path> merge-base ...)` too.
# Never the origin/main TIP (any tree's fetch moves it): --soft stages a revert.
# Message to a FILE named per BRANCH, never -m: inside -m "..." a backtick RUNS.
# DERIVE, WRITE and COMMIT in ONE call: shell state dies between calls.
MSGREF=$(git branch --show-current | tr / -); MSGREF=${MSGREF:-$$}   # empty when detached
MSGFILE="${TMPDIR:-/tmp}/cdkd-squash-${MSGREF}.txt"
cat > "$MSGFILE" <<'EOF'
<the squashed message>
EOF
git commit -F "$MSGFILE"
git show --stat --format= HEAD   # lane paths ONLY, else it reverts peers: redo via reflog
git rebase origin/main   # its OWN call, then `git status`: at most one conflict,
                         # and a regen / `commit --amend` chained after a STOPPED
                         # rebase amends the detached onto-commit (#3671)
```

- **A GENERATED file is REGENERATED, never hand-merged nor trusted when git
  merged it CLEANLY**: take upstream's copy whole — the generator's BASELINE —
  re-run the generator, commit ITS output before the push (#4460). Take it with
  `git show origin/main:<file> > <file>`: mid-rebase `checkout -- <file>` hits
  `dirty-path-restore-gate` on the staged copy. `tests/fixtures/cfn-schemas/_todo-backfill.json`
  is no `gen:all-matrices` output, so re-running gen will not restore it: merge
  it by hand (#5829).
- **A peer SPLIT a file you changed** (#5879): take `main`'s copy whole, re-apply your hunk where it moved, and
  add the new path to your claim (addendum, #5946); on an
  `integ-destroy`-scoped file that stales the marker, so the integ re-runs (#5873).
- **The integ ledger is the exception**: its rows record AWS RUNS, so
  upstream-whole drops this lane's row. GitHub ignores `merge=union`: a `main` row for the SAME or a name-ADJACENT fixture re-CONFLICTS the PR,
  as does a peer's `docs/cli-flag-coverage.md` regen (#7328): rebase
  locally, normalize (Merge).
  Once every other pre-merge step is done
  and the post-rebase push leaves `git status --porcelain` empty, arm
  `gh pr merge <n> --squash --delete-branch --auto --match-head-commit <sha>`
  (`<sha>` = pushed `HEAD`) AT ONCE
  (#4966). With several PRs queued, each merge re-conflicts the rest (#8040):
  save ledger rows in the scratchpad for one last PR (a row a test or
  changelog entry reads stays in its PR), and prep and arm only the NEXT one,
  `main` test-merged and regenerated (a clean merge stales counts). The pin binds only at ARMING: a later push lands on green CI, integ
  unrun (#5424). Before any push or body edit, while `autoMergeRequest` is
  non-null, disarm in its OWN call:
  `gh api graphql -f query='mutation{disablePullRequestAutoMerge(input:{pullRequestId:"<id>"}){clientMutationId}}'`, `<id>` from `--json id`
  (`--disable-auto` trips `integ-destroy-gate` on a stale marker, #5475). Re-arm once that suite passes and, when it lists a scope,
  `mise exec -- markgate status integ-destroy` reads `match`; the turn holds to `MERGED`
  on Merge's loop, never a state poll, which a FAILED check leaves open (#8774).

### Merge

```bash
# Must print EXACTLY the issues this PR closes; fix the body first; no
# close/fix/resolve before a #N it does not close (#8103)
gh pr view <n> -R <owner>/<repo> --json closingIssuesReferences -q '[.closingIssuesReferences[].number]'
gh pr merge <n> -R <owner>/<repo> --squash --delete-branch
# -R on every gh call below too: "Could not resolve to a PullRequest" is no permissions error
# SIBLING repo: merge from ITS tree, no -R, first try (cdkd gates
# read -R as cdkd; a retry without it reads as evasion)
```

- **Read the merge state before you watch CI** — at `CONFLICTING` CI never
  fires, and `--watch` returns at once while no check EXISTS. Wait with THIS
  (non-zero on anything but green CI; the verdict is still `CLEAN`, next bullet):

  ```bash
  R=<owner>/<repo>; N=<n>; S=<the pushed HEAD, 40 hex>; rc=1; i=0
  while [ $((i+=1)) -le 60 ]; do   # 15 min: past it, no workflow is coming
    m=$(gh pr view $N -R $R --json state,mergeable,headRefOid -q '.state+" "+.mergeable+" "+.headRefOid') || m=ERR
    case "$m" in   # a previous head's checks read as this one's verdict until headRefOid = S
      "OPEN MERGEABLE $S") [ "$(gh pr checks $N -R $R --json state -q length 2>/dev/null || echo 0)" -gt 0 ] \
        && { gh pr checks $N -R $R --watch; rc=$?   # a network error ends it early
             [ "$(gh pr checks $N -R $R --json bucket -q 'map(select(.bucket=="pending"))|length' 2>/dev/null || echo 1)" = 0 ] \
               && break; rc=1; } ;;
      'OPEN CONFLICTING '*) echo 'CONFLICTING: CI never fires; rebase (above), push, arm --auto'; break ;;
      'OPEN '*|ERR) ;;   # UNKNOWN or an old head; ERR to the end: a wrong N/R or dead auth
      *) echo "$m: not open"; break ;;
    esac; sleep 15
  done; echo "m=$m rc=$rc"; [ $rc = 0 ]
  ```

  **A push can get NO `pull_request` CI run at all** — only the content
  checks, so the PR sits `BLOCKED`. When
  `gh api "repos/$R/actions/runs?head_sha=<sha>" -q '[.workflow_runs[].name]'`
  lacks `CI` minutes after the push (`<sha>` = the FULL
  `git rev-parse HEAD`: a short one returns `[]`), push
  `git commit --allow-empty -m 'chore: retrigger CI'` (#7613).

  **PUSH FIRST, then run the post-rebase suite while CI drains** — so its ledger
  test runs only after the push: re-run `vp install --frozen-lockfile &&
  vp run build` (stale: gen exits 1, `version.test.ts` fails), then `vp run gen:all-matrices && vp run format`
  (it ends in the ledger normalize) after EVERY rebase, then `vp run build` AGAIN
  before any integ: gen rewrites `src/provisioning/property-coverage.generated.ts`,
  which `dist/` bundles (#5829); push once
  `git status --porcelain` is empty (`docs/cli-flag-coverage.md` is outside `_generated/`),
  as `git push origin <branch>` (`--force-with-lease` only after a flatten; a branch rebuilt with
  `switch -C <b> origin/main` tracks `origin/main`; a bare push never
  reaches the PR), and confirm `gh pr view <n> --json headRefOid` equals the
  local `HEAD` before arming auto-merge or reading CI (#6871).
- **A bot can push onto the PR's own branch mid-merge** (#5123): merge with
  `--match-head-commit <the sha you verified>` (all 40 hex), take a head you did not author
  by the MERGE ARM, never a force-push, and approve its runs —
  `gh run list --branch <b> --status action_required --json databaseId,headSha`,
  then `gh api -X POST repos/<R>/actions/runs/<id>/approve` ONLY where `headSha`
  is `gh pr view <N> --json headRefOid`'s; until then
  `gh pr checks` says `no checks reported`.
- **A body edit RE-RUNS four required checks** (`on: edited`): merge only at `gh pr view <N> --json mergeStateStatus` = `CLEAN` (else
  "base branch policy prohibits the merge"); `gh run rerun` what it or a quick
  second push CANCELLED, as it blocks even after re-runs pass (#3664). A run
  with `ci-ok` absent stops short of `CLEAN` too: rerun, else repush. A job
  whose log ends in a timeout or hang, no test failed (a shard, a checkout), is
  `gh run rerun <id> --failed` ONCE; a repeat is a hang to find.
- **`gh pr merge`'s output is not the verdict — `gh pr view <N> --json state`
  = `MERGED` is**, read in its OWN call before anything presuming the merge:
  in the PR's worktree
  `--delete-branch` prints `fatal: 'main' is already used by worktree ...` over
  a SUCCESS.
- **A lane that fixes a full-suite flake merges FIRST**, and the others rebase
  onto it. A RED check may be a peer's just-merged content: fetch,
  rebase, re-run. A GREEN one may predate a peer's new ratchet or behaviour (no
  up-to-date branch is required): before EVERY merge, trial-merge `origin/main`
  locally, regenerate, require `git status --porcelain` empty, `vp test run`
  the PR's test files (`gotchas.md`'s EMPTY-list form only; and, over a schema refresh, those reading its snapshots,
  #8202), then reset (#5685).

- **Merge the release PR from `<MAIN_CHECKOUT>`**, or any tree whose branch
  delta against `origin/main` is empty: `integ-destroy-gate` judges the TREE's
  delta, so a lane tree touching its scope refuses it (#6470). An OUTSIDE
  reporter's issue is thanked after that RELEASE, not the fix PR's merge:
  confirm the npm version, then thank them in English with it (#3624).

### Pull, then rebuild the linked binary

A workflow that never STARTS shows in no `gh pr checks`: after each merge run
`gh run list -R <owner>/<repo> --status startup_failure --created
'>=<the previous merge's ISO time>' --json name,event,headSha`, and name and FILE
each workflow it lists (#7628).

The linked binary is the main checkout's `dist/cli.js`. MAIN-CHECKOUT (SKILL.md
"Launch mode") — run THIS block, and not the next one:

```bash
git checkout main && git pull origin main    # bring the merges local
vp install --frozen-lockfile && vp run build   # a merged dependency bump (#3951)
```

IN-PLACE — run THIS block INSTEAD, never both: `checkout main` fails here, and
building THIS tree leaves the user on the old binary. `MAIN` is derived per
block (each fenced block is its own shell) from `git worktree list`'s FIRST row:

```bash
MAIN=$(git worktree list --porcelain | awk 'NR==1{print substr($0,10)}')
git -C "$MAIN" pull origin main
( cd "$MAIN" && vp install --frozen-lockfile && vp run build )
```

A dirty shared main tree fails that pull (§7); never restore that path: it
is another session's work.

### Cleanup

**Remove every worktree YOU created — and only those.** For one you do not
recognise, each of `session-owner`, uncommitted work, its branch's PR state and
the claim thread is evidence of LIFE only; an absent `session-owner` is NO
signal, and a claim younger than `CDKD_WORKTREE_OWNER_TTL_HOURS` (default 12)
means the owner is presumed LIVE — leave it.

MAIN-CHECKOUT — run THIS block, and not the next one:

```bash
git worktree remove .claude/worktrees/<branch>  # --force if it refuses on artifacts
git worktree prune
git branch -D <branch>  # -D, not -d (squash); PR MERGED first
git worktree list  # every worktree THIS run added is gone
git branch --list '<your prefix>*'  # ...and so is every branch it added
```

IN-PLACE — run THIS block INSTEAD for the launch tree, **never removing the tree
it runs in** (a concurrent lane's sibling takes the block above with `git -C
<MAIN_CHECKOUT>`, and is not in this `-D` list). Every `<...>` is a pasted
literal (`<LANE_TREE>`, `<LAUNCH_BRANCH>`: `launch-mode.md`'s probe), and every
`git` here and in the Fallback is `git -C "<LANE_TREE>"`: a bare switch batched
in parallel with the pull above moved the main checkout off `main` (#5595).

```bash
git -C "<LANE_TREE>" show-ref --verify --quiet refs/heads/<LAUNCH_BRANCH> || echo 'gone -> use the fallback'
DIRTY=$(git -C "<LANE_TREE>" status --porcelain)
[ -z "$DIRTY" ] || echo 'dirty -> commit or stash first, then re-run this block'
[ -z "$DIRTY" ] \
  && git -C "<LANE_TREE>" switch --no-guess <LAUNCH_BRANCH> \
  && git -C "<LANE_TREE>" branch -D <each branch this run created in THIS tree>  # AS-IS: no pull, no rebase, no fast-forward
git -C "<LANE_TREE>" branch --show-current  # must print <LAUNCH_BRANCH>
git -C "<LANE_TREE>" branch --list '<your prefix>*'  # ...and every branch this run added is gone
```

`--no-guess`: plain `git switch` re-creates a gone branch from `origin`.
The dirty check is a TEST:
`--porcelain` exits 0 either way and `git switch` carries uncommitted changes
ACROSS; unchained, a FAILED switch still runs the `-D`. The delete is PLURAL
(§10-d adds a retro branch, so this runs LAST) and unconditional: confirm each
PR reads `MERGED`.

Fallback — INSTEAD of the block above, ONLY when `LAUNCH_BRANCH` was empty at
probe time (launched detached) or is now gone. Keep it chained: after a failed
`fetch`, `switch --detach` lands on a STALE `origin/main`.

```bash
git -C "<LANE_TREE>" fetch origin \
  && git -C "<LANE_TREE>" switch --detach origin/main \
  && git -C "<LANE_TREE>" branch -D <each branch this run created in THIS tree>
```

### Release the claims

**RELEASE the claim on every issue that did NOT auto-close** — `--delete-branch`
deleted the branch the claim names, leaving a lock pointing at nothing:

```bash
for n in <the issues you claimed>; do
  printf '#%s: ' "$n"; gh issue view "$n" --json state -q .state
done
```

Every `OPEN` needs a comment saying the issue is now UNCLAIMED, what the merged
PR closed, and what remains and why, carrying forward anything expensive the
lane measured. **Write it AFTER the merge, or state the PR's ACTUAL state.**
A `backfill-type` body is rewritten by the coverage sync when the merged PR
moves the coverage map, so its
classification lines need no hand restore (#5795). Then go on to §10.
