import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as sns from 'aws-cdk-lib/aws-sns';
import type { Construct } from 'constructs';

/**
 * `--resource-timeout` bounds a delete AWS keeps refusing with a retryable
 * error (go-to-k/cdkd#8836).
 *
 * A VPC (one isolated subnet, no NAT) and a security group `Group`, which
 * `CDKD_TEST_UPDATE=v2` removes. `verify.sh` makes an out-of-band security
 * group reference `Group` in an ingress rule, so every `DeleteSecurityGroup`
 * of `Group` is refused `DependencyViolation`, then runs the v2 deploy and a
 * destroy under a 1-minute timeout for the type: each must end within a few
 * minutes, where before the fix the retry loops ran ~16 minutes behind the
 * reported timeout. A topic keeps the v2 stack non-empty.
 *
 * covers: AWS::EC2::SecurityGroup, AWS::EC2::VPC, AWS::EC2::Subnet, AWS::SNS::Topic
 */
export class ResourceTimeoutStopsRetriesStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const mode = process.env.CDKD_TEST_UPDATE ?? '';

    new sns.Topic(this, 'Keep');

    const vpc = new ec2.Vpc(this, 'Vpc', {
      ipAddresses: ec2.IpAddresses.cidr('10.97.0.0/16'),
      maxAzs: 1,
      natGateways: 0,
      restrictDefaultSecurityGroup: false,
      subnetConfiguration: [
        { name: 'Isolated', subnetType: ec2.SubnetType.PRIVATE_ISOLATED, cidrMask: 24 },
      ],
    });
    cdk.Tags.of(vpc).add('cdkd-integ', 'resource-timeout-stops-retries');

    if (mode === 'v2') return;
    new ec2.SecurityGroup(this, 'Group', {
      vpc,
      description: 'cdkd 8836 group',
      allowAllOutbound: true,
    });
  }
}
