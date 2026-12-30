# ecs-bluegreen

Real-AWS coverage for ECS Service `LoadBalancers[].AdvancedConfiguration`
(the built-in blue/green deployment shape) — issue #1480, follow-up to
the #1473 silent-drop fix.

## What it proves

- `DeploymentConfiguration.Strategy: BLUE_GREEN` and the whole
  `AdvancedConfiguration` block (AlternateTargetGroupArn /
  ProductionListenerRule / TestListenerRule / RoleArn) reach real AWS via
  cdkd's SDK-routed `ECSProvider.createService()` — asserted by reading the
  service back with `describe-services` and comparing every member against
  the exact resources this run created (from cdkd state outputs, never name
  guesses).
- Clean destroy with 0 orphans across the ALB / target-group / listener-rule
  / infra-role / VPC teardown order.

## Deliberate scope

- `desiredCount: 0` — no task ever launches; the run costs a few minutes of
  an idle internal ALB.
- An UPDATE that keeps blue/green is not run here: the UpdateService forward
  of the same block is pinned by unit tests (`ecs-provider.test.ts`, issue
  #1473).
- go-to-k/cdkd#9756 phases (`CDKD_TEST_9756=rolling`): phase 1d drops the
  strategy, bake time, lifecycle hook and the blue side, as ECS shifts
  production to green on create (asserted
  `ROLLING`, bake time 0, no hooks, as CloudFormation leaves it). Phase 1e
  adds a hook with the AWS CLI and asserts `drift --revert` clears it.
- go-to-k/cdkd#7538 phases (`CDKD_TEST_7538`): two rolling services attached
  to their own target group and Cloud Map service. Phase 1b drops
  `KeepSvc7538`'s `LoadBalancers` / `ServiceRegistries` (asserted still
  attached, as CloudFormation keeps them) and `DetachSvc7538`'s together with
  its target group and Cloud Map service (asserted detached and deleted).
  Phase 1c removes `KeepSvc7538`'s target group and Cloud Map service in a
  later deploy (asserted detached and deleted). With `desiredCount: 0` no
  task registers in Cloud Map, so the delete's wait for registered tasks to
  drain is covered by unit tests only.
- The `LoadBalancers` block is injected via the L1 escape hatch because the
  ECS L2 does not model `AdvancedConfiguration`. The override's tokens still
  resolve to Ref/GetAtt in the synthesized template (cdkd's analyzer derives
  the implicit ordering edges from them); the explicit `node.addDependency`
  edges are deliberate belt-and-suspenders.

## Run

```bash
AWS_REGION=us-east-1 STATE_BUCKET=cdkd-state-<accountId> bash verify.sh
```
