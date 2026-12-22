import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as iam from 'aws-cdk-lib/aws-iam';

/**
 * covers: AWS::ECS::Service
 * covers: AWS::ECS::Gateway
 * covers: AWS::ECS::GatewayClusterAssociations
 */
export class EcsServiceGatewayConnectorsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const updateMode = process.env.CDKD_TEST_UPDATE ?? '';
    // verify.sh's teardown sweep deletes a fixed-name cluster or gateway only when it carries this
    // run's tag.
    const runId = process.env.CDKD_INTEG_RUN_ID ?? 'unset';
    const runTag = { Key: 'cdkd-integ-run-id', Value: runId };
    const isUpdate = updateMode.includes('true');
    const isRemove = updateMode.includes('remove');
    const isClear = updateMode.includes('clear');
    const isPhase0 = process.env.CDKD_INTEG_PHASE === '0';

    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 2,
      natGateways: 0,
      subnetConfiguration: [{ name: 'Public', subnetType: ec2.SubnetType.PUBLIC, cidrMask: 24 }],
    });

    const infraRole = new iam.Role(this, 'GatewayInfraRole', {
      assumedBy: new iam.ServicePrincipal('ecs.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName('AmazonECSInfrastructureRoleForGatewayHostSharedALB'),
      ],
    });

    const cluster = new ecs.Cluster(this, 'Cluster', {
      vpc,
      clusterName: 'cdkd-ecs-svc-gw-connectors',
    });
    cdk.Tags.of(cluster).add(runTag.Key, runTag.Value);

    const taskDefinition = new ecs.FargateTaskDefinition(this, 'TaskDef', {
      memoryLimitMiB: 512,
      cpu: 256,
    });
    taskDefinition.addContainer('App', {
      image: ecs.ContainerImage.fromRegistry('public.ecr.aws/nginx/nginx:latest'),
      portMappings: [{ containerPort: 80, name: 'web', appProtocol: ecs.AppProtocol.http }],
    });

    new cdk.CfnOutput(this, 'ClusterName', { value: cluster.clusterName });

    // Phase 0 deploys the role ahead of the gateway: a gateway is rejected while its new role is
    // still propagating.
    if (isPhase0) return;

    // The gateway API accepts only HTTPS on port 443, with no certificate to supply.
    const gateway = new cdk.CfnResource(this, 'Gateway', {
      type: 'AWS::ECS::Gateway',
      properties: {
        GatewayName: 'cdkd-ecs-svc-gw-connectors',
        InfrastructureRoleArn: infraRole.roleArn,
        // The API default is true, which refuses the destroy.
        DeletionProtection: false,
        Tags: [runTag],
        Configuration: {
          HostSharedAlb: {
            NetworkConfiguration: {
              Subnets: vpc.publicSubnets.map((s) => s.subnetId),
            },
            Scheme: 'internet-facing',
            Protocol: 'HTTPS',
            Port: 443,
          },
        },
      },
    });
    // The gateway needs the role's policy and the public subnets' IGW routes first; destroy needs
    // the reverse order.
    gateway.node.addDependency(infraRole);
    for (const subnet of vpc.publicSubnets) {
      gateway.node.addDependency(subnet.internetConnectivityEstablished);
    }

    const association = new cdk.CfnResource(this, 'GatewayClusterAssociation', {
      type: 'AWS::ECS::GatewayClusterAssociations',
      properties: {
        Gateway: gateway.getAtt('Arn').toString(),
        Cluster: cluster.clusterName,
      },
    });

    const service = new ecs.FargateService(this, 'Svc', {
      cluster,
      taskDefinition,
      desiredCount: 0,
      assignPublicIp: true,
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
    });
    service.node.addDependency(association);

    const cfnService = service.node.defaultChild as ecs.CfnService;
    // ECS refuses a HealthCheck change under ROLLING deployment, so phase 2 changes only the
    // filters.
    if (!isRemove) {
      cfnService.addPropertyOverride('GatewayConnectors', [
        {
          PortName: 'web',
          HealthCheck: { HealthCheckPath: '/health', HealthyThresholdCount: 3 },
          Filters: { AccessTypes: isUpdate ? ['PUBLIC', 'PRIVATE'] : ['PUBLIC'] },
        },
      ]);
    }
    if (isClear) {
      cfnService.addPropertyOverride('GatewayConnectors', []);
    }

    new cdk.CfnOutput(this, 'ServiceName', { value: service.serviceName });
  }
}
