import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';

/**
 * The target group keeps one declared name across phases: the same-name create collision is the
 * test.
 * covers: AWS::ElasticLoadBalancingV2::TargetGroup
 */
export class Elbv2SameNameReplacementStack extends cdk.Stack {
  public static readonly DEFAULT_PORT = 8080;

  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const rawPort = process.env['TG_PORT'];
    const port = Number(rawPort ?? Elbv2SameNameReplacementStack.DEFAULT_PORT);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(
        `TG_PORT must be an integer TCP port in [1, 65535] (got '${String(rawPort)}')`
      );
    }

    // Required: an unnamed group gets a new name on replacement, so nothing collides and the test
    // is vacuous.
    const name = process.env['TG_DECLARED_NAME'];
    if (name === undefined || !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,30}[A-Za-z0-9])?$/.test(name)) {
      throw new Error(
        `TG_DECLARED_NAME must be 1-32 characters of [A-Za-z0-9-], not starting or ending with '-' (got '${String(name)}'); verify.sh sets it per run`
      );
    }

    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 2,
      natGateways: 0,
      subnetConfiguration: [
        {
          cidrMask: 24,
          name: 'Public',
          subnetType: ec2.SubnetType.PUBLIC,
        },
      ],
    });

    const targetGroup = new elbv2.CfnTargetGroup(this, 'Tg', {
      name,
      protocol: 'HTTP',
      targetType: 'ip',
      vpcId: vpc.vpcId,
      port,
    });

    new cdk.CfnOutput(this, 'VpcId', {
      value: vpc.vpcId,
      description: 'The enumeration scope: verify.sh counts target groups by this VpcId',
    });

    new cdk.CfnOutput(this, 'TargetGroupArn', {
      value: targetGroup.ref,
      description: 'Target group ARN (Ref) — the primaryIdentifier the replacement changes',
    });
  }
}
