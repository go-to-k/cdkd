import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as sns from 'aws-cdk-lib/aws-sns';
import type { Construct } from 'constructs';

/** covers: AWS::EC2::SecurityGroup, AWS::EC2::VPC, AWS::EC2::Subnet, AWS::SNS::Topic */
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
      // A changed description replaces the group.
      description: mode === 'replaced' ? 'cdkd 8836 group, replaced' : 'cdkd 8836 group',
      allowAllOutbound: true,
    });
  }
}
