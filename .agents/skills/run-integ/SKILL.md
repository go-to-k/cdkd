---
name: run-integ
description: Run integration tests (deploy + destroy) against real AWS. Use when you need to verify cdkd works end-to-end with actual AWS resources.
argument-hint: "<test-name|all> [--synth-only] [--no-destroy]"
---

# Integration Test Runner

**Under Codex**: `AskUserQuestion` is Codex's `request_user_input` tool where
offered, else numbered options ending the turn, then wait for the answer; run
the integ as a long-running exec session and poll it.

## Arguments

- `test-name`: which test (see `ls tests/integration/`), or `all`. If unspecified, ask via
  `AskUserQuestion` showing the options.
- `--synth-only`: no deploy or destroy; `--no-destroy`: keep the stack (debugging)
- `--deploy-args "<args>"`: extra args for `cdkd deploy` only, verbatim

## Steps

1. **Rebase, then build**: `git fetch origin` and rebase onto current
   `origin/main` (merge it when a force push is denied) BEFORE the run — a
   stale base verifies code other than what will merge, and nothing warns.
   Then `vp run build` so `dist/` is current. **Never build beside a live
   fixture in this tree**: any build (`/check`, `/verify-pr`, `vp run verify`,
   `vp run runtime:smoke`, a building fixture, …) rewrites `dist/`, and the
   fixture's next `node dist/cli.js` (its cleanup trap's too) dies
   `ERR_MODULE_NOT_FOUND`. In a set, run each building fixture
   (`grep -lE '^\s*\(cd [^)]*&& vp run build[ )]' <dir>/*.sh`; a bare
   `vp run build` also matches error text) alone in its tree: BEFORE the
   others, or beside the rest run from a `--detach` sibling at the same sha,
   installed and built on its own (rows and marker in the PR tree). After a
   build beside a live run, re-scan per steps 6-7, record that fixture `FAIL`,
   and re-run it.

2. **List available tests**: `ls tests/integration/` — never a hardcoded list.

3. **Determine state bucket**: account via
   `aws sts get-caller-identity --query Account --output text`, then
   `cdkd-state-{accountId}` (region-free default). If absent, fall back to the
   legacy `cdkd-state-{accountId}-us-east-1` and note the deprecation.

