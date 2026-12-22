import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';

/**
 * Each group must depend on the VPC's IPv6 block, or AWS adds no ::/0 default to it.
 * covers: AWS::EC2::SecurityGroup
 * covers: AWS::EC2::SecurityGroupEgress
 */
export class Ec2SgSeparateEgressStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const mode = process.env.CDKD_TEST_UPDATE ?? '';

    const cfnVpc = new ec2.CfnVPC(this, 'Vpc', { cidrBlock: '10.54.0.0/16' });
    cdk.Tags.of(cfnVpc).add('cdkd-integ', 'ec2-sg-separate-egress');
    const ipv6 = new ec2.CfnVPCCidrBlock(this, 'VpcIpv6', {
      vpcId: cfnVpc.ref,
      amazonProvidedIpv6CidrBlock: true,
    });
    const vpc = ec2.Vpc.fromVpcAttributes(this, 'VpcRef', {
      vpcId: cfnVpc.ref,
      availabilityZones: [cdk.Fn.select(0, cdk.Fn.getAzs())],
    });

    // Separate rules first, then the same rules inline (`disableInlineRules` off).
    const move = new ec2.SecurityGroup(this, 'Move', {
      vpc,
      description: 'cdkd 8915 rules moved inline',
      allowAllOutbound: false,
      disableInlineRules: mode !== 'inline',
    });
    for (const port of [443, 8080]) {
      move.addEgressRule(ec2.Peer.ipv4('10.54.0.0/16'), ec2.Port.tcp(port), `${mode} ${port}`.trim());
    }

    // The separate rule equals AWS's default, beside a narrow one created in parallel.
    const all = new ec2.CfnSecurityGroup(this, 'All', {
      groupDescription: 'cdkd 8915 separate allow-all',
      vpcId: cfnVpc.ref,
    });
    new ec2.CfnSecurityGroupEgress(this, 'AllV4', {
      groupId: all.attrGroupId,
      ipProtocol: '-1',
      cidrIp: '0.0.0.0/0',
      description: 'cdkd 8915 declared all',
    });
    new ec2.CfnSecurityGroupEgress(this, 'AllHttps', {
      groupId: all.attrGroupId,
      ipProtocol: 'tcp',
      fromPort: 443,
      toPort: 443,
      cidrIp: '10.54.0.0/16',
    });

    // Gains its first separate rule on an update.
    const late = new ec2.CfnSecurityGroup(this, 'Late', {
      groupDescription: 'cdkd 8915 separate rule added later',
      vpcId: cfnVpc.ref,
    });
    if (mode !== '') {
      new ec2.CfnSecurityGroupEgress(this, 'LateHttps', {
        groupId: late.attrGroupId,
        ipProtocol: 'tcp',
        fromPort: 443,
        toPort: 443,
        cidrIp: '10.54.0.0/16',
      });
    }
    for (const group of [move, all, late]) group.node.addDependency(ipv6);

    // SQS refuses this retention, so the inline move rolls back.
    if (process.env.CDKD_TEST_FAIL === 'true') {
      const bad = new sqs.CfnQueue(this, 'Bad', { messageRetentionPeriod: 1 });
      bad.node.addDependency(move);
    }
  }
}
