import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import type { Construct } from 'constructs';

/**
 * Security groups in a VPC with an IPv6 block (go-to-k/cdkd#8533).
 *
 * AWS gives a group in such a VPC a second default egress rule, to `::/0`,
 * beside the IPv4 one. cdkd revoked only the IPv4 one when the template
 * declares `SecurityGroupEgress`, so `allowAllOutbound: false` still allowed
 * all IPv6 egress, `allowAllOutbound: true` read as drift on a fresh stack,
 * and `allowAllIpv6Outbound: true` failed to create. CloudFormation leaves
 * exactly the declared rules (measured us-east-1).
 *
 * Each group depends on the VPC's IPv6 block, so AWS gives it the `::/0`
 * default at creation (a group whose IPv4 default is already revoked gains
 * none when the block arrives later).
 *
 * - `Open` (`allowAllOutbound: true`) and `Closed` (`allowAllOutbound: false`)
 *   declare egress; `Plain` declares none and keeps both defaults.
 * - `CDKD_TEST_UPDATE=declare` makes `Late` (declaring no egress before)
 *   declare a rule: the update replaces both defaults with it.
 * - `CDKD_TEST_UPDATE=declare,dual` adds `Dual`
 *   (`allowAllIpv6Outbound: true`), whose `::/0` rule duplicates the default.
 * - `Empty`, `Emptied`, `Cleared`: `SecurityGroupEgress: []` (go-to-k/cdkd#8631).
 *
 * No instance, subnet or gateway: a VPC, its Amazon-provided IPv6 block and
 * the groups cost nothing.
 *
 * covers: AWS::EC2::VPC
 * covers: AWS::EC2::VPCCidrBlock
 * covers: AWS::EC2::SecurityGroup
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
    // go-to-k/cdkd#8631: `SecurityGroupEgress: []` declares no rule, as
    // CloudFormation reads it (measured): `Empty` keeps both defaults until
    // `dual` gives it a rule, `Emptied` (omitted -> `[]`) keeps them, and
    // `Cleared` (a rule -> `[]`) is left with none.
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

    if (modes.includes('dual')) {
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
