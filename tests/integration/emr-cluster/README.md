# emr-cluster

Integration test for the `AWS::EMR::Cluster` SDK provider (issue #1043).
The type was `ProvisioningType: NON_PROVISIONABLE` when the provider landed
(AWS has since given it Cloud Control handlers) — this fixture is the
end-to-end proof of the SDK provider, built on the L1 `emr.CfnCluster` (aws-cdk-lib ships no L2 for
EMR clusters).

## Resources

- `AWS::EMR::Cluster` — smallest / cheapest legal shape: a single master
  node (1x `m5.xlarge`, no core/task), `emr-7.9.0`, in a public subnet.
  Billed per instance-hour — the fixture bounds wall clock to one
  create/update/destroy cycle, sets an `AutoTerminationPolicy` idle-timeout
  of 1 hour as a worst-case orphan cap, and `verify.sh` asserts the cluster
  is `TERMINATED` afterwards (by id AND with no active cluster carrying the
  fixture tag).
- `SessionCluster` (issue #5824) — a second single-node cluster on
  `emr-spark-8.0.0` (Spark + AmazonCloudWatchAgent) carrying the create-only
  `SessionEnabled` and `MonitoringConfiguration`, which `emr-7.9.0` cannot
  take; only `KeepJobFlowAliveWhenNoSteps` changes between phases. It has no steps and leaves
  `KeepJobFlowAliveWhenNoSteps` out (issue #9002): EMR's own default would end
  it during the create. Its configured log group
  (`/cdkd-integ/emr-cluster/session`) is not a stack resource and the
  instance profile cannot create it: the fixture asserts the configuration,
  not log delivery.
- `AWS::EC2::VPC` — minimal network (1 AZ, public subnet only, no NAT).
- `AWS::IAM::Role` + `AWS::IAM::InstanceProfile` — the EMR service role, the
  EC2 (JobFlow) instance profile the cluster runs under, and the automatic
  scaling role phase 3h's policy needs.

## Phases (verify.sh)

1. **Deploy** the baseline cluster and assert via
   `aws emr describe-cluster` that it is `WAITING`/`RUNNING` with the
   templated config (`StepConcurrencyLevel: 1`, `VisibleToAllUsers: true`),
   that the `MasterPublicDNS` output (`Fn::GetAtt`) matches the AWS-side
   value, and that state routes the resource via the SDK provider
   (`provisionedBy=sdk`). The same deploy creates `SessionCluster`; assert
   `SessionEnabled: true` and the CloudWatch log configuration (group,
   stream prefix, `STEP_LOGS: [STDERR]` only — every value differs from
   AWS's default) reached AWS, with `provisionedBy=sdk` (issue #5824), and
   that it reads `AutoTerminate: false` (issue #9002).
2. **Update** (`CDKD_TEST_UPDATE=true`): `StepConcurrencyLevel` `1 -> 5`
   (`ModifyCluster`), `AutoTerminationPolicy.IdleTimeout` `3600 -> 7200`
   (`PutAutoTerminationPolicy`), tag value change AND tag removal (`AddTags`
   / `RemoveTags`). Asserts the `ClusterId` is unchanged (in-place, no
   replacement). `SessionCluster` declares `KeepJobFlowAliveWhenNoSteps: true`,
   which must keep the same cluster and turn off the auto-termination the
   fixture set by hand just before (issue #9002). (`VisibleToAllUsers` is deliberately not exercised — AWS
   deprecated it, so `SetVisibleToAllUsers(false)` is a no-op; the provider
   still issues the call and its unit tests cover the mapping.)
2b. **Removal** (`CDKD_TEST_REMOVAL=true`, issue #1160): `StepConcurrencyLevel`
   is dropped from the template while a `removal` tag is added. `ModifyCluster`
   keeps a field it is not sent and cdkd sends no reset, as CloudFormation
   leaves it (CFn A/B on issue #1160), so the phase asserts the deploy warns
   naming the removed property and saying CloudFormation keeps it too, the live
   value stays `5`, and the companion tag landed. Phase 2
   is the negative control: it changes the property and must not warn.
2c. **Malformed scaling policy** (`CDKD_TEST_MALFORMED_SCALING_POLICY=true`,
   issue #7946): a `ManagedScalingPolicy` that is not an object has no policy
   to put, and CloudFormation refuses it. The deploy must be refused naming the
   block, before any call (the live `IdleTimeout` stays `7200`).
3. **Import round-trip** (issue #1090, follow-up to PR #1080 which added
   the provider's `import()` / `readCurrentState()`). `cdkd orphan
   CdkdEmrClusterExample/Cluster` drops ONLY the cluster row from cdkd
   state — AWS is untouched, and the phase asserts the cluster is still
   `WAITING`/`RUNNING` afterwards. `cdkd import CdkdEmrClusterExample
   --resource <logicalId>=<clusterId>` then re-adopts it. Asserts:
   - the re-adopted row carries the same `physicalId`, `resourceType`
     (`AWS::EMR::Cluster`) and `provisionedBy` (`sdk`);
   - `attributes` were persisted from the provider's `import()` return
     value (`Id` and `MasterPublicDNS`, both read from `DescribeCluster`)
     and match the live cluster. This became assertable only with PR
     #1099 / issue #1098 — before that, `import` discarded every
     provider's `attributes`, a gap this fixture's first draft surfaced;
   - the selective-mode merge preserved the unlisted sibling rows. The
     row count returning to its pre-orphan value is necessary but **not
     sufficient** — `buildStackState` merges by shallow spread, so a bug
     that corrupts a surviving row keeps the count intact. The phase also
     pins one witness sibling (the VPC row) and asserts its `physicalId`
     and full `properties` are byte-identical across the round-trip;
   - `observedProperties` was seeded from the **live** cluster by
     `readCurrentState`.

   **How the `observedProperties` check is made discriminating.** The
   phase-3 synth deliberately runs **without** `CDKD_TEST_UPDATE`, so the
   template says `StepConcurrencyLevel: 1` / `env=test` / `dropme=yes`
   while the live cluster is at `5` / `changed` / no-`dropme` after phase
   2. A bug that seeded `observedProperties` from the template rather
   than from AWS therefore **fails**. Under `CDKD_TEST_UPDATE=true` the
   two are byte-identical and the same assertions would pass either way,
   testing nothing — an earlier revision of this fixture had exactly that
   hole. The phase pins the divergence explicitly by *also* asserting
   `properties.StepConcurrencyLevel == 1`, so re-adding
   `CDKD_TEST_UPDATE` here breaks loudly instead of silently hollowing
   out the phase. `VisibleToAllUsers` is asserted as a structurally
   AWS-only field: it appears in neither synth mode (verified against
   `cdk.out`) but `DescribeCluster` always reports it.

   `ReleaseLabel` and `Instances.MasterInstanceGroup.InstanceType` are
   identical in template and AWS, so they are *shape* assertions, not
   discriminating ones — they check the `ListInstanceGroups` → role-keyed
   CFn reverse mapping, which is the bulk of `readCurrentState`'s work.

   **Why this extends `emr-cluster` rather than a dedicated `emr-import`
   fixture**: the round-trip needs a live cluster, and a separate fixture
   would launch a second one (another 5-15 min and another block of
   `m5.xlarge` instance-hours) plus duplicate the VPC / IAM / managed-SG
   scaffolding. Reusing the cluster this fixture already has running costs
   ~1 extra minute and zero extra instance-hours.

   **Why per-resource `cdkd orphan` and not whole-stack `cdkd state
   orphan`**: `cdkd deploy` does not propagate `aws:cdk:path` as an AWS
   tag (AWS reserves the `aws:` prefix), so whole-stack **auto** import
   cannot re-adopt the VPC / IAM / SG rows — they would stay out of state
   and leak on destroy. Dropping only the cluster keeps the destroy path
   complete and additionally exercises the selective merge.

   **What this phase does and does not cover.** It covers the
   explicit-`--resource` half of `EMRClusterProvider.import()`, the
   `attributes` persistence, and all of `readCurrentState` (including the
   instance-group reverse mapping). The `aws:cdk:path` tag-walk half that
   used to sit alongside it was **deleted** in issue #1134 — that path
   keyed on a tag `cdkd deploy` never emits (AWS reserves the `aws:`
   prefix), so it could never match and was structurally unreachable from
   any cdkd integ. `import()` now resolves only from `--resource` or a
   same-named CloudFormation stack (issue #1128 / #1130). Also uncovered:
   `buildAttributes` for clusters that report no DNS, CORE/TASK instance
   group bucketing, and the `INSTANCE_FLEET` branch of
   `reverseInstancesToCfn` — this fixture is master-only, on purpose, for
   cost.
3b. **Fix-forward of a failed cluster CREATE** (issue #4606). A
   `--no-rollback` deploy with `INJECT_CLUSTER_ORPHAN=true` adds
   `OrphanCluster`, whose bootstrap action names a missing script, so the
   cluster terminates with errors after `RunJobFlow` made it. The deploy runs
   as a temporary role (`cdkd-emr-ff-deny-<epoch>-<pid>`, assumable for 2
   hours, deleted right after and by `cleanup()`; a start-of-run sweep deletes
   tagged ones older than 2 hours) denied `SetTerminationProtection` / `TerminateJobFlows`, so the
   create's own cleanup fails and the rollback journal holds the cluster as a
   proven orphan. The `CLUSTER_FIX_FORWARD=true` redeploy creates a new
   cluster under the same logical id; it must settle the earlier one (named
   as already `TERMINATED_WITH_ERRORS`), keep the new one, drop the journal
   and exit `0` (before #4606: a warning and exit `2`). A plain deploy then
   removes the new cluster.
3c. **Instances replacement** (issue #5418) — `CDKD_TEST_INSTANCES_REPLACE=true`
   adds `Instances.AdditionalMasterSecurityGroups` (a fixture-owned SG), which
   CloudFormation answers by replacing the cluster. `cdkd diff` must mark
   `Instances` `[requires replacement]`; a plain deploy is refused
   (`STATEFUL_REPLACE_BLOCKED`, the type is in the stateful-recreate guard
   set) and leaves the cluster running; `--force-stateful-recreation`
   replaces it: a new ClusterId carrying the SG (and a one-node core group
   and a one-node task group, for Phases 3d and 3d2; the core group is added in the same deploy, so the SG change
   replacing ON ITS OWN is pinned by the `emrClusterInstancesReplaced` unit
   test, not here), and the re-adopted cluster
   terminated through its imported state record (so a broken import surfaces
   here as a cluster that never terminates).
3d. **In-place Instances changes** (issue #5422) —
   `CDKD_TEST_INSTANCES_IN_PLACE=true` resizes the replacement's core group
   1 -> 2 and adds `UnhealthyNodeReplacement: false`, both of which
   CloudFormation applies in place: the ClusterId must not change, the core
   group must read 2/2 `RUNNING` and the flag `False`.
3d2. **Out-of-band `Instances` change after 3d** (issue #9815) — the template's
   task group leaves out `Market`, which EMR fills in inside the list entry.
   Assert the resize left no mark on the record, then switch
   `UnhealthyNodeReplacement` out of band: `cdkd drift --revert` must put it
   back instead of refusing.
3e. **`UnhealthyNodeReplacement` removed** (issue #8006) —
   `CDKD_TEST_INSTANCES_REMOVAL=true` drops it while the core group stays at
   2. CloudFormation fails this removal; cdkd sends EMR's default: the
   ClusterId must not change and the flag must read `True`.
3h. **Automatic scaling policy** (issue #9821) — `CDKD_TEST_AUTO_SCALING=true`
   adds an `AutoScalingPolicy` that never scales to the core group. EMR then
   refuses `GetManagedScalingPolicy`, and `cdkd drift` must read that as "no
   managed policy", not as an unread property.
4. **Destroy** — terminates the Phase 3c replacement and `SessionCluster`.
   Asserts those cluster ids are `TERMINATED`, the Phase 3c SG and the
   VPC / state are gone. A leftover
   running EMR cluster is never acceptable (per instance-hour billing) —
   the phase asserts `aws emr list-clusters --active` reports no cluster
   carrying the fixture's constant tag (`cdkd-integ=emr-cluster`; scoped
   by tag rather than a bare "no active clusters at all" so an unrelated
   cluster in a shared account cannot false-fail the run), and the cleanup
   trap disables termination protection and terminates any that remain.

## Cleanup invariants

Two properties of `verify.sh` are load-bearing and easy to break by
"tidying":

- **The tag-scoped cluster sweep in `cleanup()` must run BEFORE `cdkd
  state destroy`.** Phase 3 deliberately opens a window (between `cdkd
  orphan` and `cdkd import`) where the cluster is live in AWS but absent
  from cdkd state. Nothing state-driven can clean it up there — only the
  sweep, which finds the cluster by name + tag. With `state destroy`
  first, an interrupted run leaves it to skip the untracked cluster and
  then block indefinitely on `delete-vpc`, because the running cluster's
  EC2 instances / ENIs hold the subnets, while the cluster keeps billing.
  (Observed live: an interrupted run wedged there for 18+ minutes.)
- **`INT` / `TERM` have their own handlers that exit explicitly**
  (`trap 'cleanup; exit 130' INT`). A bare `trap cleanup INT` would run
  cleanup and then *return to the interrupted point*, letting the script
  resume and potentially exit 0 — reporting PASS for a killed run.

- **An AWS API failure is never read as a definitive answer.** This bit
  the fixture repeatedly, in several shapes: a throttled `emr
  list-clusters` printing nothing and reading as "nothing leaked"; `if
  aws s3api head-object ... >/dev/null 2>&1` reading any error as "state
  file removed"; `wait_cluster_terminated` treating an unreadable state
  as `TERMINATED`. Every probe now distinguishes *gone* from *could not
  tell* and hard-fails as undetermined. There is deliberately no
  best-effort `cluster_state` helper any more — in assertion position
  `X="$(probe ...)"` aborts at the assignment under `set -e`, so the
  `FAIL` branch never prints; callers use `&& rc=0 || rc=$?` instead.
- **Teardown failures preserve evidence.** If `state destroy` fails or a
  cluster's termination cannot be confirmed, cleanup skips the VPC sweep
  (its deletes would fail against live ENIs anyway) and **keeps**
  `state.json` — nothing here sweeps the fixture's own IAM roles, so that
  file is the only record of what leaked. Both paths print a loud warning.

## Timing

EMR cluster creation to `WAITING` takes ~5-15 minutes and termination a
few more; expect a total wall clock of 20-40 minutes. The import
round-trip (phase 3) adds only a handful of API calls against the
already-running cluster — about a minute, no extra instance-hours.
Phase 3b launches two more single-node clusters (one fails in bootstrap,
one reaches `WAITING` and is then terminated): about 25 more minutes.
Phase 3c launches one more (the replacement, with a core node): about 10-15
more minutes. Phase 3d adds a second core node to it: about 5 more minutes.
`SessionCluster` is created beside the baseline cluster in phase 1, so it
adds instance-hours but no wall clock.

## Run

```bash
STATE_BUCKET=cdkd-state-<accountId> ./verify.sh
```
