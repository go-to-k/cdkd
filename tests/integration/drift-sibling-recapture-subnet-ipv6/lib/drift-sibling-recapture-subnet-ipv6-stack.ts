import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';

/**
 * Integ probe for go-to-k/cdkd#8255 (a recurrence of #1498): a parent UPDATE
 * re-captured an undeclared key another writer had set, and adopted it.
 *
 * The subnet declares no `Ipv6CidrBlock`. It is deployed first with
 * `nocidr` (no association), so its create-time capture records the key
 * unset; a later deploy adds a standalone `AWS::EC2::SubnetCidrBlock`
 * associating an IPv6 /64 while the subnet is unchanged.
 * `update` changes the subnet's `MapPublicIpOnLaunch` (an in-place update)
 * while the /64 is associated, so the subnet's baseline is re-captured;
 * `nocidr` then removes the `SubnetCidrBlock` with the subnet unchanged.
 * Before the fix the re-captured /64 became a compared baseline, so `cdkd
 * drift` reported it lost and `drift --revert` associated it again; now the
 * record names it in `undeclaredWrittenKeys` and drift skips it. CloudFormation
 * compares only declared properties and reports the subnet IN_SYNC.
 *
 * No instance, NAT or endpoint: a VPC, its Amazon-provided IPv6 block, one
 * subnet and the association cost nothing.
 *
 * covers: AWS::EC2::VPC
 * covers: AWS::EC2::VPCCidrBlock
 * covers: AWS::EC2::Subnet
 * covers: AWS::EC2::SubnetCidrBlock
 */
export class DriftSiblingRecaptureSubnetIpv6Stack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const modes = (process.env.CDKD_TEST_UPDATE ?? '').split(',');

    const vpc = new ec2.CfnVPC(this, 'Vpc', { cidrBlock: '10.42.0.0/16' });
    const ipv6 = new ec2.CfnVPCCidrBlock(this, 'VpcIpv6', {
      vpcId: vpc.ref,
      amazonProvidedIpv6CidrBlock: true,
    });

    // A CfnSubnet with no IPv6 property: the /64 is the sibling's.
    const subnet = new ec2.CfnSubnet(this, 'Subnet', {
      vpcId: vpc.ref,
      cidrBlock: '10.42.0.0/24',
      availabilityZone: cdk.Fn.select(0, cdk.Fn.getAzs()),
      mapPublicIpOnLaunch: modes.includes('update'),
    });

    // allow-mode-gated-drop: the removal IS the arm (drift must stay clean after it).
    if (!modes.includes('nocidr')) {
      const association = new ec2.CfnSubnetCidrBlock(this, 'SubnetIpv6', {
        subnetId: subnet.ref,
        ipv6CidrBlock: cdk.Fn.select(
          0,
          cdk.Fn.cidr(cdk.Fn.select(0, vpc.attrIpv6CidrBlocks), 8, '64')
        ),
      });
      association.addDependency(ipv6);
    }

    new cdk.CfnOutput(this, 'SubnetId', { value: subnet.ref });
    new cdk.CfnOutput(this, 'VpcId', { value: vpc.ref });
  }
}
