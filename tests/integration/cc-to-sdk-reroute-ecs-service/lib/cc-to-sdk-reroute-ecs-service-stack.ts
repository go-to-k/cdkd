import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecs from 'aws-cdk-lib/aws-ecs';

/**
 * Consecutive phases must differ or the service is NO_CHANGE and never flips; seed and flip match
 * on purpose.
 */
const MIN_HEALTHY_BY_PHASE: Record<string, number> = {
  base: 100,
  seed: 50,
  pinned: 100,
  flip: 50,
};

/** covers: AWS::ECS::Service */
export class CcToSdkRerouteEcsServiceStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const phase = process.env.CDKD_TEST_PHASE ?? 'base';
    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 1,
      natGateways: 0,
      restrictDefaultSecurityGroup: false,
      subnetConfiguration: [
        { cidrMask: 24, name: 'Isolated', subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      ],
    });
    const group = new ec2.SecurityGroup(this, 'Group', { vpc, description: 'reroute service' });
    const cluster = new ecs.CfnCluster(this, 'Cluster');
    const taskDefinition = new ecs.CfnTaskDefinition(this, 'TaskDef', {
      requiresCompatibilities: ['FARGATE'],
      networkMode: 'awsvpc',
      cpu: '256',
      memory: '512',
      containerDefinitions: [
        {
          name: 'app',
          image: 'public.ecr.aws/amazonlinux/amazonlinux:latest',
          essential: true,
        },
      ],
    });

    const service = new ecs.CfnService(this, 'RerouteService', {
      cluster: cluster.ref,
      launchType: 'FARGATE',
      desiredCount: 0,
      taskDefinition: taskDefinition.ref,
      networkConfiguration: {
        awsvpcConfiguration: {
          assignPublicIp: 'DISABLED',
          subnets: [vpc.isolatedSubnets[0]!.subnetId],
          securityGroups: [group.securityGroupId],
        },
      },
      deploymentConfiguration: {
        maximumPercent: 200,
        minimumHealthyPercent: MIN_HEALTHY_BY_PHASE[phase] ?? 100,
      },
    });

    // Seed only: the pinned update must remove this one-shot trigger before the move back to the
    // SDK.
    if (phase === 'seed') {
      service.addPropertyOverride('ForceNewDeployment', {
        EnableForceNewDeployment: true,
        ForceNewDeploymentNonce: 'seed',
      });
    }

    new cdk.CfnOutput(this, 'ClusterName', { value: cluster.ref });
    new cdk.CfnOutput(this, 'ServiceRef', { value: service.ref });
    new cdk.CfnOutput(this, 'ServiceNameAttr', { value: service.attrName });
  }
}
