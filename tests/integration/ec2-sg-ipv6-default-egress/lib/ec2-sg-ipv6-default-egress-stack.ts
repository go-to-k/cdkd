import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import type { Construct } from 'constructs';

/**
 * Each group in `Vpc` must depend on the VPC's IPv6 block, so that its create finds both of AWS's
 * default egress rules.
 * covers: AWS::EC2::VPC
 * covers: AWS::EC2::VPCCidrBlock
 * covers: AWS::EC2::SecurityGroup
 * covers: AWS::EC2::SecurityGroupEgress
 */
export class Ec2SgIpv6DefaultEgressStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const modes = (process.env.CDKD_TEST_UPDATE ?? '').split(',');

    const cfnVpc = new ec2.CfnVPC(this, 'Vpc', { cidrBlock: '10.53.0.0/16' });
    cdk.Tags.of(cfnVpc).add('cdkd-integ', 'ec2-sg-ipv6-default-egress');
    const ipv6 = new ec2.CfnVPCCidrBlock(this, 'VpcIpv6', {
      vpcId: cfnVpc.ref,
      amazonProvidedIpv6CidrBlock: true,
    });
    const vpc = ec2.Vpc.fromVpcAttributes(this, 'VpcRef', {
      vpcId: cfnVpc.ref,
      availabilityZones: [cdk.Fn.select(0, cdk.Fn.getAzs())],
    });

    const open = new ec2.SecurityGroup(this, 'Open', {
      vpc,
      description: 'cdkd 8533 allowAllOutbound true',
      allowAllOutbound: true,
    });
    const closed = new ec2.SecurityGroup(this, 'Closed', {
      vpc,
      description: 'cdkd 8533 allowAllOutbound false',
      allowAllOutbound: false,
    });
    const plain = new ec2.CfnSecurityGroup(this, 'Plain', {
      groupDescription: 'cdkd 8533 no egress declared',
      vpcId: cfnVpc.ref,
    });
    const late = new ec2.CfnSecurityGroup(this, 'Late', {
      groupDescription: 'cdkd 8533 egress declared on update',
      vpcId: cfnVpc.ref,
      ...(modes.includes('declare') && {
        securityGroupEgress: [
          {
            ipProtocol: 'tcp',
            fromPort: 443,
            toPort: 443,
            cidrIp: '10.53.0.0/16',
            description: 'cdkd 8533 late egress',
          },
        ],
      }),
    });
    // `SecurityGroupEgress: []` declares no rule but does not revoke the defaults: `Empty` and
    // `Emptied` keep both, while `Cleared` (a rule, then `[]`) ends with none.
    const rule443 = (description: string) => [
      { ipProtocol: 'tcp', fromPort: 443, toPort: 443, cidrIp: '10.53.0.0/16', description },
    ];
    const empty = new ec2.CfnSecurityGroup(this, 'Empty', {
      groupDescription: 'cdkd 8631 empty egress list',
      vpcId: cfnVpc.ref,
      securityGroupEgress: modes.includes('dual') ? rule443('cdkd 8631 empty then rule') : [],
    });
    const emptied = new ec2.CfnSecurityGroup(this, 'Emptied', {
      groupDescription: 'cdkd 8631 omitted then empty',
      vpcId: cfnVpc.ref,
      ...(modes.includes('declare') && { securityGroupEgress: [] }),
    });
    const cleared = new ec2.CfnSecurityGroup(this, 'Cleared', {
      groupDescription: 'cdkd 8631 rule then empty',
      vpcId: cfnVpc.ref,
      securityGroupEgress: modes.includes('declare') ? [] : rule443('cdkd 8631 cleared rule'),
    });
    for (const group of [open, closed, plain, late, empty, emptied, cleared]) {
      group.node.addDependency(ipv6);
    }

    // Its IPv6 block comes in a later deploy, so cdkd records these groups before AWS adds `::/0`.
    const lateVpc = new ec2.CfnVPC(this, 'LateVpc', { cidrBlock: '10.54.0.0/16' });
    cdk.Tags.of(lateVpc).add('cdkd-integ', 'ec2-sg-ipv6-default-egress');
    const lateVpcRef = ec2.Vpc.fromVpcAttributes(this, 'LateVpcRef', {
      vpcId: lateVpc.ref,
      availabilityZones: [cdk.Fn.select(0, cdk.Fn.getAzs())],
    });
    new ec2.SecurityGroup(this, 'GainsOpen', {
      vpc: lateVpcRef,
      description: 'cdkd 8911 allowAllOutbound true',
      allowAllOutbound: true,
    });
    new ec2.SecurityGroup(this, 'GainsSeparate', {
      vpc: lateVpcRef,
      description: 'cdkd 8911 allowAllOutbound true, rules as separate resources',
      allowAllOutbound: true,
      disableInlineRules: true,
    });
    new ec2.CfnSecurityGroup(this, 'GainsPlain', {
      groupDescription: 'cdkd 8911 no egress declared',
      vpcId: lateVpc.ref,
    });
    // verify.sh moves this one to Cloud Control before the block arrives.
    new ec2.CfnSecurityGroup(this, 'GainsCc', {
      groupDescription: 'cdkd 8911 no egress declared, on Cloud Control',
      vpcId: lateVpc.ref,
    });

    if (modes.includes('dual')) {
      new ec2.CfnVPCCidrBlock(this, 'LateVpcIpv6', {
        vpcId: lateVpc.ref,
        amazonProvidedIpv6CidrBlock: true,
      });
      const dual = new ec2.SecurityGroup(this, 'Dual', {
        vpc,
        description: 'cdkd 8533 allowAllIpv6Outbound true',
        allowAllOutbound: true,
        allowAllIpv6Outbound: true,
      });
      dual.node.addDependency(ipv6);
    }
  }
}
