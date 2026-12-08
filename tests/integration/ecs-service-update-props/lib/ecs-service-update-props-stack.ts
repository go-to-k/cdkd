import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as sqs from 'aws-cdk-lib/aws-sqs';

/**
 * ECS Fargate Service create/UPDATE-props example stack (issues #975 / #5004 /
 * #1165).
 *
 * Exercises the SDK-routed `ECSProvider.createService()` / `updateService()`
 * path. Before the #975 fix, `updateService()` never mapped
 * `EnableECSManagedTags`, `PropagateTags`, `LoadBalancers`, or
 * `ServiceRegistries` into `UpdateServiceCommand`, so a template change to any
 * of them was a silent drop: `cdkd diff` detected it, deploy went green,
 * state.json recorded the NEW value, but AWS kept the OLD value. Issue #1165
 * adds a custom `DeploymentConfiguration` (a CFn PascalCase nested object) that
 * before the fix was passed raw into the SDK's camelCase input slot and
 * silently dropped on create AND update.
 *
 * CRITICAL — this Service MUST stay on cdkd's SDK provider path (NOT Cloud
 * Control). Since the #609 Service-property backfill the `AWS::ECS::Service`
 * SDK-unwired set is EMPTY, so every Service (including the sibling
 * `ecs-fargate` fixture's, which sets ServiceConnectConfiguration +
 * VolumeConfigurations) is SDK-routed; verify.sh still guards
 * `provisionedBy != cc-api` so a future SDK-unwired regression can't flip the
 * route back and make the test pass for the wrong reason.
 *
 * The #609 additions exercised live here (cheap, control-plane only):
 * - AvailabilityZoneRebalancing: DISABLED (non-default) in phase 1 — read back
 *   via describe-services; DROPPED in phase 2, where CloudFormation keeps the
 *   live value (#1160 A/B), so verify.sh asserts DISABLED is retained.
 * - DeploymentController: { Type: ECS } explicit — CreateService must accept
 *   the member; describe-services may legitimately omit it for the default
 *   ECS controller (SDK API doc), so the strong assert is on the deploy-time
 *   observedProperties (the reader's {Type: ECS} fallback).
 * - Monitoring: 20s CPUUtilization in phase 1, DROPPED in phase 2 —
 *   DescribeServices has no member for it, so verify.sh reads the service
 *   revision. CloudFormation resets it to `{metricConfigurations: []}` on
 *   removal (#1160 A/B), and so must cdkd.
 * - ForceNewDeployment: the nonce is bumped in the `force-nonce` phase (2b)
 *   and verify.sh asserts a fresh rollout (deployments[0].id changed).
 *
 * NOT exercised live (unit-pinned in ecs-service-config-props.test.ts —
 * see the README "Not exercised live" section for the recorded rationale):
 * PlacementStrategies (needs EC2 launch type), VpcLatticeConfigurations
 * (needs VPC Lattice plumbing), DeploymentController CODE_DEPLOY (needs
 * CodeDeploy plumbing), Role (needs a classic ELB setup).
 *
 * Cost: the main Service's desiredCount is 0 (no task ever launches). Only
 * phases 2d / 2e add a one-task service (`BreakerSvc`) for the circuit-breaker
 * arm (go-to-k/cdkd#5571), torn down by phase 3.
 */
export class EcsServiceUpdatePropsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // Mode list: '' (phase 1) | 'true' (phase 2) | 'true,force-nonce'
    // (phase 2b — same template as phase 2 EXCEPT the ForceNewDeployment
    // nonce) | 'true,cb-rollback' (phase 2c — same template as phase 2 EXCEPT
    // DeploymentCircuitBreaker.Rollback flipped back on, issue #1861).
    // `includes('true')` keeps the phase-2 shape monotonic across
    // the later mode list (the #1543 mode-gated-resource rule).
    const updateMode = process.env.CDKD_TEST_UPDATE ?? '';
    const isUpdate = updateMode.includes('true');
    const isForceNonce = updateMode.includes('force-nonce');
    const isCircuitBreakerRollbackFlip = updateMode.includes('cb-rollback');
    // go-to-k/cdkd#5571 (phases 2d / 2e): `breaker` adds a SECOND, running
    // service guarded by a deployment circuit breaker; `breaker-fail` (which
    // contains `breaker`, so the service stays declared — the #1543
    // monotonic-token rule) moves it to a task definition whose container
    // health check always fails.
    const hasBreakerService = updateMode.includes('breaker');
    const isBreakerFail = updateMode.includes('breaker-fail');
    // go-to-k/cdkd#7880 (phase 1h): `empty-network` leaves the phase-1
    // service's NetworkConfiguration as `{}`, which ECS and CloudFormation
    // refuse; cdkd must refuse it before any call.
    const isEmptyNetwork = updateMode.includes('empty-network');

    // Minimal VPC (1 AZ, no NAT gateway to minimize cost).
    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 1,
      natGateways: 0,
      subnetConfiguration: [
        {
          name: 'Public',
          subnetType: ec2.SubnetType.PUBLIC,
          cidrMask: 24,
        },
      ],
    });

    // Plain ECS Cluster — NO defaultCloudMapNamespace / Service Connect, so
    // the Service below does not gain an SDK-unwired property that would flip
    // it to the Cloud Control routing.
    const cluster = new ecs.Cluster(this, 'Cluster', {
      vpc,
      clusterName: 'cdkd-ecs-svc-update-props-test',
    });

    // issue #1165: RuntimePlatform (Graviton/ARM64) + EphemeralStorage are
    // nested CFn PascalCase objects on the TaskDefinition that ECSProvider
    // passed RAW into the SDK's camelCase RegisterTaskDefinition slots, so a
    // custom CpuArchitecture / SizeInGiB was silently dropped (task registered
    // as the default X86_64 / default ephemeral storage). verify.sh reads them
    // back via describe-task-definition.
    const taskDefinition = new ecs.FargateTaskDefinition(this, 'TaskDef', {
      memoryLimitMiB: 512,
      cpu: 256,
      runtimePlatform: {
        cpuArchitecture: ecs.CpuArchitecture.ARM64,
        operatingSystemFamily: ecs.OperatingSystemFamily.LINUX,
      },
      ephemeralStorageGiB: 30,
    });

    const containerLogGroup = new logs.LogGroup(this, 'AppContainerLogGroup', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      retention: logs.RetentionDays.ONE_DAY,
    });

    taskDefinition.addContainer('AppContainer', {
      image: ecs.ContainerImage.fromRegistry('public.ecr.aws/amazonlinux/amazonlinux:latest'),
      memoryLimitMiB: 512,
      logging: ecs.LogDrivers.awsLogs({
        logGroup: containerLogGroup,
        streamPrefix: 'cdkd-ecs-svc-update-props',
      }),
      command: ['echo', 'hello'],
      // issue #1165: LinuxParameters is a nested CFn PascalCase object on the
      // container definition that ECSProvider passed raw into the SDK's
      // camelCase `linuxParameters` slot, silently dropping it. `initProcessEnabled`
      // is Fargate-compatible; verify.sh reads it back via describe-task-definition.
      linuxParameters: new ecs.LinuxParameters(this, 'LinuxParams', {
        initProcessEnabled: true,
      }),
    });

    // issue #1173: RestartPolicy is a ContainerDefinition sub-field that
    // convertContainerDefinitions never mapped, so it was silently dropped on
    // RegisterTaskDefinition. It is Fargate-compatible (platform 1.4.0+), so it
    // registers on this task def. Injected via the L1 escape hatch (PascalCase)
    // so the wire shape is exactly what a hand-written template emits; verify.sh
    // reads it back via describe-task-definition AND asserts the deploy-time
    // observedProperties captured it in CFn PascalCase.
    const cfnTaskDef = taskDefinition.node.defaultChild as ecs.CfnTaskDefinition;
    cfnTaskDef.addPropertyOverride('ContainerDefinitions.0.RestartPolicy', {
      Enabled: true,
      RestartAttemptPeriod: 60,
    });

    // Plain Fargate Service (desiredCount: 0). NO serviceConnectConfiguration,
    // NO addVolume — stays SDK-routed.
    //
    // Two directions are exercised across the phases:
    //
    // #975 (add-on-update): EnableECSManagedTags / PropagateTags
    //   Phase 1 (base):   EnableECSManagedTags: false, PropagateTags: NONE (CDK
    //                     renders nothing for NONE, so the property is absent).
    //   Phase 2 (update): enableECSManagedTags: true, propagateTags:
    //                     TASK_DEFINITION -> verify.sh asserts both reach AWS.
    //
    // #5004 (retain-on-removal): PlatformVersion / HealthCheckGracePeriodSeconds
    //   are SET in phase 1 and DROPPED in phase 2. CloudFormation keeps the live
    //   values, and so does cdkd; verify.sh asserts they are RETAINED. Injected
    //   via the L1 escape hatch so the phase-2 template genuinely omits them.
    const service = new ecs.FargateService(this, 'Svc', {
      cluster,
      taskDefinition,
      desiredCount: 0,
      assignPublicIp: true,
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
      enableECSManagedTags: isUpdate ? true : false,
      propagateTags: isUpdate ? ecs.PropagatedTagSource.TASK_DEFINITION : ecs.PropagatedTagSource.NONE,
    });

    const cfnService = service.node.defaultChild as ecs.CfnService;
    if (isEmptyNetwork) {
      // The L1 setter, not a deletion override: CDK prunes the struct a
      // deletion override empties, which would drop NetworkConfiguration.
      cfnService.networkConfiguration = {};
    }

    // go-to-k/cdkd#7685: a deployment alarm declared in phase 1 and dropped in
    // phase 2 (the block stays). Declared in EVERY phase, so only the service's
    // reference to it changes. Its metric is never emitted, and it does not
    // read the service's own metrics, which would make a dependency cycle.
    const deploymentAlarm = new cloudwatch.Alarm(this, 'DeploymentAlarm', {
      metric: new cloudwatch.Metric({
        namespace: 'CdkdInteg/EcsSvcUpdateProps',
        metricName: 'NeverEmitted',
      }),
      threshold: 1,
      evaluationPeriods: 1,
    });

    // issue #609 backfill. DeploymentController / ForceNewDeployment are
    // present in EVERY phase (unchanged across the update deploys, so the
    // change-gated update path must NOT re-send them; only the
    // ForceNewDeployment nonce changes, in phase 2b):
    //   - DeploymentController {Type: ECS}: explicit default-controller form;
    //     the strong assert is on observedProperties (see verify.sh).
    //   - ForceNewDeployment: EnableForceNewDeployment false (a member CFn requires)
    //     plus the nonce; phase 2b bumps the nonce and
    //     verify.sh asserts a fresh rollout appeared.
    // All injected via addPropertyOverride so the wire shape is exactly what a
    // hand-written template emits, independent of the installed aws-cdk-lib's
    // L1 typings.
    cfnService.addPropertyOverride('DeploymentController', { Type: 'ECS' });
    cfnService.addPropertyOverride('ForceNewDeployment', {
      EnableForceNewDeployment: false,
      ForceNewDeploymentNonce: isForceNonce ? 'cdkd-nonce-2' : 'cdkd-nonce-1',
    });

    // issue #1165 (nested-object casing): a custom `DeploymentConfiguration`
    // (a CFn PascalCase nested object) must reach AWS. Before the fix
    // ECSProvider passed the block RAW into the SDK's camelCase
    // `deploymentConfiguration` slot, so the SDK read absent keys and silently
    // dropped the whole value on create AND update -> AWS applied the defaults
    // (maximumPercent 200, minimumHealthyPercent 100, circuit breaker off).
    // Injected via the L1 escape hatch (PascalCase) so the wire shape is
    // exactly what a hand-written template / CDK L2 emits. Phase 1 sets one
    // custom shape (create path); phase 2 CHANGES it (update SET path).
    if (!isUpdate) {
      // #1160: both are DECLARED in phase 1 only, with non-default values, and
      // phase 2 drops them. CloudFormation keeps AvailabilityZoneRebalancing
      // (DISABLED stays, not the ENABLED default) and resets Monitoring to an
      // empty metric list; the 20s resolution makes the reset observable.
      cfnService.addPropertyOverride('AvailabilityZoneRebalancing', 'DISABLED');
      cfnService.addPropertyOverride('Monitoring', {
        MetricConfigurations: [{ MetricNames: ['CPUUtilization'], ResolutionSeconds: 20 }],
      });
      cfnService.addPropertyOverride('PlatformVersion', '1.4.0');
      cfnService.addPropertyOverride('HealthCheckGracePeriodSeconds', 30);
      cfnService.addPropertyOverride('DeploymentConfiguration', {
        MaximumPercent: 150,
        MinimumHealthyPercent: 50,
        // The two OPTIONAL members are declared here with NON-DEFAULT values
        // on purpose (issue #1861): phase 2 DROPS them, and the removal reset
        // is only observable if the baseline differs from what AWS would
        // default to. AWS's defaults are `true` / `{BOUNDED_PERCENT, 50}`, so
        // `false` / `{COUNT, 7}` makes the phase-2 assertion discriminating
        // instead of vacuous.
        DeploymentCircuitBreaker: {
          Enable: true,
          Rollback: true,
          ResetOnHealthyTask: false,
          ThresholdConfiguration: { Type: 'COUNT', Value: 7 },
        },
        // go-to-k/cdkd#7685: attached and enabled here; phase 2 drops it, and
        // CloudFormation leaves `{alarmNames: [], enable: false, rollback: false}`.
        Alarms: { AlarmNames: [deploymentAlarm.alarmName], Enable: true, Rollback: false },
      });
    } else {
      // Phase 2: genuinely REMOVE the fields so cdkd's UpdateService sees an
      // ABSENT field (removal), not a value change. PlatformVersion /
      // HealthCheckGracePeriodSeconds are not emitted by L2 without an explicit
      // prop, so these deletion overrides drop the phase-1 values cleanly.
      cfnService.addPropertyDeletionOverride('PlatformVersion');
      cfnService.addPropertyDeletionOverride('HealthCheckGracePeriodSeconds');
      // Change the DeploymentConfiguration to a different custom shape so the
      // update SET path is exercised (issue #1165).
      // Issue #1861: the block STAYS declared while its two OPTIONAL members
      // are dropped, and `Rollback` flips in the same call so the update
      // demonstrably applies. `UpdateService` alone RETAINS the phase-1
      // values; CloudFormation applies the removal and resets them to AWS's
      // defaults, and cdkd must now do the same.
      //
      // Phase 2c (`cb-rollback`) flips `Rollback` back ON and changes nothing
      // else. By then the two optional members have been NEVER-DECLARED for a
      // whole deploy (phase 2 dropped them, so cdkd's state records them
      // absent) and verify.sh has set them OUT OF BAND — so this is the
      // never-declared arm: a change INSIDE the block that must NOT disturb a
      // member no template declares. That arm is what discriminates the
      // removal rule from "re-serialize the struct whenever its declared
      // content changed", and it is the one polarity a removal-keyed fix can
      // get wrong by clobbering a value CloudFormation preserves.
      cfnService.addPropertyOverride('DeploymentConfiguration', {
        MaximumPercent: 175,
        MinimumHealthyPercent: 25,
        DeploymentCircuitBreaker: {
          Enable: true,
          Rollback: isCircuitBreakerRollbackFlip,
        },
      });
      // go-to-k/cdkd#7685: the overrides deep-merge into what the L2 renders,
      // so delete `Alarms` explicitly: an L2-emitted default would otherwise
      // be sent verbatim and the removal never reach update().
      cfnService.addPropertyDeletionOverride('DeploymentConfiguration.Alarms');
    }

    // go-to-k/cdkd#5571: the default deploy waits for ECS steady state, and a
    // circuit-breaker verdict fails it. The breaker counts a task replaced
    // for failing its container health check (stage 2 of the AWS breaker
    // docs), so the failing revision keeps the healthy command and adds a
    // health check that can never pass: the failure is deterministic and
    // independent of image pulls. desiredCount 1 with minHealthyPercent 100
    // keeps the healthy task serving while the failing rollout runs, so the
    // breaker's rollback lands on a COMPLETED deployment. Added only from
    // phase 2d on, after every phase that reads "the" ECS Service / Task
    // Definition from state by type.
    if (hasBreakerService) {
      const breakerTaskDef = new ecs.FargateTaskDefinition(this, 'BreakerTaskDef', {
        memoryLimitMiB: 512,
        cpu: 256,
      });
      breakerTaskDef.addContainer('BreakerContainer', {
        image: ecs.ContainerImage.fromRegistry('public.ecr.aws/amazonlinux/amazonlinux:latest'),
        memoryLimitMiB: 512,
        logging: ecs.LogDrivers.awsLogs({
          logGroup: containerLogGroup,
          streamPrefix: 'cdkd-ecs-svc-breaker',
        }),
        command: ['sleep', '3600'],
        ...(isBreakerFail
          ? {
              healthCheck: {
                command: ['CMD-SHELL', 'exit 1'],
                interval: cdk.Duration.seconds(5),
                timeout: cdk.Duration.seconds(2),
                retries: 1,
                startPeriod: cdk.Duration.seconds(0),
              },
            }
          : {}),
      });
      const breakerService = new ecs.FargateService(this, 'BreakerSvc', {
        cluster,
        taskDefinition: breakerTaskDef,
        desiredCount: 1,
        minHealthyPercent: 100,
        maxHealthyPercent: 200,
        assignPublicIp: true,
        vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
        circuitBreaker: { enable: true, rollback: true },
      });
      new cdk.CfnOutput(this, 'BreakerServiceName', {
        value: breakerService.serviceName,
        description: 'ECS Fargate Service guarded by the circuit breaker (phases 2d / 2e)',
      });
    }

    // go-to-k/cdkd#7711 (phases 2f-2j): ECS refuses a changed capacity
    // provider strategy, and a switch from a launch type to one, unless the
    // same UpdateService forces a new deployment. `cps` adds StrategySvc on
    // the FARGATE launch type, `cps-switch` moves it to a strategy, and
    // `cps-change` changes a Weight, drops a Base and drops a Weight in one
    // deploy. `cps-rollback` changes the Weight again beside a queue SQS
    // refuses (created after the service), so the automatic rollback has to
    // revert the strategy. 2k and 2l follow (see `dropped` below). Every
    // token contains `cps`, so the service stays
    // declared (the #1543 monotonic-token rule). Added after phase 2e, so no
    // earlier phase's by-type state lookup sees a second service.
    if (updateMode.includes('cps')) {
      cluster.enableFargateCapacityProviders();
      const strategyTaskDef = new ecs.FargateTaskDefinition(this, 'StrategyTaskDef', {
        memoryLimitMiB: 512,
        cpu: 256,
      });
      strategyTaskDef.addContainer('StrategyContainer', {
        image: ecs.ContainerImage.fromRegistry('public.ecr.aws/amazonlinux/amazonlinux:latest'),
        memoryLimitMiB: 512,
        command: ['echo', 'hello'],
      });
      // `cps-drop` (2k) declares neither a strategy nor a launch type, so the
      // record holds neither while the strategy stays live (#5004), and
      // `cps-readd` (2l) declares a different one: cdkd cannot tell what is
      // live, sends it unforced, and must resend it forced on ECS's refusal.
      const dropped = updateMode.includes('cps-drop') && !updateMode.includes('cps-readd');
      const strategies: ecs.CapacityProviderStrategy[] | undefined = updateMode.includes(
        'cps-readd'
      )
        ? [{ capacityProvider: 'FARGATE', weight: 6 }, { capacityProvider: 'FARGATE_SPOT' }]
        : dropped
          ? undefined
          : updateMode.includes('cps-rollback')
        ? [{ capacityProvider: 'FARGATE', weight: 4 }, { capacityProvider: 'FARGATE_SPOT' }]
        : updateMode.includes('cps-change')
          ? [{ capacityProvider: 'FARGATE', weight: 3 }, { capacityProvider: 'FARGATE_SPOT' }]
          : updateMode.includes('cps-switch')
            ? [
                { capacityProvider: 'FARGATE', weight: 2, base: 1 },
                { capacityProvider: 'FARGATE_SPOT', weight: 1 },
              ]
            : undefined;
      const strategyService = new ecs.FargateService(this, 'StrategySvc', {
        cluster,
        taskDefinition: strategyTaskDef,
        desiredCount: 0,
        assignPublicIp: true,
        vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
        ...(strategies && { capacityProviderStrategies: strategies }),
      });
      if (dropped) {
        // The L2 emits LaunchType FARGATE whenever no strategy is given.
        (strategyService.node.defaultChild as ecs.CfnService).addPropertyDeletionOverride(
          'LaunchType'
        );
      }
      // allow-mode-gated-drop: the queue only exists to fail the 2j deploy; it is never created, and the later phases must not declare it.
      if (updateMode.includes('cps-rollback')) {
        // SQS refuses a retention under 60 s; the dependency makes the
        // strategy update land first.
        const doomed = new sqs.CfnQueue(this, 'DoomedQueue', { messageRetentionPeriod: 10 });
        doomed.addDependency(strategyService.node.defaultChild as cdk.CfnResource);
      }
      new cdk.CfnOutput(this, 'StrategyServiceName', {
        value: strategyService.serviceName,
        description: 'ECS Fargate Service whose capacity provider strategy changes (#7711)',
      });
    }

    new cdk.CfnOutput(this, 'ClusterName', {
      value: cluster.clusterName,
      description: 'ECS Cluster name',
    });

    new cdk.CfnOutput(this, 'ServiceName', {
      // Fn::GetAtt(Svc, 'Name') — exercises the service Name attribute
      // round-trip AND gives verify.sh the real (cdkd-generated) service name.
      value: service.serviceName,
      description: 'ECS Fargate Service name',
    });

    new cdk.CfnOutput(this, 'DeploymentAlarmName', {
      value: deploymentAlarm.alarmName,
      description: 'CloudWatch alarm attached to Svc in phase 1 only (#7685)',
    });

    new cdk.CfnOutput(this, 'VpcId', {
      value: vpc.vpcId,
      description: 'VPC ID',
    });
  }
}
