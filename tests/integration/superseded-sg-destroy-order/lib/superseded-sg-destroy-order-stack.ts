import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as sns from 'aws-cdk-lib/aws-sns';
import type { Construct } from 'constructs';

/** covers: AWS::EC2::SecurityGroup, AWS::EC2::VPC, AWS::EC2::Subnet, AWS::SNS::Topic */
export class SupersededSgDestroyOrderStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const mode = process.env.CDKD_TEST_UPDATE ?? '';

    new sns.Topic(this, 'Keep');
    if (mode === 'v3') return;

    const vpc = new ec2.Vpc(this, 'Vpc', {
      ipAddresses: ec2.IpAddresses.cidr('10.98.0.0/16'),
      maxAzs: 1,
      natGateways: 0,
      restrictDefaultSecurityGroup: false,
      subnetConfiguration: [
        { name: 'Isolated', subnetType: ec2.SubnetType.PRIVATE_ISOLATED, cidrMask: 24 },
      ],
    });
    cdk.Tags.of(vpc).add('cdkd-integ', 'superseded-sg-destroy-order');

    new ec2.SecurityGroup(this, 'Group', {
      vpc,
      description: `cdkd 7073 group ${mode === 'v2' ? 'v2' : 'v1'}`,
      allowAllOutbound: true,
    });
  }
}
