---
name: hunt-bugs
description: Proactively hunt for cdkd bugs by deploying real CDK apps that exercise common-but-untested AWS resources, configs, and CloudFormation notations against real AWS, then fix what breaks. Use for a periodic "find latent bugs" sweep, not for verifying a specific change.
argument-hint: "[area hint, e.g. 'custom resources' | 'UPDATE paths' | 'CFn intrinsics']"
---

# cdkd Bug Hunt

Find latent cdkd bugs the way real users hit them: write a small CDK app using a
resource / config / CFn notation **cdkd has not exercised yet**, deploy it to
real AWS, and watch what breaks — on deploy AND destroy. Reading the source finds
*suspected* bugs; deploying finds *real* ones. Exploratory and possibly
expensive, acceptable only because every deployed resource is destroyed and
verified gone ("Cleanup is non-negotiable" below).

## Core principles

1. **Many-people-hit beats niche.** Prioritize daily CDK patterns (S3→Lambda
   notifications, `BucketDeployment`, Lambda `logRetention`,
   `AwsCustomResource`, `LambdaRestApi`, adding a GSI / changing a property on
   redeploy, `grant*` IAM, cross-stack refs) over exotic edge cases.
2. **UPDATE and DESTROY are where bugs hide** (replacement classification,
   silent drops, custom-resource hangs, delete ordering, state cleanup):
   always test both.
3. **Check coverage first** — hunt in genuinely-uncovered territory:
   ```bash
   grep -rln "BucketDeployment\|addEventNotification\|logRetention\|AwsCustomResource\|LambdaRestApi\|NodejsFunction" tests/integration/
   ```
4. **Parallelize, ~4-5 in flight, from ONE pre-synthesized assembly**:
   parallel re-synths collide on the `cdk.out` lock. `npx cdk synth -q` once,
   then `node dist/cli.js deploy <Stack> -a "$HUNT_DIR/cdk.out" ...` per stack.

## Workflow

### 1. Pick targets

**First list what recent hunts already tried**, and (without an area hint)
avoid repeating a resource family with the operation path it was tried with. Every deployed
hunt stack, manual runs included, leaves versions of `cdkd/CdkdBughunt<run id><StackName>/.../state.json`
in the versioned state bucket, and the stack name says what it tried:
```bash
SINCE=$(date -u -v-14d +%F 2>/dev/null || date -u -d '14 days ago' +%F)
aws s3api list-object-versions --bucket "cdkd-state-$(aws sts get-caller-identity --query Account --output text)" \
  --prefix cdkd/CdkdBughunt --output text \
  --query "Versions[?LastModified>='${SINCE}' && ends_with(Key,'/state.json')].[LastModified,Key]" \
  | grep -v '^None' | awk '{split($2,k,"/"); print substr($1,1,10), k[2]}' | sort -u -k2,2 | sort \
  | awk '{n=$2; sub(/^CdkdBughunt/,"",n); if (!match(n,/^r[0-9]+/)) next
          r=substr(n,1,RLENGTH); if (!(r in g)) {o[++c]=r; d[r]=$1}
          g[r]=g[r]" "substr(n,RLENGTH+1)}
         END {for (i=1; i<=c; i++) print d[o[i]], o[i]":"g[o[i]]}'   # one line per run
gh issue list --state all --label bug --search "bug-hunt in:body created:>=${SINCE}" --limit 100
gh pr list --state all --search "bug-hunt in:body created:>=${SINCE}" --limit 100
```