4. **Pre-flight orphan scan** (mandatory): a prior run killed mid-deploy leaves
   orphans the deploy's CREATE collides with. First run `aws cloudcontrol
   list-resources --type-name AWS::IAM::Role --max-results 1 --region us-east-1`: `aws login` keys
   lose Cloud Control ~24 h in while STS works (#7866), and so do SSM
   associations, DataSync's secret write and ElastiCache's S3 read, each under
   its own error; on "security token ... invalid", ask for `aws-relogin`.
   **Pick the region first**: `us-east-1`, unless `verify.sh`'s header names a constraint; its last ledger note shows a
   region that passed. In a parallel
   set, each fixture whose header has a `SAFETY NOTE` (bootstrap-marker or
   asset-storage ownership, #4063) gets its OWN region, probed for what that
   header needs absent or present, passed via `AWS_REGION` or the header's
   region variable. A fixture that runs `cdkd gc` runs ALONE, after the set:
   gc refuses while ANY stack holds a lock, its batch-mates' included. So does
   `custom-resource-provider` (go-to-k/cdkd#5752): its Arm D needs ITS deploy
   to add the state bucket's lifecycle rule, which any Lambda-backed custom
   resource in the set adds first. Steps 4-7 use
   the fixture's region in every scan, command and `AWS_REGION`. Synth first (stack name, resource
   types), then scan:

   ```bash
   # Always:
   # Retained, not orphans (below).
   aws s3 ls s3://<bucket>/cdkd/<StackName>/ --recursive --region us-east-1 | grep -vE '/deployments/|/retained\.json$'
   aws iam list-roles --query 'Roles[?contains(RoleName, `<StackName>`)].RoleName' --output text
   aws lambda list-functions --region us-east-1 \
     --query 'Functions[?contains(FunctionName, `<StackName>`)].FunctionName' --output text

   # When the template uses Lambda EventSourceMapping (orphan ESM = AlreadyExists + rollback):
   aws lambda list-event-source-mappings --region us-east-1 \
     --query 'EventSourceMappings[?contains(FunctionArn, `<StackName>`)].[UUID,FunctionArn]' --output text

   # When the template uses VPC + Lambda VpcConfig (hyperplane ENIs outlive the function):
   aws ec2 describe-network-interfaces --region us-east-1 \
     --filters "Name=description,Values=AWS Lambda VPC ENI-<StackName>*" \
     --query 'NetworkInterfaces[].[NetworkInterfaceId,Status]' --output text
   ```

   **Any orphan found → abort** with the orphan list and cleanup commands; do NOT
   deploy on top of orphans. Under the S3 prefix every key outside `deployments/`
   and `retained.json` counts (`state.json`, `lock.json`, `rollback-journal.json`,
   a legacy region-less `state.json`); a clean destroy keeps `deployments/**`
   (unless `--purge-events`) and its `retained.json` tombstone. **Except a
   `lock.json` whose `expiresAt` is in the future: a LIVE peer on the same
   fixture** — wait, re-scan. Expired: a killed run's orphan. The LAST call
   before step 5 — its OWN call, read before step 5's launch is sent — re-runs the
   S3 listing (earlier scans go stale, #4080) and,
   as a peer between commands or not yet deployed holds no lock, checks this host: a
   `pgrep -f verify.sh` PID whose cwd (`lsof -a -p <pid> -d cwd`) ends
   in `tests/integration/<test-name>` is a live peer — wait for it to exit. A
   peer that keeps re-running it destroys your stack mid-run: take another region
   the header allows AND your own bucket (below). The region alone is unsafe:
   `cdkd drift` fails with `state in multiple regions`, and a cleanup's
   `state destroy` without `--stack-region` can delete the peer's stack. Role hits
   in the scans may then be the peer's: delete only what your run's state recorded.
   A fixture that hard-codes a global name (role, bucket) has to wait, and a
   peer between runs has no process: probe one such name (`aws iam get-role`,
   `aws s3api head-bucket`); a hit your state does not hold is a peer's.

   **A fixture whose assertion runs through the journaled-orphan settle,
   `cdkd rollback` or `cdkd destroy` reads EVERY stack's record under its state
   prefix, and fails closed on one it cannot read**, such as a peer session's
   newer-schema record. `grep -l rollback-journal` over the set's `verify.sh`
   names the settle readers (#5104); a `cdkd rollback` caller is picked by its
   invocation. `drift --revert` reads them too: a peer's custom resource naming
   this stack's resources can make it refuse them ("possible sibling writer"). A
   fixture that PLANTS such a record (a null row in `lambda`, a newer schema,
   #6456) breaks a peer's reader. Give each, planters too, its own
   bucket (`cdkd-state-<tag>-<accountId>` when the fix concerns the default
   name's account id, #7309): `cdkd bootstrap --state-bucket <unique> --no-assets`, pass
   `STATE_BUCKET=<unique>`, then after step 6 delete it, every version and
   delete marker with it, via `cls3 -b <unique> -r <region> -f`. A set's buckets in
   one region go in ONE call, deleted in parallel: `cls3 -b <b1> -b <b2> -r
   <region> -f -c`. cls3 cannot assume a role from a `login_session` source
   profile (`failed to load assume role`); run, parentheses included: `(c="$(aws configure
   export-credentials --format env)" && eval "$c" && unset AWS_PROFILE && export
   AWS_CONFIG_FILE=/dev/null AWS_SHARED_CREDENTIALS_FILE=/dev/null && cls3 ...)`.
   A fixture already deploying under its own
   `--state-prefix` (`remove-protection-journaled-orphan`) is immune.

5. **Run the test(s)**

   **Dispatch**: a `verify.sh` in `tests/integration/<test-name>/` owns its own
   deploy + verify + destroy cycle; the standard flow below is for plain smoke
   tests.

   **Check for `verify.sh` first**: rc=127 from `bash verify.sh` means no such
   file (said on STDERR); such a fixture takes the standard flow below.

   - `cd tests/integration/<test-name>/`; `npm install` if no `node_modules`.
   - **If `verify.sh` exists**:
     `AWS_REGION=<region> STATE_BUCKET=<bucket> bash verify.sh` — steps 6/7 STILL
     run after. Propagate its exit code; never swallow a failure.
   - **Otherwise** (standard flow):
     - `node ../../../dist/cli.js synth --region <region>`
     - **Multi-stack apps**: if synth lists more than one stack, pass `--all` to
       deploy and destroy (otherwise they fail with `Multiple stacks found`).
     - `node ../../../dist/cli.js deploy [--all] [<extra-deploy-args>] --region <region> --state-bucket <bucket> --verbose`
     - `node ../../../dist/cli.js destroy [--all] --region <region> --state-bucket <bucket> --force`

   **Never run it unwatched, and do not reach for `timeout`** — it is not in
   stock macOS (its absence is exit 127 in 0s, which reads as instant
   completion). Shell watchdog, firing made visible. A SET runs this whole block
   per fixture, with the `AWS_REGION` / `STATE_BUCKET` above (go-to-k/cdkd#5265),
   the driver inside `bash -c` (zsh does not word-split an unquoted `$row`, so a
   `"<name> 1500"` row runs a fixture named `<name> 1500`: #5268, #5271),
   in a background subshell `cd`'d into it with its own `T`, stdout
   to a per-fixture file that gets `echo "$T $VPID $LOG"` right after the spawn;
   stop one with `kill -TERM -- -<its VPID>` so its trap cleans up, `-9` only
   once it ignores TERM (the gate refuses `pkill -f`); a set halting on a FAIL
   lets the RUNNING fixture finish instead of stopping it:

   ```bash
   LOG=$(mktemp)   # assign HERE: a separate block is a separate shell
   # Budget: 2x the LONGEST PASS in the ledger's last 300 commits, floor 1500s —
   # not the last: PASS durations vary with AWS-side waits (go-to-k/cdkd#4720),
   # and a FAIL row times the failure, not a pass.
   L=../../../docs/_generated/integ-last-run.tsv; T="<test-name>"
   P='$1==t && $3=="PASS" && $4~/^[0-9]+$/{print $4; exit}'
   LAST=$( { awk -F'\t' -v t="$T" "$P" "$L"; git log -n 300 --format=%h -- "$L" | while read -r c; do
     git show "$c:docs/_generated/integ-last-run.tsv" | awk -F'\t' -v t="$T" "$P"; done; } | sort -n | tail -n 1)
   # No PASS row (a NEW fixture): 750 fits a light one only. Set LAST to half the
   # watchdog its README asks for, or its lane's measured run (#5654, #5719).
   case "$LAST" in ''|*[!0-9]*) LAST=750;; esac
   POLLS=$(( 10#$LAST * 2 / 5 )); [ "$POLLS" -lt 300 ] && POLLS=300
   # Own process group (`perl`: zsh refuses `set -m` without a terminal), so a
   # FIRE also reaches verify's `node` child. `>>`: cleanup output after a FIRE
   # must not overwrite WATCHDOG_FIRED. Before a re-run, `ps -g <old VPID>` is rc=1.
   # The env: a profile's `cli_auto_prompt`/pager otherwise hangs a bad `aws` call;
   # fill <region> / <bucket> (step 4): a launch without STATE_BUCKET false-starts.
   S=$(date +%s)   # step 11's duration_s, never a log mtime (#7208)
   AWS_REGION=<region> STATE_BUCKET=<bucket> AWS_PAGER= AWS_CLI_AUTO_PROMPT=off \
   perl -e 'setpgrp(0,0); exec @ARGV or die' bash verify.sh >> "$LOG" 2>&1 &
   VPID=$!
   # 5s polls that end on their own: NEVER kill the watchdog (orphaned `sleep`,
   # false FIRE). A FIRE sends TERM so verify's trap cleans up, then `kill -9`
   # after 30 min (~ noecho-parameter-masking's two 15-min cleanup loops).
   ( i=0; while [ $i -lt $POLLS ]; do sleep 5; kill -0 $VPID 2>/dev/null || exit 0; i=$((i+1)); done
     kill -0 $VPID 2>/dev/null || exit 0
     echo "WATCHDOG_FIRED" >> "$LOG"; kill -TERM -- -$VPID
     i=0; while [ $i -lt 360 ] && kill -0 $VPID 2>/dev/null; do sleep 5; i=$((i+1)); done
     kill -9 -- -$VPID 2>/dev/null ) &
   WPID=$!
   wait "$VPID"; RC=$?
   wait "$WPID"   # at most 5s more
   grep -c WATCHDOG_FIRED "$LOG" || echo "watchdog did not fire"
   echo "verify.sh rc=$RC duration_s=$(( $(date +%s) - S ))"   # the verdict steps 6-11 read
   exit "$RC"   # else a background FAIL reads as exit 0 (a SET: read each file's rc line)
   ```

   The `grep` and `rc` lines are load-bearing: a grep of 1 is a FIRE whatever
   the rc (143: cleanup ran; 137: cleanup outlived the grace, so step 7 sweeps).
   With no FIRE, rc=137 is a manual stop and other non-zero is a FAIL: read the LOG.
   **Steps 6-11 are LATER calls that read this output**
   — a marker or a `PASS` ledger row chained into this same call is written
   before any verdict exists.

6. **Verify cleanup**
   - Step 4's S3 listing, re-run per stack — empty = no leftover state (a bare
     `aws s3 ls s3://<bucket>/cdkd/` is never empty: kept history).
   - **The state bucket is VERSIONED**, so that listing shows nothing while every
     prior version stays readable (`aws s3 rm` writes a delete marker). For a
     fixture that WRITES a secret into state (redaction / scrub / drift ones do,
     deliberately), "the object is gone" is not "the content is gone" — the
     difference is a disclosure. Check versions:
     ```bash
     # Per state/lock key the fixture touched. Non-empty = content still readable.
     aws s3api list-object-versions --bucket <bucket> --prefix "cdkd/<Stack>/<region>/state.json" \
       --query "([Versions, DeleteMarkers][])[?Key=='cdkd/<Stack>/<region>/state.json'].VersionId" \
       --output text
     ```
     If a fixture seeded a secret, grep the surviving versions for it.
   - After a clean destroy and no peer run (step 7), sweep Lambda's run-time
     log groups: `bash tests/integration/cr-log-groups.sh <region> <Stack>...`
     per stack; an A/B stack's `<Stack:0:25>` only if no other name shares it.
   - Verify the AWS resources are gone, per stack name from synth output, for
     the types the test created (commands: `/cleanup` step 4). An
     RDS `automated` snapshot outlives its instance: re-poll ~5 min (#5593).
   - FSx: destroy keeps CFn parity, so `DeleteFileSystem` takes a chargeable,
     usually untagged FINAL BACKUP a name scan misses. Attribute by the persisted file-system id
     (`aws fsx describe-backups --region us-east-1 --query 'Backups[?FileSystem.FileSystemId==\`{fs-id}\`].[BackupId,Lifecycle]'`);
     with no fs ids, list ALL backups and flag unattributed ones for review.

7. **Auto-cleanup orphans (mandatory when destroy didn't fully succeed)** —
   trigger when the destroy step reported errors, OR step 6 found leftover state
   or any resource matching the stack prefix. **Not while a PEER runs the
   fixture** (this run failed on its lock, or a `lock.json` under the prefix has
   a future `expiresAt`): the scan finds the peer's LIVE fixture, whose lock
   lapses between commands. Delete nothing until no live lock remains AND the
   prefix is unchanged for 10 minutes, then re-run step 6; what it still finds
   is an orphan, cleaned here (#3813):
   - VPC-attached Lambda failures (commonest), **in delete order**: (1)
     hyperplane ENIs (`describe-network-interfaces --filters
     "Name=vpc-id,Values=<vpc>"` → `delete-network-interface`; re-poll `in-use`
     until `available`), (2) SecurityGroups, (3) Subnets, (4) VPC.
   - S3 state orphans: `cls3 -b <bucket> -r <region> -k cdkd/<StackName>/`,
     which also purges the versions `aws s3 rm` would leave readable
     (or `cdkd state orphan '<StackName>'`, which also handles the lock key).
     A record this binary cannot read (a newer schema) is a PEER's, never an
     orphan: STOP and report, delete nothing (#5116).
   - Other types: delete children before parents. Always pass `--region`.
     Re-run step 6 after cleanup.

   **Never** end the run with orphans present. One that resists deletion after
   this pass is surfaced with its ID, region and what was tried.

8. **Report results**: pass/fail per test, resource counts, timing. Always state
   "destroy completed: 0 errors, 0 orphans" or itemize what remained.

9. **Set the `integ-destroy` markgate marker (only on full clean success)** —
   destroy finished with **0 errors**, step 6 found **0 leftovers**, and step 7
   was skipped or re-checked clean. `mise trust` is UNCONDITIONAL and part of the
   block: an untrusted `.mise.toml` makes `markgate set` die naming no cause,
   discarding a real-AWS run that cannot be cheaply repeated.

   ```bash
   mise trust
   mise exec -- markgate set integ-destroy || {
     echo "markgate set integ-destroy FAILED — the marker was NOT recorded." >&2
     exit 1
   }
   # ABSENCE of the line is the signal, not the rc (`grep` exits 0 on `no marker`).
   mise exec -- markgate status | grep integ-destroy \
     || echo 'NO integ-destroy LINE — markgate status itself failed' >&2
   ```

   **Read BOTH the exit code and the status line** — they fail in different
   directions. `set` exits **2** when `origin/main` is unresolvable in this
   worktree or the branch has no delta against the merge base; the remedy is
   `git fetch origin`, never re-running the integ. An untrusted `.mise.toml` is
   the other direction: `mise` writes to stderr and the rc can still read as
   success, so only `markgate status` says whether a marker exists. Run from the
   PR's own worktree on the PR branch, and if any success condition failed, do
   NOT set the marker. **The agent sets the marker, and commits and pushes step
   11's ledger row, itself** — the maintainer explicitly authorizes it. When the
   auto-mode classifier refuses one, retry it ONCE stating that authorization (a
parent retrying a lane's refused call IS that retry);
   only if that is refused too, ask the maintainer (`AskUserQuestion`) to TYPE
   the authorization in their own words (a picked option has not always cleared
   a refusal), then run it yourself. Never hand either command to the
   maintainer; refused even then, the marker stays unset — stop and report.

   **Also set `integ-schema-migration`, and ONLY for a test named
   `schema-v<N>-to-v<N+1>-migration`**, under the same conditions. That test is
   the only proof a schema bump auto-migrates (deploy under vN, swap binary, read
   works, the next write persists vN+1, destroy clean), and
   `integ-schema-migration-gate.sh` blocks `gh pr merge` on a PR bumping the
   version constant in `src/types/state.ts` until it has run. Never set without that test's clean run.

   **The test-name condition is IN the block, not only in the sentence above
   it.** Step 9's block is unconditional, so running both after any clean run
   flips this marker too — the substitution the gate refuses, as one binary
   against its own schema proves no round trip. `mise trust` for step 9's reason.

   ```bash
   mise trust
   case "<test-name>" in
     schema-v*-to-v*-migration)
       mise exec -- markgate set integ-schema-migration || {
         echo "markgate set integ-schema-migration FAILED — the marker was NOT recorded." >&2
         exit 1
       }
       mise exec -- markgate status | grep integ-schema-migration \
         || echo 'NO integ-schema-migration LINE — markgate status itself failed' >&2
       ;;
     *)
       echo "not a schema-migration test — integ-schema-migration NOT set"
       ;;
   esac
   ```

10. **Post-run Docker sweep (mandatory for every `local-*` test)**, on top of
    step 6's AWS checks. A local run leaves containers and networks behind the
    way a deploy leaves AWS resources behind, and the run is not clean until all
    three listings come back empty:

    ```bash
    # All three MUST return empty, else show the orphan IDs and clean them up.
    # `-a`, not bare `docker ps`: a print-and-exit task container is already
    # `Exited` when this runs, so a running-only sweep reports clean over a
    # real orphan.
    docker ps -a --filter name=cdkd-local- --format '{{.ID}}'
    docker network ls --filter name=cdkd-local-task- --format '{{.ID}}'
    docker network ls --filter name=cdkd-local-svc- --format '{{.ID}}'
    ```

    Subnet-overlap gotcha: `run-task` and `--assume-role` runs PIN
    `169.254.170.0/24`, so a `local-*` test can fail with `Pool overlaps`
    even when all three are empty — a foreign leftover network (e.g. cdk-local's
    `cdkl-svc-*`) may own the subnet. Diagnose with
    `docker network inspect $(docker network ls -q) --format '{{.Name}} {{range .IPAM.Config}}{{.Subnet}}{{end}} {{len .Containers}}'`
    and remove the holder ONLY at 0 attached containers.

    A purely local run never touches AWS, so it cannot satisfy step 9's destroy
    conditions and does not set the `integ-destroy` marker;
    `local-invoke-from-state` is the exception — it exercises a real deploy +
    destroy as well, so it both sweeps clean here AND qualifies for step 9.

11. **Record the run in the integ ledger (MANDATORY — every run, pass OR fail)**:
    `docs/_generated/integ-last-run.tsv` is a COMMITTED update-type ledger (one
    row per test) feeding `/pick-integ`. Write it on EVERY invocation, right
    after step 9 (or right after a failure; with several `/work-issues` PRs
    queued, into the scratchpad: `ship.md` §9) — except a `/work-issues` EARLY run
    or §8-d probe, which commits none: the final run's row replaces it (#5795).

    Columns (TAB): `test  last_run_iso  result  duration_s  flow  note`. `result`
    is `PASS` only at the same bar as step 9's marker (destroy 0 errors / 0
    orphans; verify.sh exit 0), else `FAIL`. `last_run_iso` is UTC; `flow` is
    `verify.sh` or `standard`.

    **Use an ABSOLUTE path into the feature worktree for `LEDGER`** — the
    session's Bash cwd can silently reset to the MAIN worktree, and a relative
    write then dirties the main tree on `main`. Verify with `pwd`.

    ```bash
    LEDGER="/path/to/repo/.claude/worktrees/<branch>/docs/_generated/integ-last-run.tsv"
    # File missing? Restore its header from git history first.
    TEST="<test-name>"; TS="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    # DUR: standard flow = `date +%s` before its synth minus after its destroy; never estimated (#8038).
    RESULT="PASS"; DUR="<step 5's duration_s>"; FLOW="verify.sh"; NOTE="rc ok, orph clean"
    # One printf per row from NAMED variables: zsh never word-splits `set -- $row`.
    printf '%s\t%s\t%s\t%s\t%s\t%s\n' "$TEST" "$TS" "$RESULT" "$DUR" "$FLOW" "$NOTE" >> "$LEDGER"
    vp run integ-ledger-normalize
    ```

    Commit a row written to `LEDGER` with the branch's changes. The one-row-per-test
    invariant is CI-enforced. When two lanes recorded the SAME test, the rebase
    conflicts and keep-both leaves two rows: re-run `vp run integ-ledger-normalize`
    after any rebase touching this file **and commit the rewrite before pushing**.
    Confirm with `git status --porcelain -- docs/_generated/`, never the
    normalizer's own output.

## Choosing the fixture

Which fixture to run is a coverage judgement, not a marker lookup.

- **A cross-cutting deploy/destroy change → run a BROAD fixture.** A test is
  "broad" iff its name is one of:

  ```text
  bench-cdk-sample
  lambda
  microservices
  drift-revert
  drift-revert-vpc
  multi-stack-deps
  multi-resource
  remove-protection
  export
  ```

  **`lambda` is the cheap default.** A name without `verify.sh` runs step 5's
  standard flow from an agent session like any other (deploy + destroy, no
  mid-run assertion). Nothing compares the copies of this list, which
  `/verify-pr`'s `references/leftover-and-integ-gates.md` also carries.

  **A narrow feature fixture is NOT a substitute**: a 2-stack feature fixture
  destroys cleanly without ever reaching the broad VPC / Lambda / multi-resource
  / Custom-Resource paths a cross-cutting change can break.

- **A local-execution change → run a `local-*` fixture** and complete step 10's
  Docker sweep. A cross-cutting `src/local/` change wants at least `local-invoke`
  + `local-start-api`.

- **A state schema version bump → run the matching
  `schema-v<N>-to-v<N+1>-migration` fixture** (step 9 says what it proves).

## Important

- **Run `/review-pr` (and apply its fixes) BEFORE this skill when both are
  planned for the same PR** — the marker is digest-bound to its src scope, so a
  post-integ review fix stales it and forces a full real-AWS re-run.
- `--region us-east-1` unless the fixture names another (step 4); always
  destroy after deploy; if deploy fails, still attempt destroy to clean up
  partial state — unless it failed on a peer's lock (step 7).
- **A run blocked BEFORE its assertions is not a test failure — say which it
  was.** (A peer's lock, step 4's gc rule.) Record it as
  `FAIL` (the bar is exit-code-based) with a ledger note naming the blocker
  and any hand-removed resources, WAIT for the blocker to clear, then clean up
  what the aborted run leaked (step 7 says when). Never
  `cdkd force-unlock` a lock you did not take.
- **Never report success on a successful deploy alone** — destroy must complete
  and the orphan check must pass.
- **Do NOT restart Docker to fix a hung docker-dependent run (`local-*`, or an
  ECR asset push) — on Docker Desktop the restart IS the likelier cause**: a
  quit-and-reopen can leave the self-respawning backend up while the app serving
  the daemon's registry proxy never finishes launching. Host networking,
  container networking and the daemon's own pull path fail INDEPENDENTLY, so
  name which is down first: `curl` the registry from the HOST, `curl` it from
  inside an already-cached container (401 from both means networking is fine),
  then `docker pull hello-world`. **A pull that hangs while both curls return
  401 is NOT yet the daemon: retry it with `DOCKER_CONFIG` pointing at a
  `mktemp -d` scratch dir whose `config.json` is
  `{"auths":{"cdkd-verify.invalid":{}}}`** (never `{}`: with no auth, docker
  falls back to `osxkeychain` and a login's token outlives the dir,
  go-to-k/cdkd#3651). If that pulls, the `credsStore` helper is hung and waiting
  will not clear it — run with that override, then `rm -rf` the dir (an ECR
  login writes its token there in plaintext). Only a pull that ALSO hangs there
  is the daemon path alone: WAIT, it recovers on its own. Never escalate to a factory reset or deleting Docker data
  (it destroys local images and volumes) — ask the maintainer. Clean up your own
  probes: `kill`ing a `docker pull` wrapper leaves the `com.docker.cli` child.

- **A fixture that discards the CLI's stderr cannot report its own failure.**
  A log ending at a bare arm header, with no `[verify] command exited N`, is that
  banned shape ([../../rules/abort-capture.md](../../../.claude/rules/abort-capture.md)):
  re-run the command with stderr attached before concluding.

- **Before investigating a FAIL, run the same fixture on plain `main`** (its own
  worktree and build, another region its header allows): red at the
  same assertion there means the fixture or the credentials, not the PR. Passing
  on re-run is not a flake until the FAIL is traced (#4480).
