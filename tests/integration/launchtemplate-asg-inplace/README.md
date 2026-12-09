# launchtemplate-asg-inplace

Regression integ for these bugs:

- **Issue #985**: an in-place UPDATE that changes a `Fn::GetAtt`-consumed
  derived attribute must propagate to a dependent that the diff would
  otherwise classify `NO_CHANGE`, in the SAME deploy.
- **Issue #1160** (ASG batch): a property REMOVED from the template must be
  reset to its CFn default on UPDATE — `UpdateAutoScalingGroup` has merge
  semantics (absent = unchanged), so pre-fix the old live value silently
  survived the removal.
- **Issue #3995**: `MetricsCollection` and `NotificationConfigurations` are not
  `CreateAutoScalingGroup` members, and pre-fix `create()` never sent
  `EnableMetricsCollection` / `PutNotificationConfiguration`, so CDK
  `groupMetrics` / `notifications` were missing after the FIRST deploy.
- **Issue #2762** (SDK-route backfill): `PlacementGroup`,
  `InstanceLifecyclePolicy` and `AvailabilityZoneIds` were SDK-unwired, which
  routed the whole group through Cloud Control. The fixture adds a spread
  `AWS::EC2::PlacementGroup`; phases 1-2 set `PlacementGroup` and
  `InstanceLifecyclePolicy` (`TerminateHookAbandon: retain`), and the removal
  phase drops both and adds `AvailabilityZoneIds` (the subnets' zone ids, read
  off the live group after phase 1 and passed in `CDKD_ASG_AZ_IDS`).

The fixture is a VPC + `ec2.LaunchTemplate` + `autoscaling.AutoScalingGroup`.
CDK renders the ASG's `LaunchTemplate.Version` as
`Fn::GetAtt [Lt, LatestVersionNumber]`. Toggling `CDKD_TEST_UPDATE=true` changes
only the LaunchTemplate's `instanceType` (t3.micro -> t3.small), which bumps the
LaunchTemplate's computed `LatestVersionNumber` from 1 to 2.

Pre-fix (#985), the ASG's raw template did not change and the diff-time
resolution saw the pre-update version "1", so the ASG was classified
`NO_CHANGE` and stayed pinned at version "1" — it only caught up on the NEXT
deploy (one deploy behind).

For the #1160 leg, phases 1-2 set non-default `HealthCheckGracePeriod` (90) /
`MaxInstanceLifetime` (604800) / `TerminationPolicies` (`['OldestInstance']`)
/ `AvailabilityZoneImpairmentPolicy` (zonal shift on, `ReplaceUnhealthy`) on
the ASG; toggling `CDKD_TEST_REMOVAL=true` keeps the phase-2 instance type
and drops those four properties from the template.

`desiredCapacity` / `min` / `max` are all 0 so no EC2 instances launch — the
deploy is cheap and the destroy is fast (no instance teardown wait).

## What verify.sh asserts

1. Phase 1: the LaunchTemplate is at version 1, the ASG's live
   `LaunchTemplate.Version` (`aws autoscaling describe-auto-scaling-groups`) is
   "1", and the four non-default ASG properties are live. The group metrics
   (`GroupMinSize`, `GroupMaxSize`) and the SNS notifications
   (`EC2_INSTANCE_LAUNCH`, `EC2_INSTANCE_TERMINATE`) are live after this first
   deploy (issue #3995).
2. UPDATE phase (`CDKD_TEST_UPDATE=true`, changes only `instanceType`): the
   LaunchTemplate advances to version 2 AND the ASG's live
   `LaunchTemplate.Version` is "2" in the same deploy — NOT "1" (the #985
   one-deploy-behind symptom). The four non-default ASG properties pass
   through unchanged (kept fields are never spuriously reset).
3. REMOVAL phase (`CDKD_TEST_REMOVAL=true`, drops the four ASG properties):
   what CloudFormation does — `MaxInstanceLifetime` cleared and no
   `AvailabilityZoneImpairmentPolicy` reported (issue #1160), while
   `HealthCheckGracePeriod` stays 90 and `TerminationPolicies` stays
   `['OldestInstance']` (issue #5004).
   Issue #4013: the ASG carries two `GroupMetrics` (all at `1Minute`) and
   this phase drops `GroupMaxSize` from the FIRST; `EnabledMetrics` must be
   exactly `GroupDesiredCapacity GroupMinSize`. Then `cdkd drift` must report
   the ASG clean against its observed baseline, against a template-shaped
   observed `MetricsCollection`, and on a legacy record with no
   `observedProperties` (no `MetricsCollection` change). While the
   template-shaped observed baseline is planted, `GroupMinSize` is disabled out
   of band, `cdkd drift` must report it, and `cdkd drift --revert` must restore
   the exact set from that two-entry baseline (pre-fix it keyed to the last
   entry and sent nothing); drift must then be clean on the original record.
   Every planted state record is restored, by the cleanup trap on a failure
   too.
   Issue #2762: phases 1-2 have the placement group and `retain` trigger live;
   this phase clears the placement group, keeps the policy (a real
   CloudFormation A/B: it sends `PlacementGroup: ""` and nothing for the
   policy), and has `AvailabilityZoneIds` live and recorded. The `Asg` record
   is `provisionedBy=sdk` after phases 1 and 3.
   Issue #7942: two more deploys of this template with a `LaunchTemplate`
   holding only `Version` (`CDKD_TEST_LT_SPEC=no-id`, refused by the deploy
   pre-flight; `if-novalue`, the id behind an `Fn::If` to `AWS::NoValue`,
   refused by the provider before any write). Each must exit non-zero with its
   refusal, and the live and recorded launch template must not change
   (pre-fix both exited 0 and dropped the block).
4. Clean destroy (ASG gone, LaunchTemplate gone, placement group gone, state
   gone).

## Run

```bash
STATE_BUCKET=cdkd-state-<accountId> bash verify.sh
```
