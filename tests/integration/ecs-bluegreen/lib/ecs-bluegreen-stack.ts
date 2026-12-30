import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as servicediscovery from 'aws-cdk-lib/aws-servicediscovery';

/**
 * The Service must stay SDK-routed, not Cloud Control: add no ServiceConnectConfiguration or
 * VolumeConfigurations.
 */
export class EcsBluegreenStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 2,
      natGateways: 0,
      subnetConfiguration: [
        {
          name: 'Public',
          subnetType: ec2.SubnetType.PUBLIC,
          cidrMask: 24,
        },
      ],
    });

    const cluster = new ecs.Cluster(this, 'Cluster', {
      vpc,
      clusterName: 'cdkd-ecs-bluegreen-test',
    });

    const taskDefinition = new ecs.FargateTaskDefinition(this, 'TaskDef', {
      memoryLimitMiB: 512,
      cpu: 256,
    });
    taskDefinition.addContainer('App', {
      image: ecs.ContainerImage.fromRegistry('public.ecr.aws/docker/library/nginx:alpine'),
      memoryLimitMiB: 512,
      portMappings: [{ containerPort: 80 }],
    });

    const alb = new elbv2.ApplicationLoadBalancer(this, 'Alb', {
      vpc,
      internetFacing: false,
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
    });

    // Phase 1d: the service goes back to rolling, and everything only blue/green needs goes.
    // ECS shifts production to the green group on create and accepts only the serving group after that.
    const rolling = process.env.CDKD_TEST_9756 === 'rolling';
    const greenTg = new elbv2.ApplicationTargetGroup(this, 'GreenTg', {
      vpc,
      port: 80,
      protocol: elbv2.ApplicationProtocol.HTTP,
      targetType: elbv2.TargetType.IP,
    });
    const mainTg = rolling
      ? greenTg
      : new elbv2.ApplicationTargetGroup(this, 'BlueTg', {
          vpc,
          port: 80,
          protocol: elbv2.ApplicationProtocol.HTTP,
          targetType: elbv2.TargetType.IP,
        });

    const listener = alb.addListener('Http', {
      port: 80,
      protocol: elbv2.ApplicationProtocol.HTTP,
      defaultAction: elbv2.ListenerAction.fixedResponse(404, {
        contentType: 'text/plain',
        messageBody: 'no rule matched',
      }),
    });

    const prodRule = new elbv2.ApplicationListenerRule(this, 'ProdRule', {
      listener,
      priority: 10,
      conditions: [elbv2.ListenerCondition.pathPatterns(['/*'])],
      action: elbv2.ListenerAction.forward([mainTg]),
    });
    const service = new ecs.FargateService(this, 'Svc', {
      cluster,
      taskDefinition,
      desiredCount: 0,
      assignPublicIp: true,
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
    });

    const cfnService = service.node.defaultChild as ecs.CfnService;
    service.node.addDependency(prodRule);
    if (rolling) {
      cfnService.addPropertyOverride('DeploymentConfiguration', {
        MaximumPercent: 200,
        MinimumHealthyPercent: 100,
      });
      cfnService.addPropertyOverride('LoadBalancers', [
        { ContainerName: 'App', ContainerPort: 80, TargetGroupArn: mainTg.targetGroupArn },
      ]);
    } else {
      this.addBlueGreen(listener, service, mainTg, greenTg, prodRule);
    }

    this.addRemovalKeep7538(vpc, cluster, taskDefinition, listener);

    new cdk.CfnOutput(this, 'ClusterName', { value: cluster.clusterName });
    new cdk.CfnOutput(this, 'ServiceName', { value: service.serviceName });
    new cdk.CfnOutput(this, 'GreenTgArn', { value: greenTg.targetGroupArn });
    new cdk.CfnOutput(this, 'TaskRoleArn', { value: taskDefinition.taskRole.roleArn });
    new cdk.CfnOutput(this, 'ProdRuleArn', { value: prodRule.listenerRuleArn });
    new cdk.CfnOutput(this, 'VpcId', { value: vpc.vpcId });
  }

  private addBlueGreen(
    listener: elbv2.ApplicationListener,
    service: ecs.FargateService,
    blueTg: elbv2.ApplicationTargetGroup,
    greenTg: elbv2.ApplicationTargetGroup,
    prodRule: elbv2.ApplicationListenerRule
  ): void {
    const testRule = new elbv2.ApplicationListenerRule(this, 'TestRule', {
      listener,
      priority: 5,
      conditions: [elbv2.ListenerCondition.pathPatterns(['/cdkd-test/*'])],
      action: elbv2.ListenerAction.forward([greenTg]),
    });

    const infraRole = new iam.Role(this, 'EcsInfraRole', {
      assumedBy: new iam.ServicePrincipal('ecs.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName(
          'AmazonECSInfrastructureRolePolicyForLoadBalancers'
        ),
      ],
    });

    // HookDetails is deliberately a JSON string, not an object.
    const hookFn = new lambda.Function(this, 'HookFn7878', {
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: 'index.handler',
      code: lambda.Code.fromInline(
        "exports.handler = async () => ({ hookStatus: 'SUCCEEDED' });"
      ),
    });
    const hookRole = new iam.Role(this, 'HookRole7878', {
      assumedBy: new iam.ServicePrincipal('ecs.amazonaws.com'),
    });
    hookFn.grantInvoke(hookRole);

    const cfnService = service.node.defaultChild as ecs.CfnService;
    cfnService.addPropertyOverride('DeploymentConfiguration', {
      Strategy: 'BLUE_GREEN',
      BakeTimeInMinutes: 1,
      MaximumPercent: 200,
      MinimumHealthyPercent: 100,
      LifecycleHooks: [
        {
          LifecycleStages: ['POST_SCALE_UP'],
          TargetType: 'AWS_LAMBDA',
          HookTargetArn: hookFn.functionArn,
          RoleArn: hookRole.roleArn,
          HookDetails: '{"mode":"strict","n":1}',
        },
      ],
    });
    service.node.addDependency(hookRole);
    cfnService.addPropertyOverride('LoadBalancers', [
      {
        ContainerName: 'App',
        ContainerPort: 80,
        TargetGroupArn: blueTg.targetGroupArn,
        AdvancedConfiguration: {
          AlternateTargetGroupArn: greenTg.targetGroupArn,
          ProductionListenerRule: prodRule.listenerRuleArn,
          TestListenerRule: testRule.listenerRuleArn,
          RoleArn: infraRole.roleArn,
        },
      },
    ]);
    service.node.addDependency(testRule, infraRole);

    new cdk.CfnOutput(this, 'BlueTgArn', { value: blueTg.targetGroupArn });
    new cdk.CfnOutput(this, 'TestRuleArn', { value: testRule.listenerRuleArn });
    new cdk.CfnOutput(this, 'InfraRoleArn', { value: infraRole.roleArn });
  }

  private addRemovalKeep7538(
    vpc: ec2.IVpc,
    cluster: ecs.ICluster,
    taskDefinition: ecs.FargateTaskDefinition,
    listener: elbv2.ApplicationListener
  ): void {
    const phase = process.env.CDKD_TEST_7538 ?? '';
    const namespace = new servicediscovery.PrivateDnsNamespace(this, 'Ns7538', {
      vpc,
      name: 'cdkd-ecs-bluegreen-7538.local',
    });
    const arm = (name: 'Keep' | 'Detach', priority: number, referentsStay: boolean): void => {
      const service = new ecs.FargateService(this, `${name}Svc7538`, {
        cluster,
        taskDefinition,
        desiredCount: 0,
        assignPublicIp: true,
        vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
      });
      new cdk.CfnOutput(this, `${name}SvcName7538`, { value: service.serviceName });
      if (!referentsStay) return;
      const tg = new elbv2.ApplicationTargetGroup(this, `${name}Tg7538`, {
        vpc,
        port: 80,
        protocol: elbv2.ApplicationProtocol.HTTP,
        targetType: elbv2.TargetType.IP,
      });
      const rule = new elbv2.ApplicationListenerRule(this, `${name}Rule7538`, {
        listener,
        priority,
        conditions: [elbv2.ListenerCondition.pathPatterns([`/${name.toLowerCase()}7538/*`])],
        action: elbv2.ListenerAction.forward([tg]),
      });
      const registry = namespace.createService(`${name}Sd7538`, {
        name: `${name.toLowerCase()}7538`,
        dnsRecordType: servicediscovery.DnsRecordType.A,
      });
      new cdk.CfnOutput(this, `${name}TgArn7538`, { value: tg.targetGroupArn });
      new cdk.CfnOutput(this, `${name}SdId7538`, { value: registry.serviceId });
      if (phase !== '') return;
      // Injected via L1 so a later phase drops only these two keys; an L2 attach also adds ingress
      // rules.
      const cfn = service.node.defaultChild as ecs.CfnService;
      cfn.addPropertyOverride('LoadBalancers', [
        { ContainerName: 'App', ContainerPort: 80, TargetGroupArn: tg.targetGroupArn },
      ]);
      cfn.addPropertyOverride('ServiceRegistries', [{ RegistryArn: registry.serviceArn }]);
      service.node.addDependency(rule);
    };
    arm('Keep', 20, phase !== 'later');
    arm('Detach', 21, phase === '');
  }
}
