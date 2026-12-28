<!-- /work-issues stage file; stage map in ../SKILL.md. A bare §N points into the file holding that section. READ IN FULL at stage entry. -->

## 8. Verify before merge (`/verify-pr` + `/run-integ`)

### 8-a. Fix cascades — a round's fix producing the next round's blocker

- **Weigh the PR against its issue before each fix round.** When the diff is
  out of proportion to how often users hit the case, or round three still finds
  regressions the PR itself made, cut it to the smallest fix that loses or
  exposes nothing, or close it (closing comment: `triage.md` §3).
- **A reviewer's finding passes hunt-bugs §6's three questions before the lane
  gets it.**
- **After round two, name what the rounds share**, take the narrow fix,
  FILE the structural one, across PRs too (#3979); ask for it first.
- **A cascade changes how the design is CHECKED, not what it delivers** — two
  rounds running with a NEW blocker in one mechanism: stop patching, question
  its SHAPE, tally by PART, model each hazard in `specs/tla/` before
  re-implementing. DELETION or a FAIL-CLOSED refusal is an `AskUserQuestion`
  option beside the full fix (#9417), never picked for review cost (#9446). Two
  rounds running finding NEW failure modes in code serving a shape CFn refuses:
  refuse it pre-flight, unasked (#5614).

### 8-b. Integ ordering vs review rounds and rebases

**Run the integ LAST — after every reviewer RETURNS and the final edit to any
`integ-destroy`-scoped file.** A lane runs no integ (it still runs `triage.md`'s
throwaway CFn change set: never brief it down to read-only probes,
#5401. Its permissions refuse a create→update→delete STACK, so the PARENT plans
that one and asks via `AskUserQuestion` before the lane starts, #5830), so only
the parent finds an integ-time AWS rejection:
run a NEW or edited arm EARLY, to GREEN, from a
`--detach` sibling at the pushed sha (§8-d's `worktree add`, no revert), so no
fix round waits on it (#2762). It and §8-d's probe set no marker and commit no
ledger row (`/run-integ` step 11, #5795),
and it is no §8-d proof (#4618).
Sequence: reviewers → early run → EVERY finding → §8-d probe
(§8-d says when it follows instead) → rebase (#5475) → FULL suite (rx pre-push, else
the PR's CI), whose file-reading fences `--changed` skips (#7481) → integ → marker.
An integ whose ledger row this PR commits need not wait for that CI: the row's
push re-runs it, so wait once, on that head.
A UNIT-test-only fix round may overlap an integ in its tree; a `src/**`
one, even unpushed, takes ship.md §9's `--detach` sibling, IN-PLACE's one tree too (#7427).
Brief the lane: no build, `/check` or `/verify-pr` there (a build rewrites the
live fixture's `dist/`), no rebase or install, never the live fixture's
directory, and stage only its own test files (#4302). A lane REPORTS
`mise exec -- markgate status integ-destroy --explain`'s line, never "integ not
needed": comment- and display-only edits count (#3873). The PARENT names the
fixture at DISPATCH when the plan touches a scoped file (#6762).
The gate's `hash: diff` (`tla-sync`'s too) stales on a rebase or main merge only
when main changed a scoped file THIS branch changes too, so a set marker on a
MERGEABLE PR needs no rebase (after either, re-read `mise exec -- markgate status
integ-destroy` before `gh pr merge`) — unless main changed a code path the
fixture's run TAKES, not merely loads (#4683): re-run it rebased. Else, when
the in-scope diff (`--explain`'s scope), `index` / `@@` lines stripped, equals
the marked sha's against its own base, only offsets moved: re-set the marker.
A commit that only MOVES that code is no such change — proven by
`git show -M --color=always --color-moved=dimmed-zebra <sha>` showing no
non-dimmed `+`/`-` line beyond import/export plumbing: merge over it (#6019).
A split of a file THIS branch changes stales the marker and re-runs (#5873).

- **DECLARE the tree final to whoever still edits it.** Exception to §8-h's
  "nits included": a COMMENT-ONLY nit found after the integ may ride this run's
  next lane on that file (its integ re-runs), named in its PR body (#3977);
  else fix it here and re-run. Scope reviewers to the delta by
  `git range-diff` or the PR's file list (a two-dot diff over a rebase shows
  peers' files, #5651), pasting its COMMIT MESSAGE: they read `gh pr diff`.

### 8-c. The live-test tiers

Run `/verify-pr`, which adds a **live-test of the changed behavior** to
`/check`; run `/check-docs` ONCE per PR, at the FINAL sha.

- **Deletion / DAG-order / state-cleanup change** → unmergeable until an
  integ's **destroy** step completes cleanly (`integ-destroy`); a CROSS-CUTTING
  change takes a BROAD-set fixture (multi-resource VPC / Lambda /
  Custom-Resource paths). A gate-only run's RED is a defect,
  never flake (#5699). Run it via **`/run-integ <name>`** (`/pick-integ`
  picks) — never raw `cdkd deploy` / `cdkd destroy` or real-AWS work outside a fixture.
- **Non-deletion source change** → still live-test the fixed path end to end
  (deploy → the redeploy that reproduced it → destroy); a change on EVERY Cloud
  Control type's path adds a multi-type fixture such as
  `cc-to-sdk-reroute-common-types-2` (#8145). A lane barred from
  real-AWS RUNS still WRITES the arm and dry-runs what needs no AWS: `bash -n`,
  each needle found in `src/` or a real cdkd log (a construct prints its
  synthesized logical id), shell functions called bare, never via `env -u`
  (rc 127), a `--recreate-via-cc-api` target SDK-recorded at that step; the
  parent runs it (#8675). After editing a
  fixture's `lib/**`, run `npm install` then `npx tsc --noEmit -p .` in it:
  `node bin/app.ts` strips types unchecked, so a prop the pinned aws-cdk-lib
  lacks vanishes from the template (#7781: `addPropertyOverride` it). Then synth the arm's phase and `jq` its key PRESENT;
  a REMOVAL arm synths its removal phase and `jq`s the key ABSENT first: an
  L2 re-emits its default (#7545). "No fixture can reach
  it" needs `grep -rl '<type's last segment>' tests/integration/*/lib` empty
  first (an L2 need not spell the full type; a resource it creates
  IMPLICITLY needs a synthed template grepped) — an existing fixture takes the new arm
  (#4369); a `cdkd rollback` path's arm is a `--no-rollback` failing deploy then
  the rollback command (#7341). A mode behind an env flag `verify.sh` does not set itself
  (`grep -n 'CDKD_INTEG_[A-Z_]*:-' <fixture>/verify.sh`, `RUN_ID` aside) is its
  own run: a PR on its path runs the flag and the ledger NOTE names the mode
  (#5577). A publish / upload path is SKIPPED when the destination already
  holds the object (the asset bucket persists across runs): take a fixture
  with a fresh destination and name the evidence the path ran (#6184).
- **A change to what cdkd PRINTS or DECIDES** (a message's text or line split,
  a refuse / adopt outcome, a refusal now answering BEFORE another: `<old text>`
  is the pre-empted one's, #9353) → `grep -rlF --include='*.sh' --include='*.ts'
  --include='*.mjs' --exclude-dir=node_modules '<old text>' tests/integration`
  (a top-level helper's hit means every fixture sourcing it); dropped AWS text (an id an SDK error echoes) has no
  literal, so grep its error code and API call, in fixtures the PR never edits
  too (#5268). Run each fixture named before merge, whatever the tier (#5046).
  Before an AWS run, a fixture whose newest PASS in
  `docs/_generated/integ-last-run.tsv` predates a pre-flight merged on its path
  has each phase read offline against `main`'s pre-flights (#8391).
- **Any diff with no `src/**` change** (docs, toolchain, CI, hooks, skills,
  tests, config) → exempt from the tiers above, never from `/verify-pr` step 9;
  never judge a CI job safe for your diff by its NAME. Both arms
  apply to a diff doing both:
  - **It changes what a command or gate DOES** → the verification IS that
    command (`.claude/hooks/run-tests.sh` for a hook, the workflow step's
    command for CI, `vp run check` for lint config, which lints `src/**` only).
    Run it BEFORE and AFTER, building the BEFORE tree in §8-d's throwaway tree,
    never `git checkout -- <path>` / `git restore`. Drive the FAILURE
    direction too, and guard the fix's SHAPE with a test under
    `tests/unit/scripts/` or a case in the hook's `<name>.test.sh`.
  - **It changes PROSE only** (a skill, a rule, a doc — including this file) →
    the CLAIMS are the artifact: resolve every gate, hook, skill, path, task
    and command it names against this repo, and RUN each command it sends.

### 8-d. Integ arms owe a discrimination proof (mutation-probe on real AWS)

Once the arm AS IT STANDS at the final sha has PASSED (a red on an unproven
fixture is unattributable): BEFORE the final integ when §8-b's early run is
that PASS, else AFTER it, never BESIDE any run of that fixture in any region
(`ship.md` §9), the merge waiting on the probe's RED (#5827) —
revert the fix, rebuild, run, confirm the arm goes RED
**at YOUR assertion — the probe's report QUOTES the line that fired**
(#6652); one at ANOTHER assertion proving the claim false (no unrelated
limitation) means rewriting the claim to what fired (#8198). A red
ELSEWHERE proves nothing: at the CREATE, a refusal of the shape under test
bars only THIS route — try another (`--replace`, step order) before
calling it unreachable and redoing `triage.md`'s CFn premise (#5204), while a
feature hitting an UNRELATED pre-fix limitation is dropped or worked around in
the throwaway tree only, never the PR, and re-run (#5414), at most two such workarounds
(#5528) — a third stops the probe for the parent; at an older step, harden it and
re-run (#5218). A refusal at the arm's OWN deploy, emitted by the route the
fix replaces while the fixed route accepts the shape, IS the symptom (#5507;
"accepts" means a fixed-route PASS: a permanent refusal can share the wording,
#7811) —
so is the fixture's SDK-route assertion (`provisionedBy` not sdk) failing on
the pre-fix run when cdkd's routing log line names the fix's property as the
cause (#5992); a refusal on either route is #5204's. A
GREEN pre-fix run BLOCKS the merge: rework the arm so the symptom reaches AWS
(#4927); a TIMING symptom (a cdkd wait racing an AWS-side duration) is made
deterministic by shrinking that wait with a per-type `--resource-timeout
'<Type>=<n>m'` on the fixture's command (a global value shrinks the competing
resource's too), plus a verdict that the shrink took
effect (#5975); an interrupt never races cdkd: a handler blocking on a
fixture-set SSM parameter, a resource after it, holds the window open (#9621). An AWS-side window no flag shrinks goes to the maintainer via
`AskUserQuestion` with the GREEN counts (#7731), offering a
unit-test proof AND a probabilistic arm with its measured pre-fix red rate
up front (#7793). A NEEDLE (hint, retry regex,
fixture refusal grep) is copied from cdkd's red output on EACH route, never
reasoned nor the `aws` CLI's (#5680); a refusal the
log tail lacks is the failed resource's `error.message` / `awsErrorCode` in
`s3://<bucket>/<prefix>/<Stack>/<region>/deployments/*.jsonl`; when that holds
only the code, AWS's text is the CloudTrail event's `errorMessage` (`aws
cloudtrail lookup-events ... --output json`; `text` breaks the parse). **Revert in a
THROWAWAY detached tree at the PUSHED final sha, never the lane's** (there
`dirty-path-restore-gate` refuses the restore and the classifier `cp`; a SECOND
probe in the throwaway tree restores the first's edit with
`CDKD_ALLOW_DIRTY_RESTORE=1`, never `git show >` around the gate: #5657). Inside
`bash -c` (zsh mangles `$B:src`), each copy written beside the file FIRST — a
redirect onto the file truncates it even when `git show` fails:

```bash
git -C <MAIN_CHECKOUT> worktree add --detach <MAIN_CHECKOUT>/.claude/worktrees/probe-<PR> <final sha>
bash -c 'P=<MAIN_CHECKOUT>/.claude/worktrees/probe-<PR>; B=$(git -C "$P" merge-base origin/main HEAD)
[ -n "$B" ] || { echo "no merge base - nothing reverted"; exit 1; }
for f in $(git -C "$P" diff --name-only --no-renames --diff-filter=M "$B" HEAD -- src/); do
  git -C "$P" show "$B:$f" > "$P/$f.pre" && mv "$P/$f.pre" "$P/$f"
done; git -C "$P" status --short'   # must list every ` M` src/ file of the diff
# then in that tree: mise trust && mise install && vp install && vp run build,
# run the fixture (a hook / CI BEFORE tree runs that command), and afterwards:
git -C <MAIN_CHECKOUT> worktree remove --force <MAIN_CHECKOUT>/.claude/worktrees/probe-<PR>
```

Run it UNNARROWED on the FINAL diff: a lane's file list is a hint, stale after a
fix round. For §8-c's hook / CI
BEFORE tree, replace `src/` with the changed command's own paths. A file NEW in
the PR stays, unimported by pre-fix code; one the fix DELETED or moved is
restored by hand. The pre-fix run can mint resources the fixture's sweep cannot
name: scan the account by stack prefix and resource family too. Probe each HALF
of a multi-part fix separately (per-resource checks collect FAILs and exit
after the last, #6169; a DEPLOY failure stops the run: drop that phase to prove
the next; where the kept half WAITS for the dropped call's effect, the RED is
that wait's timeout, before any assertion — budget it, #5657), and add a
NEGATIVE CONTROL. A fixture that EXITS at its first failing check proves only
its first new arm: probe the rest from a throwaway copy that prints each FAIL
and continues, then each arm alone on a clean stack, because an earlier
pre-fix arm's leftovers skew the next (#7751). Where the fix SKIPS
something, give the fixture a second, ORDINARY difference — a phase redeploying
a byte-identical template diffs as `NO_CHANGE` and never reads the flag under
test. More vacuity shapes:

- **Every assertion PREDATES your change → a regression net, not your
  proof.** `git diff origin/main -- <fixture>`, then add the one that
  could only pass AFTER it, guarded against vacuity — a `NOTE` naming your
  issue is that slot: make it a `FAIL` before the run (#4548).
- **When a fix REMOVES a behaviour, an assertion that it HAPPENS goes
  over-determined, not red.**
- **A self-compared baseline, or a 0 count with no prior 1, proves nothing**: change the value out of band first (#5649).

### 8-e. Watching runs and pollers

**Never leave a real-AWS run unwatched**: `/run-integ` step 5's watchdog. **ANCHOR the
predicate a poller waits on**: a line written only at the END
(`grep -q "^suite_rc="` — unanchored, `test_rc=` matches `typecheck_test_rc=`)
plus `kill -0 <YOUR run's PID>`, never `pgrep -f <name>` (it matches pollers
and peers too); over a state prefix, read
only `state.json` / `lock.json` (`deployments/` is always there). "Completed,
exit 0" is the rc of what you BACKGROUNDED, so run the long job as that call's
SOLE command.

### 8-f. Fixture environment prechecks

**Check a fixture's unstated PRECONDITIONS first**:

```bash
aws s3api head-bucket --bucket "cdk-hnb659fds-assets-<acct>-<region>"   # bootstrapped?
aws s3 ls "s3://cdkd-state-<acct>/cdkd-bootstrap/"                      # cdkd regions
```

**Docker is an environment blocker: prefer a fixture reaching the code
without it**; where one needs it (any `local-*`), verify registry reach FIRST: `docker pull hello-world` under a 120s cap. A
`[verify] SKIP` exits 0 and is NOT a pass.

### 8-g. Prose claims are verified to the bar code is

- **Sweep by CLAIM, over NORMALISED text** (every TRACKED file, comment leaders
  stripped, whitespace collapsed, matched across line breaks — never
  `git grep`), and fix the prose.
- **A COUNT is never repaired by recounting** — delete it (preferred), fence it
  with a floor AND a cap from a test that reads the code, or attribute it as a
  dated measurement. A correction is itself a claim: RUN it, and re-derive
  every `file:line` a fix round invalidated.

### 8-h. Reviewer findings are inputs, not verdicts

- **Fix what a reviewer DEMONSTRATES, nits included** — "pre-existing" or "not
  a regression" is no decline in a file the PR holds (#3640;
  `filing.md`'s scope tripwire still applies); WITHDRAW an addition whose part
  draws new findings, of any severity, three rounds running (#7392) or, in a FIX
  round, more than it closed: cut it, record the residue (#8206). A right
  finding can carry a wrong FIX: check the
  PREMISE (the live `gh pr view --json body`, #6198), and record a
  decline in the PR body. A spec reviewer's partly-met Expected is such a
  finding: meet it, or keep `Closes` only where `filing.md` lets the residue
  be `next` and the body names its issue.

### 8-i. Fresh deploys, and who verifies what

**A fresh deploy is a fresh FIXTURE** (`/new-integ`, then `/run-integ`), its
stack names UNIQUE: the account may hold production stacks. After teardown
(A/B too), sweep orphans it cannot reach (Lambda log groups via
`tests/integration/cr-log-groups.sh`,
RETAIN resources, Secrets in recovery, KMS keys pending deletion, what ANOTHER
service made: a Logs integration's OpenSearch, #8232), then AGENTS.md's leftover check, which `deployments/` survives. A
leftover a delete could not remove (a `DELETE_FAILED` stack, an in-use ENI) is
a cdkd-bug candidate before it is cleanup: A/B it first (#7934).

**The independent review round is the ORCHESTRATOR's; a LANE's own reviewers
never substitute for it** (#2383) — they are its children and
inherit its premise. The parent runs its round once the lane's push
is CI-green, ONCE, on the final sha — brief each reviewer with the maintainer's
design answers, "what does this break that CFn or the CDK CLI accepts?" and
"does each fix have the integ arm and §5-c TLA pair the lane report names
(`implement.md` §5-g)?", a missing one being a finding, #7663 (a
recurrence of a closed issue adds "can a THIRD instance of the class land?",
`implement.md` §5-b, #7037; a
redaction slice adds: "sweep every helper that returns or mutates the ORIGINAL
SDK error after the try — created-before-failure cleanup, orphan notes, retire
paths", #5161; a state machine adds the table to walk: path × previous side ×
desired side, #5611; a refusal or forward-only guard in `update()` adds "does
it fire on the rollback replay, whose diff runs BACKWARD?" —
`provider-replay-and-refusals.md`, #5730; so does the parent's FIX-ROUND brief that ADDS one, #5640; a PR-body "cannot be reached" line goes to the reviewer as a claim to break, #6133; a HAND replacement rule on a newly wired schema-mutable property
adds "does a record LACKING the key replace?", #5730), to read by explicit sha after
`git fetch origin +refs/pull/<N>/head:refs/review/pr-<N>` (`FETCH_HEAD` is
shared across worktrees; `fetch.prune` deletes a short `pull/<N>/head` ref). A later fix round goes with the delta to the reviewer whose finding it fixes —
a security finding's fix to the SECURITY reviewer (#5890). **The reviewer set is
`/review-pr`'s**, which sizes `src/**` only: count the FIXTURE into it too.
Add ONE reviewer from the provider that did NOT implement, same brief: it
catches must-fixes same-provider ones pass (#8206). From Claude: `perl -e 'alarm 1500;
exec @ARGV' codex exec -s read-only -o <existing dir>/codex.md "<brief>"
</dev/null` — without `</dev/null` it hangs on stdin (#8204).
