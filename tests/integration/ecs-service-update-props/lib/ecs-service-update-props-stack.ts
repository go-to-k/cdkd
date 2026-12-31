import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as servicediscovery from 'aws-cdk-lib/aws-servicediscovery';
import * as sqs from 'aws-cdk-lib/aws-sqs';

export class EcsServiceUpdatePropsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // Modes are matched with includes() so later modes keep the phase-2 shape.
    const updateMode = process.env.CDKD_TEST_UPDATE ?? '';
    const isUpdate = updateMode.includes('true');
    const isForceNonce = updateMode.includes('force-nonce');
    const isCircuitBreakerRollbackFlip = updateMode.includes('cb-rollback');
    // `breaker-fail` contains `breaker`, so the service stays declared.
    const hasBreakerService = updateMode.includes('breaker');
    const isBreakerFail = updateMode.includes('breaker-fail');
    const isEmptyNetwork = updateMode.includes('empty-network');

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

    // No defaultCloudMapNamespace or Service Connect: an SDK-unwired property would route the
    // Service to Cloud Control.
    const cluster = new ecs.Cluster(this, 'Cluster', {
      vpc,
      clusterName: 'cdkd-ecs-svc-update-props-test',
    });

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
      linuxParameters: new ecs.LinuxParameters(this, 'LinuxParams', {
        initProcessEnabled: true,
      }),
    });

    const cfnTaskDef = taskDefinition.node.defaultChild as ecs.CfnTaskDefinition;
    cfnTaskDef.addPropertyOverride('ContainerDefinitions.0.RestartPolicy', {
      Enabled: true,
      RestartAttemptPeriod: 60,
    });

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
      // Use the L1 setter: CDK prunes a struct emptied by deletion override, which would drop
      // NetworkConfiguration.
      cfnService.networkConfiguration = {};
    }

    // Declare in every phase. Reading the service's own metrics would create a dependency cycle.
    const deploymentAlarm = new cloudwatch.Alarm(this, 'DeploymentAlarm', {
      metric: new cloudwatch.Metric({
        namespace: 'CdkdInteg/EcsSvcUpdateProps',
        metricName: 'NeverEmitted',
      }),
      threshold: 1,
      evaluationPeriods: 1,
    });

    // Keep both in every phase, unchanged except the nonce in phase 2b. CloudFormation requires
    // EnableForceNewDeployment.
    cfnService.addPropertyOverride('DeploymentController', { Type: 'ECS' });
    cfnService.addPropertyOverride('ForceNewDeployment', {
      EnableForceNewDeployment: false,
      ForceNewDeploymentNonce: isForceNonce ? 'cdkd-nonce-2' : 'cdkd-nonce-1',
    });

    if (!isUpdate) {
      // Non-default values, so phase 2's keep (rebalancing) and reset (Monitoring) are observable.
      cfnService.addPropertyOverride('AvailabilityZoneRebalancing', 'DISABLED');
      cfnService.addPropertyOverride('Monitoring', {
        MetricConfigurations: [{ MetricNames: ['CPUUtilization'], ResolutionSeconds: 20 }],
      });
      cfnService.addPropertyOverride('PlatformVersion', '1.4.0');
      cfnService.addPropertyOverride('HealthCheckGracePeriodSeconds', 30);
      cfnService.addPropertyOverride('DeploymentConfiguration', {
        MaximumPercent: 150,
        MinimumHealthyPercent: 50,
        // Optional members are deliberately non-default (AWS: true, {BOUNDED_PERCENT, 50}) so
        // their reset is observable.
        DeploymentCircuitBreaker: {
          Enable: true,
          Rollback: true,
          ResetOnHealthyTask: false,
          ThresholdConfiguration: { Type: 'COUNT', Value: 7 },
        },
        Alarms: { AlarmNames: [deploymentAlarm.alarmName], Enable: true, Rollback: false },
      });
    } else {
      cfnService.addPropertyDeletionOverride('PlatformVersion');
      cfnService.addPropertyDeletionOverride('HealthCheckGracePeriodSeconds');
      // The two optional circuit-breaker members stay undeclared on purpose; `cb-rollback` must
      // change only Rollback.
      cfnService.addPropertyOverride('DeploymentConfiguration', {
        MaximumPercent: 175,
        MinimumHealthyPercent: 25,
        DeploymentCircuitBreaker: {
          Enable: true,
          Rollback: isCircuitBreakerRollbackFlip,
        },
      });
      // Overrides deep-merge into the L2 output, so delete Alarms explicitly or an L2 default
      // would be sent.
      cfnService.addPropertyDeletionOverride('DeploymentConfiguration.Alarms');
    }

    // `breaker-fail` adds a health check that always fails, independent of image pulls. Add the
    // service only from 2d: earlier by-type lookups expect one.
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

    // Every token contains `cps` so the service stays declared; added after 2e so by-type lookups
    // see one service.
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
        // SQS refuses retention under 60 s (the intended failure); the dependency makes the
        // strategy update land first.
        const doomed = new sqs.CfnQueue(this, 'DoomedQueue', { messageRetentionPeriod: 10 });
        doomed.addDependency(strategyService.node.defaultChild as cdk.CfnResource);
      }
      new cdk.CfnOutput(this, 'StrategyServiceName', {
        value: strategyService.serviceName,
        description: 'ECS Fargate Service whose capacity provider strategy changes (#7711)',
      });
    }

    // `connect-moved` contains `connect`. DiscoveryName and DnsName are left out on purpose: ECS
    // fills them in inside the list entries (#9815).
    if (updateMode.includes('connect')) {
      const namespace = new servicediscovery.HttpNamespace(this, 'ConnectNamespace', {
        name: 'cdkd-ecs-svc-update-props-connect',
      });
      const connectTaskDef = new ecs.FargateTaskDefinition(this, 'ConnectTaskDef', {
        memoryLimitMiB: 512,
        cpu: 256,
      });
      connectTaskDef.addContainer('ConnectContainer', {
        image: ecs.ContainerImage.fromRegistry('public.ecr.aws/amazonlinux/amazonlinux:latest'),
        memoryLimitMiB: 512,
        command: ['echo', 'hello'],
        portMappings: [{ containerPort: 80, name: 'web' }],
      });
      const connectService = new ecs.FargateService(this, 'ConnectSvc', {
        cluster,
        taskDefinition: connectTaskDef,
        desiredCount: 0,
        assignPublicIp: true,
        vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
      });
      (connectService.node.defaultChild as ecs.CfnService).serviceConnectConfiguration = {
        enabled: true,
        namespace: namespace.namespaceArn,
        services: [
          {
            portName: 'web',
            clientAliases: [{ port: updateMode.includes('connect-moved') ? 8081 : 8080 }],
          },
        ],
      };
      new cdk.CfnOutput(this, 'ConnectServiceName', {
        value: connectService.serviceName,
        description: 'ECS Fargate Service whose Service Connect port changes (#9815)',
      });
    }

    new cdk.CfnOutput(this, 'ClusterName', {
      value: cluster.clusterName,
      description: 'ECS Cluster name',
    });

    new cdk.CfnOutput(this, 'ServiceName', {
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