Then use the area hint, else 3-5 common-but-untested patterns, from any
resource type. Without an area hint, each run differs from the previous one in
resource families AND in the operations its scenarios lean on. The common
operations are deploy (create and update), destroy, `diff` and `drift`
(especially `drift --revert`), and they come first. They are not the limit:
any cdkd command or flag counts (list them from `node dist/cli.js --help` and
each command's `--help`, not from memory), and when recent hunts already
leaned on the common ones, pick one they have not used. Update and destroy are
still tested every run (principle 2). Without an area hint, the patterns
within one run also differ from each other in the operations they lean on and
in resource family: one operation applied across several resources is one
pattern's worth of coverage, not a run's. Among common patterns (principle 1),
prefer the fragile paths, picked by each pattern's hypothesis (below) rather
than in turn: replacement, rollback, import, cross-resource references, custom
resources, delete ordering, switching between mutually exclusive properties.
A pattern that only updates scalar properties of resources the integ tests
already cover rarely finds anything. Resources with an SDK provider stay in
scope through the fragile paths above; common resources with no SDK provider
(they go through Cloud Control) get a share of the run too. In both, favor
steps where CloudFormation would behave differently.

**A pattern is a user scenario, not one command over some resources.** It is a
set of resources plus a sequence of two or more cdkd operations a user would
run in a row, besides the deploy that creates them and the destroy that
removes them, where each step acts on the state the previous one left, with
the failures and out-of-band changes real use brings. Two shapes, as examples
only: an update deploy under `--no-rollback` that fails partway, then
`cdkd rollback`; a resource orphaned, then imported back. Before scaffolding,
write each pattern's plan: the steps, and after each one what AWS and the
state should hold and what the command itself should print or exit with (a
`diff` line, a refusal). A plan that reads as one command over several
resources is too thin; extend its sequence.

**Start each pattern from a hypothesis of where a bug may be**, not from a
resource. Two sources that have paid off, among others:
- A recent fix that covered one path, type or flag: try the other paths that
  reach the same mechanism
  (`gh pr list --state merged --search "fix in:title" --limit 50`).
- A promise a `docs/` page makes about a command's behavior: design a scenario
  that would break it, and check the promise at each step.

### 2. Scaffold a throwaway app

`vp run build` first (the CLI runs from `dist/`). **Pick a run id before
anything else**: concurrent hunts share one account and one state bucket, so
every name this hunt creates carries it.
```bash
RUN="r$(date +%H%M)${RANDOM}"; HUNT_DIR="/tmp/cdkd-bughunt-${RUN}"; echo "$RUN"
```
Shell variables may not survive between commands: write the printed id
literally wherever `${RUN}` appears below. One CDK app under `$HUNT_DIR`, one
stack per pattern, named `CdkdBughunt${RUN}<Resource><Scenario>`
(`SqsDlqReplace`, not `Body`) so step 1 of a later hunt can read it back.
`pnpm install --ignore-workspace`, then `npx cdk synth -q`. State bucket:
`cdkd-state-$(aws sts get-caller-identity --query Account --output text)`.
**Record every stack you are about to deploy into the bug-hunt sentinel**
(this arms the cleanup gate):
```bash
.claude/skills/hunt-bugs/bughunt-track.sh add "CdkdBughunt${RUN}S3NotifyRollback" "CdkdBughunt${RUN}BucketDeployDelete" ...
```

### 3. Deploy (parallel, capped)

`node dist/cli.js deploy <Stack> -a <path-to-cdk.out> --state-bucket <bucket>`,
each to its own log. Where cheap, add a **functional** check (put an S3
object, confirm the notification fired): a clean summary proves nothing.
Then run each pattern's planned steps in order, and after each one check AWS,
the state (`cdkd state show`) and the command's own output and exit code
against the plan. A step that changes the template uses an app variant
synthesized up front to its own directory
(`npx cdk synth -q -o cdk.out.<step>`, then `-a` that directory): never
re-synth while deploys run (principle 4). Judge each difference by each
command's `docs/` page first: a broken promise is a finding even where
CloudFormation behaves the same; parity clears only what no page promises.
§4's update and §5's destroy come on top of these steps.

**Secrets, where the pattern takes one.** When a resource takes a secret in
real use (a database or user password, an API key or token, a connection's
credentials, a container's environment), pass it the way users do: a
`NoEcho` parameter, or a `{{resolve:secretsmanager:...}}` /
`{{resolve:ssm-secure:...}}` reference to a secret this run creates under the
`CdkdBughunt${RUN}` name with a made-up value (never an existing secret; delete
it in §5). Use the value whole and, where the pattern does, in another form
(`Fn::Join`, `Fn::Base64`; `Fn::Split` only over a `NoEcho` value, since
CloudFormation cannot split a `{{resolve:...}}` one), and search for every
form. Search every output the run produces (deploy, diff, drift, events,
`state show`, `export`, `local`, `--verbose`, error and refusal messages) and
every state-bucket object the run wrote, in all versions: state, rollback
journal, exports index, orphans, `deployments/*.jsonl`. A hit is a
candidate for §6's three questions unless `SECURITY.md` or the secrets docs (`docs/state-management-secrets.md`,
`docs/cli-diff-secrets.md`, `docs/cli-drift-secrets.md`) name that exact place
as storing or showing it in the clear; logs and error messages are never
covered. A secret the pattern puts into a name or other identifier is public
wherever it appears, and so is one read back from a place the AWS console
shows in the clear, such as a `String` SSM parameter (`SECURITY.md`): never a
finding. Past leaks came through `--verbose` logs, nested stacks, rollback,
refusal messages and diff / drift output;
`gh issue list --state closed --search "secret in:title"` shows their shapes.
An issue or PR for a hit names where it appeared (file or key, JSON path, log
line), never the value.

### 4. Test an UPDATE

For at least one stack, `cdkd diff` then redeploy a changed property; verify
it reached AWS and was NOT a surprise replacement.

**Per Cloud Control-routed type** (`provisionedBy: 'cc-api'` in state), on one
resource: change ONE property served by the service's main update call (a
`Description`, an action, a setting; not a tag, priority or name) with the
rest unchanged, then change that property out of band and `drift --revert`.
Some update calls refuse the read-model spelling Cloud Control sends for the
untouched ones (#6676). Skip a type with no such property; compare a refusal
with a CloudFormation A/B stack.

### 5. Destroy + verify zero orphans — non-negotiable

Destroy **every** stack
(`node dist/cli.js destroy <Stack> --state-bucket <bucket> --force`), verify
nothing leaked, then clear the sentinel:
```bash
# state-side: no state.json for this run (deployments/*.jsonl legitimately survives)
aws s3 ls s3://<bucket>/cdkd/ | grep "CdkdBughunt${RUN}"
bash tests/integration/cr-log-groups.sh <region> <Stack>...  # Lambda's log groups; A/B <Stack:0:25> if unshared
# sweep CdkdBughunt${RUN} + scenario orphans, and (A/B too) by family: a failed
# create's remnant (#8063), what ANOTHER service made (Logs OpenSearch, #8232)
.claude/skills/hunt-bugs/bughunt-track.sh verify   # state.json + log groups gone (A/B 25 chars too)
.claude/skills/hunt-bugs/bughunt-track.sh clear    # only after orphan-zero
```
If destroy failed or left orphans, **delete them by direct AWS API call before
doing anything else**. **Clean up only your own run id**: a `CdkdBughunt*`
stack or resource with another id belongs to a concurrent or earlier hunt —
report it, never destroy or delete it.

### 6. On a confirmed bug: file an issue, then fix it — with a unit test

**A bug is confirmed only after three questions; one "no" and it is not
filed** (#9185; the policy is
[What cdkd does not address](../../../docs/cloudformation-compatibility.md#what-cdkd-does-not-address)):
1. Does CloudFormation deploy the same template? Deploy it there and put the
   result in the issue; a run over fake clients does not answer this. For a
   failed deploy or a rollback, ask it of the template without the failure
   you injected.
2. Would a real app do this? Name the reason someone writes it. A combination
   invented to reach a code path is not one.
3. For an exposure: is it still a secret where cdkd took it from? A name, or a
   value read back from a place the console shows in the clear, is not. One
   the template passes by reference or `NoEcho` is, wherever else it is used.

**An exposure must pass all three, not only the third.** "The mask was missed"
is not enough. Not an exposure:
- by 1: a piece cut out of a `{{resolve:...}}` reference;
- by 2: a secret no one has (one to three characters, or equal to a public word
  of the template), and one cut, joined, encoded or passed through stacks only
  to see whether the mask follows. Splitting assumes the app knows the secret's
  format: say why it does;
- by 3: a queue named after a secret, a copy of a `String` SSM parameter.

The issue names the app, a realistic value, and who can read the secret now
who could not before: count everyone who can read the place it landed (the
state bucket and its old versions, a CI log), not only the operator.

**Always file a GitHub issue for every confirmed bug**, even when fixing it in
the same session, and close it from the PR (`Closes #<n>`). The body carries
the real repro (the CDK app and the exact deploy-update-destroy sequence) and
the four classification lines (scales in
[../../rules/session-report.md](../../../.claude/rules/session-report.md), which never
auto-loads), with `Severity` / `Effort` ALSO as labels, which the fix PR
inherits — never hand-add.
Filing shapes and the mint-vs-fold decision are in
[../work-issues/references/filing.md](../work-issues/references/filing.md).

When you then WORK an issue — this hunt's own or one already filed — **run
the work-issues skill and follow it** (`/work-issues` or `$work-issues`; its
§0 screens untrusted comments, its §4 claims the issue BEFORE the first edit,
and its `implement.md` §5-b closes the class, not the instance). Then fix:

1. **Root-cause it** in `src/` (replacement-rules, the provider's
   create/update/delete, the diff calculator, the DAG, the intrinsic resolver).
2. **Fix it in a lane tree, never in the main tree.** Which tree depends on the
   launch mode — run the probe in
   `.claude/skills/work-issues/references/launch-mode.md`, never re-implement it.
   IN-PLACE (an Orca / ADE worktree) creates no nested worktree and never
   commits onto the branch the tree arrived on (`work-issues/references/ship.md`
   §9 restores it).
3. **Add a unit test that fails without the fix and passes with it** —
   mandatory: a bug found by integ MUST leave a unit test behind.
4. **Re-run the live repro with the fixed binary**, then destroy it, `verify`,
   and `clear` (§5) in its OWN call before the first commit: the gate
   blocks your commit while your stacks are tracked and judges a command
   before it runs, so `clear && git commit` is refused whole (#6106).
5. **Add a committed integ fixture** under `tests/integration/<name>/`
   exercising the fixed path end-to-end, in the SAME PR — never defer it.
6. Run `/verify-pr`, then open the PR.

### 7. Close the class, not just the instance

For every finding, ask whether its root cause is a *class* (a recurrence of
a CLOSED issue or a sibling a review turns up proves one); a class owes
work-issues `implement.md` §5-b's three things (its test on a
`Class-closure-test:` PR-body line). A class is
the same mechanism reachable from other types or paths. Typical shapes: a
hand-maintained list a type can be missing from, a fail-open default (an
unknown case treated as safe), a per-type special case where a general rule
belongs, a read that trusts one answer from an eventually consistent API.
Search open and closed issues for the same root cause.

Then, unasked, find the CHECK that should have caught it (a ledger, a
generated table, a probe). A finding inside its stated bounds
makes the BOUND the class: widen the check (or file it, as #7683) to list the
whole population, not hunt siblings one by one. Measure each sibling found by
reading, on AWS and by CloudFormation A/B; a code comment is not a
measurement.

If the class is real and no issue closes it yet (a cross-type audit, or a
generated table with a CI gate), file one: the class, every known instance,
the closing audit or gate, and its constraints (no performance or
safety regression). Its body says it is prevention, not a finding. If one
exists, add the new instance to it as a comment.

## Cleanup is non-negotiable (markgate-enforced)

- `bughunt-track.sh add <stacks...>` records deployed stack names in the
  gitignored sentinel under `.markgate-bughunt-pending.d/` (one file per
  owner).
- The `bughunt-clean` gate (`.claude/hooks/bughunt-clean-gate.sh`) **blocks
  `git commit` / `gh pr create` on YOUR tree's tracked stacks, and
  `gh pr merge` on YOUR SESSION's in any tree** (#1615, #7473); another
  session's stacks only print a notice. A resume (`claude -r` / `-c`) changes
  the session id: re-run `add` of your stacks from the arming tree.
- `verify` confirms each tracked stack's `state.json` is gone; `clear` removes
  your stacks, run ONLY after orphan-zero.

**Concurrent hunts are safe** when each runs in its own worktree and uses its
own run id (§2): the sentinel is per-owner (owner key: the worktree, see
`bughunt-track.sh`), and names and cleanup are scoped to the run id. Run one
hunt's add/verify/clear from the same worktree.

## Gotchas

- **AWS Emulator**: build the image per `docs/aws-emulator.md` (the `aarch64`
  rpm on Apple silicon). It does not evaluate IAM: re-run every IAM-dependent
  path on real AWS (#6272).

- **Filing an issue attracts malware bait**: AGENTS.md's "Never download ...
  untrusted third-party content" rule applies to every comment on it.
