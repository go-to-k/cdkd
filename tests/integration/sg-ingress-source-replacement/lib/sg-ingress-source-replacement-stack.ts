import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';

/**
 * TEST-NET CIDRs open nothing to the internet. `fail` uses an invalid MessageRetentionPeriod on
 * purpose to force a rollback.
 * covers: AWS::EC2::SecurityGroup, AWS::EC2::SecurityGroupIngress, AWS::EC2::VPC, AWS::SQS::Queue
 */
export class SgIngressSourceReplacementStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const mode = process.env.CDKD_TEST_UPDATE ?? '';
    const v2 = mode === 'v2' || mode === 'fail';

    const vpc = new ec2.Vpc(this, 'Vpc', {
      ipAddresses: ec2.IpAddresses.cidr('10.98.0.0/16'),
      maxAzs: 1,
      natGateways: 0,
      restrictDefaultSecurityGroup: false,
      subnetConfiguration: [
        { name: 'Isolated', subnetType: ec2.SubnetType.PRIVATE_ISOLATED, cidrMask: 24 },
      ],
    });
    cdk.Tags.of(vpc).add('cdkd-integ', 'sg-ingress-source-replacement');

    const src = new ec2.CfnSecurityGroup(this, 'Src', {
      groupDescription: `cdkd 7071 source ${v2 ? 'v2' : 'v1'}`,
      vpcId: vpc.vpcId,
    });
    const dst = new ec2.CfnSecurityGroup(this, 'Dst', {
      groupDescription: 'cdkd 7071 destination',
      vpcId: vpc.vpcId,
    });
    new ec2.CfnSecurityGroupIngress(this, 'InSg', {
      groupId: dst.attrGroupId,
      ipProtocol: 'tcp',
      fromPort: 2049,
      toPort: 2049,
      sourceSecurityGroupId: src.attrGroupId,
    });
    const inCidr = new ec2.CfnSecurityGroupIngress(this, 'InCidr', {
      groupId: dst.attrGroupId,
      ipProtocol: 'tcp',
      fromPort: 443,
      toPort: 443,
      cidrIp: v2 ? '192.0.2.0/24' : '198.51.100.0/24',
    });

    if (mode === 'fail') {
      const bad = new sqs.CfnQueue(this, 'Bad', { messageRetentionPeriod: 10 });
      bad.addDependency(inCidr);
    }
  }
}
