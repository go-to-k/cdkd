import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import type { Construct } from 'constructs';

/**
 * Delete-ordering shapes no other fixture covers (issue #7208): VPC network
 * attachments whose delete order is set by dependency edges the template only
 * implies. Two VPCs, isolated subnets only (no NAT, no instances).
 *
 *   VPC A (+ IPv6 block) <- EgressOnlyInternetGateway
 *   VPC A <-> VPC B                 VPCPeeringConnection
 *   VPC A subnets <- TransitGatewayAttachment -> TransitGateway
 *   VPC B <- VPCGatewayAttachment -> VPNGateway
 *
 * covers: AWS::EC2::VPC
 * covers: AWS::EC2::VPCCidrBlock
 * covers: AWS::EC2::EgressOnlyInternetGateway
 * covers: AWS::EC2::VPCPeeringConnection
 * covers: AWS::EC2::TransitGateway
 * covers: AWS::EC2::TransitGatewayAttachment
 * covers: AWS::EC2::VPNGateway
 * covers: AWS::EC2::VPCGatewayAttachment
 */
export class DestroyNetworkGapsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const azs = [cdk.Fn.select(0, cdk.Fn.getAzs()), cdk.Fn.select(1, cdk.Fn.getAzs())];

    const vpcA = new ec2.CfnVPC(this, 'VpcA', {
      cidrBlock: '10.70.0.0/16',
      tags: [{ key: 'Name', value: `${id}-a` }],
    });
    const ipv6 = new ec2.CfnVPCCidrBlock(this, 'VpcAIpv6', {
      vpcId: vpcA.ref,
      amazonProvidedIpv6CidrBlock: true,
    });
    const subnetA1 = new ec2.CfnSubnet(this, 'SubnetA1', {
      vpcId: vpcA.ref,
      cidrBlock: '10.70.1.0/24',
      availabilityZone: azs[0],
    });
    const subnetA2 = new ec2.CfnSubnet(this, 'SubnetA2', {
      vpcId: vpcA.ref,
      cidrBlock: '10.70.2.0/24',
      availabilityZone: azs[1],
    });

    const vpcB = new ec2.CfnVPC(this, 'VpcB', {
      cidrBlock: '10.71.0.0/16',
      tags: [{ key: 'Name', value: `${id}-b` }],
    });
    new ec2.CfnSubnet(this, 'SubnetB1', {
      vpcId: vpcB.ref,
      cidrBlock: '10.71.1.0/24',
      availabilityZone: azs[0],
    });

    // Egress-only IGW on the IPv6-enabled VPC A.
    const eigw = new ec2.CfnEgressOnlyInternetGateway(this, 'Eigw', { vpcId: vpcA.ref });
    eigw.addDependency(ipv6);

    new ec2.CfnVPCPeeringConnection(this, 'Peering', {
      vpcId: vpcA.ref,
      peerVpcId: vpcB.ref,
      tags: [{ key: 'Name', value: `${id}-peering` }],
    });

    const tgw = new ec2.CfnTransitGateway(this, 'Tgw', {
      description: `${id} transit gateway`,
      tags: [{ key: 'Name', value: `${id}-tgw` }],
    });
    new ec2.CfnTransitGatewayAttachment(this, 'TgwAttachment', {
      transitGatewayId: tgw.ref,
      vpcId: vpcA.ref,
      subnetIds: [subnetA1.ref, subnetA2.ref],
      tags: [{ key: 'Name', value: `${id}-tgw-attach` }],
    });

    const vgw = new ec2.CfnVPNGateway(this, 'Vgw', {
      type: 'ipsec.1',
      tags: [{ key: 'Name', value: `${id}-vgw` }],
    });
    new ec2.CfnVPCGatewayAttachment(this, 'VgwAttachment', {
      vpcId: vpcB.ref,
      vpnGatewayId: vgw.ref,
    });
  }
}
