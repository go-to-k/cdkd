import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import type { Construct } from 'constructs';

export class RollbackMintedIdSurvivorStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const update = process.env.CDKD_TEST_UPDATE === 'true';

    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 2,
      natGateways: 0,
      subnetConfiguration: [{ name: 'isolated', subnetType: ec2.SubnetType.PRIVATE_ISOLATED }],
    });
    const sg = new ec2.SecurityGroup(this, 'Sg', {
      vpc,
      description: update ? 'cdkd minted id two' : 'cdkd minted id one',
      allowAllOutbound: false,
    });
    const tg = new elbv2.ApplicationTargetGroup(this, 'Tg', {
      vpc,
      targetGroupName: update ? 'cdkd-rmis-tg-2' : 'cdkd-rmis-tg-1',
      port: 80,
      targetType: elbv2.TargetType.IP,
    });

    const td = new ecs.FargateTaskDefinition(this, 'Td', {
      family: 'cdkd-rmis-td',
      cpu: 256,
      memoryLimitMiB: 512,
    });
    td.addContainer('app', {
      image: ecs.ContainerImage.fromRegistry('public.ecr.aws/docker/library/busybox:stable'),
      environment: { PHASE: update ? 'two' : 'one' },
    });

    if (update) {
      const fail = new cdk.CfnResource(this, 'Fail', {
        type: 'AWS::SSM::Parameter',
        properties: { Type: 'String', Value: 'x', Name: 'cdkd rmis invalid name' },
      });
      fail.node.addDependency(sg);
      fail.node.addDependency(tg);
      fail.node.addDependency(td);
    }
  }
}
