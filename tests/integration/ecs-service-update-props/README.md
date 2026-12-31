# ECS Service UPDATE-props Example (issues #975 + #5004)

An integration test that verifies `AWS::ECS::Service` property changes reach
AWS via `ECSProvider.updateService()` for two silent-drop classes: a CHANGED
field (#975) and a REMOVED field (#5004).

## Background

Before the #975 fix, `updateService()` never mapped `EnableECSManagedTags`,
`PropagateTags`, `LoadBalancers`, or `ServiceRegistries` into
`UpdateServiceCommand`. All four are in the provider's `handledProperties`
allow-list, so the resource stayed SDK-routed and `cdkd diff` correctly
detected a change — but deploy went green and state.json recorded the NEW
value while AWS silently kept the OLD value (a poisoned-state silent drop,
same class as #951 / #952).

A field REMOVED from the template is handled per property. A real
CloudFormation A/B (#5004) showed CloudFormation KEEPS the live value of
`PlatformVersion`, `HealthCheckGracePeriodSeconds`, `PropagateTags`,
`EnableECSManagedTags`, `EnableExecuteCommand`, `CapacityProviderStrategy`,
`PlacementConstraints` and `PlacementStrategies`, so cdkd sends nothing for
them (this fixture asserts `PlatformVersion` / grace are retained). It RESETS
`ServiceConnectConfiguration` to disabled, and cdkd does the same. Removing the WHOLE `DeploymentConfiguration` deliberately resets
NOTHING — that was live-probed as CloudFormation parity (PR #1805), so a reset
there would be the divergence. One level DOWN is different: dropping an
OPTIONAL member of a still-declared `DeploymentCircuitBreaker`
(`ResetOnHealthyTask`, `ThresholdConfiguration`) IS a removal CloudFormation
applies, and the provider now resets those two to their AWS defaults
(`true` / `{BOUNDED_PERCENT, 50}`) — issue #1861, exercised by phases 2 and 2c
below.

The #609 Service-property backfill emptied the `AWS::ECS::Service`
SDK-unwired set (AvailabilityZoneRebalancing / DeploymentController /
ForceNewDeployment / Monitoring / Role / ServiceConnectConfiguration /
VolumeConfigurations / VpcLatticeConfigurations are now handled by
`ECSProvider`), so every Service is SDK-routed. This fixture live-covers the
cheap members (see Phases below); the sibling `ecs-fargate` fixture covers
the SDK-routed delivery of `ServiceConnectConfiguration` +
`VolumeConfigurations`. The `provisionedBy != cc-api` guard remains so a
future SDK-unwired regression can't flip the route back and make the test
pass for the wrong reason.

### Not exercised live (#609) — unit-pinned instead

The following stay unit-only (exact SDK wire spellings + both update
polarities pinned in
`tests/unit/provisioning/ecs-service-config-props.test.ts`), because each
needs expensive/out-of-scope infrastructure this fixture deliberately avoids:

- **PlacementStrategies** — needs an EC2 launch type (container instances);
  already wired pre-#609 (issue #613 alias handling).
- **VpcLatticeConfigurations** — needs VPC Lattice target-group plumbing +
  an infrastructure role.
- **DeploymentController: CODE_DEPLOY** — needs CodeDeploy application /
  deployment-group plumbing; the explicit `{Type: ECS}` form IS live-covered
  here.
- **Role** — needs a classic ELB setup (legacy service role); create-only
  pass-through + replacement classification are unit-pinned.

### Exercised live elsewhere

- **GatewayConnectors** (#5634) — needs an `AWS::ECS::Gateway` (a two-AZ
  host-shared ALB) and a named container port, so it runs live in its own
  fixture, `tests/integration/ecs-service-gateway-connectors`.

## Resources

- **VPC**: Minimal VPC with 1 AZ and a public subnet (no NAT gateway)
- **ECS Cluster**: plain Fargate cluster (no Cloud Map / Service Connect)
- **Fargate Task Definition**: single container using a public ECR image
- **Fargate Service**: `desiredCount: 0` (no containers run), plain (SDK-routed)
- **CloudWatch Log Group**: container log streaming (`RemovalPolicy.DESTROY`)

## Phases (verify.sh)

1. **Phase 1 (base)**: deploy with `EnableECSManagedTags: false`,
   `PropagateTags: NONE`, `PlatformVersion: 1.4.0`,
   `HealthCheckGracePeriodSeconds: 30`, plus the #609 members
   `AvailabilityZoneRebalancing: DISABLED`, `DeploymentController: {Type: ECS}`,
   `Monitoring` (20s CPUUtilization) and a `ForceNewDeployment` nonce
   (all via the L1 escape hatch); assert `describe-services` shows them
   (`availabilityZoneRebalancing=DISABLED`; the service revision carries the
   20s monitoring; the controller may legitimately be
   omitted for the ECS default per the API docs), assert the deploy-time
   `observedProperties` captured `AvailabilityZoneRebalancing` +
   `DeploymentController.Type=ECS` (the reader's fallback), assert
   `cdkd drift` reports no phantom drift on any #609 member, and assert the
   Service is SDK-routed (`provisionedBy != cc-api`) so the test can't pass
   for the wrong reason. Phase 1h (#7880) then deploys
   `CDKD_TEST_UPDATE=empty-network`, which leaves the service's
   `NetworkConfiguration` as `{}` (ECS and CloudFormation refuse it): assert
   the deploy fails with cdkd's refusal, and the live subnets and the state
   record are unchanged.
2. **Phase 2 (update)**: redeploy with `CDKD_TEST_UPDATE=true` flipping to
   `enableECSManagedTags: true` / `propagateTags: TASK_DEFINITION` (#975) AND
   dropping `PlatformVersion` / `HealthCheckGracePeriodSeconds` (#5004); assert
   the #975 changes reach AWS AND the removed fields are RETAINED (`1.4.0` / `30`).
   It also drops `AvailabilityZoneRebalancing` and `Monitoring` (#1160): a
   CloudFormation A/B showed CloudFormation keeps `DISABLED` and resets the
   service revision's monitoring to `{metricConfigurations: []}`, so assert
   both.
3. **Phase 2b (force-nonce)**: redeploy with
   `CDKD_TEST_UPDATE=true,force-nonce` — the template is identical to phase 2
   except the `ForceNewDeployment.ForceNewDeploymentNonce` bump; assert a
   fresh rollout appeared (`deployments[0].id` changed), proving the
   object-to-`forceNewDeployment: true` translation (#609).
4. **Phase 2c (never-declared arm, #1861)**: the two optional
   `DeploymentCircuitBreaker` members have been undeclared since phase 2, so
   set them OUT OF BAND via `aws ecs update-service`
   (`resetOnHealthyTask: false`, `thresholdConfiguration: {COUNT, 9}`), assert
   that write landed, then redeploy with
   `CDKD_TEST_UPDATE=true,force-nonce,cb-rollback` — identical to phase 2b
   except `DeploymentCircuitBreaker.Rollback` flips back on, so the ONLY
   property change is inside the block. Assert the flip applied, then assert
   the out-of-band values SURVIVED. This is the arm that DISCRIMINATES the
   previous-present / current-absent removal rule from "re-serialize the
   struct whenever its declared content changed": both fit phase 2, only the
   removal rule fits this. Clobbering the members here would be a divergence
   in the opposite direction, destroying a value CloudFormation preserves.
5. **Phase 2d (default steady-state wait, #5571)**: `...,breaker` adds
   `BreakerSvc`, a one-task service with a deployment circuit breaker
   (`Rollback: true`). The deploy passes no wait flag; assert the rollout is
   `COMPLETED` with one running task the moment it returns.
6. **Phase 2e (circuit-breaker rollback fails the deploy, #5571)**:
   `...,breaker,breaker-fail` moves `BreakerSvc` to a task definition whose
   container health check always fails. Assert the default deploy exits
   non-zero with the circuit-breaker verdict (sentinel: the steady-state head
   on the same line) and the stopped-task command, then that the service and
   its state record are back on the phase-2d task definition.
7. **Phases 2f-2l (capacity provider strategy, #7711)**: `...,breaker,cps`
   enables the FARGATE capacity providers and adds `StrategySvc` on the
   FARGATE launch type; `cps-switch` moves it to a strategy; `cps-change`
   changes a Weight and drops a Base and a Weight (assert `[FARGATE 3/0,
   FARGATE_SPOT 0/0]`, CloudFormation's answer); then the Weight is changed
   out of band and `cdkd drift --revert` must restore it; finally
   `cps-rollback` changes it beside a queue SQS refuses, and the automatic
   rollback must restore it. ECS refuses each of these unless UpdateService
   forces a new deployment. Then `cps-drop` (2k) declares neither a strategy
   nor a launch type, so the record holds neither while the strategy stays
   live, and `cps-readd` (2l) declares Weight 6: cdkd cannot tell what is live
   from the record, sends it unforced, and must resend it forced when ECS
   refuses.
8. **Phase 2m (Service Connect revert, #9815)**: `connect` adds `ConnectSvc`,
   whose template leaves out the names ECS fills into the Service Connect
   lists; `connect-moved` changes its port. Assert the record carries no mark
   for the change, then change the port out of band: `cdkd drift --revert` must
   put it back instead of refusing.
9. **Phase 3 (destroy)**: destroy and assert the state file is gone.

## Run

```bash
STATE_BUCKET=cdkd-state-<accountId> AWS_REGION=us-east-1 ./verify.sh
```

Or via the skill: `/run-integ ecs-service-update-props`.
