import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';

/** verify.sh greps this literal. The value is write-only in AWS and cannot be read back. */
export const DRAIN_DURATION_SECONDS = 120;

/** Keep MaxDrainDurationSeconds on the separate L1 gateway: the L2 one must stay on the SDK path. */
export class VpcNatGatewayStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const vpc = new ec2.Vpc(this, 'Vpc', {
      ipAddresses: ec2.IpAddresses.cidr('10.50.0.0/16'),
      maxAzs: 2,
      natGateways: 1,
      subnetConfiguration: [
        {
          name: 'Public',
          subnetType: ec2.SubnetType.PUBLIC,
          cidrMask: 24,
        },
        {
          name: 'PrivateEgress',
          subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS,
          cidrMask: 24,
        },
      ],
    });

    const drainNat = new ec2.CfnNatGateway(this, 'DrainNatGateway', {
      subnetId: vpc.privateSubnets[0]!.subnetId,
      connectivityType: 'private',
      maxDrainDurationSeconds: DRAIN_DURATION_SECONDS,
      tags: [{ key: 'Name', value: 'cdkd-vpc-nat-gateway-drain' }],
    });

    const secondZone = process.env.REGIONAL_NAT_SECOND_ZONE === 'true';
    const swap = process.env.REGIONAL_NAT_SWAP === 'true';
    const regionalEip1 = new ec2.CfnEIP(this, 'RegionalNatEip1', { domain: 'vpc' });
    const regionalEip2 = new ec2.CfnEIP(this, 'RegionalNatEip2', { domain: 'vpc' });
    const regionalNat = new ec2.CfnNatGateway(this, 'RegionalNatGateway', {
      availabilityMode: 'regional',
      vpcId: vpc.vpcId,
      connectivityType: 'public',
      availabilityZoneAddresses: [
        ...(swap
          ? []
          : [
              {
                availabilityZone: vpc.availabilityZones[0]!,
                allocationIds: [regionalEip1.attrAllocationId],
              },
            ]),
        ...(secondZone || swap
          ? [
              {
                availabilityZone: vpc.availabilityZones[1]!,
                allocationIds: [regionalEip2.attrAllocationId],
              },
            ]
          : []),
      ],
      tags: [
        {
          key: 'Name',
          value: secondZone ? 'cdkd-vpc-nat-gateway-regional-2' : 'cdkd-vpc-nat-gateway-regional',
        },
      ],
    });
    // A public regional NAT gateway needs the internet gateway attached first; no property
    // references the attachment.
    const igwAttachment = vpc.node.tryFindChild('VPCGW');
    if (!(igwAttachment instanceof ec2.CfnVPCGatewayAttachment)) {
      throw new Error("the VPC's CfnVPCGatewayAttachment (VPCGW) was not found");
    }
    regionalNat.addDependency(igwAttachment);

    // Keep unassociated: verify.sh releases it out of band, and AWS refuses to release an address
    // a NAT holds.
    new ec2.CfnEIP(this, 'DriftProbeEip', {
      domain: 'vpc',
      tags: [{ key: 'Name', value: 'cdkd-vpc-nat-gateway-drift-probe' }],
    });

    if (process.env.INJECT_NAT_ORPHAN === 'true') {
      if (process.env.NAT_FIX_FORWARD === 'true') {
        new ec2.CfnNatGateway(this, 'OrphanNatGateway', {
          subnetId: vpc.privateSubnets[1]!.subnetId,
          connectivityType: 'private',
          tags: [{ key: 'Name', value: 'cdkd-vpc-nat-gateway-orphan' }],
        });
      } else {
        // Deliberate failure: the L2 gateway already holds this allocation id, so the new gateway
        // is created, then goes `failed`.
        const natEip = vpc.publicSubnets[0]!.node.tryFindChild('EIP');
        if (!(natEip instanceof ec2.CfnEIP)) {
          throw new Error("the L2 NAT gateway's CfnEIP was not found under publicSubnets[0]");
        }
        new ec2.CfnNatGateway(this, 'OrphanNatGateway', {
          subnetId: vpc.publicSubnets[1]!.subnetId,
          allocationId: natEip.attrAllocationId,
          tags: [{ key: 'Name', value: 'cdkd-vpc-nat-gateway-orphan' }],
        });
      }
    }
    if (process.env.INJECT_EIP_ORPHAN === 'true') {
      // Deliberate failure: AllocateAddress succeeds, then AssociateAddress rejects the malformed
      // instance id.
      new ec2.CfnEIP(this, 'OrphanEip', {
        domain: 'vpc',
        ...(process.env.EIP_FIX_FORWARD !== 'true' && { instanceId: 'i-cdkdmalformed' }),
        tags: [{ key: 'Name', value: 'cdkd-vpc-nat-gateway-orphan' }],
      });
    }

    new cdk.CfnOutput(this, 'VpcId', {
      value: vpc.vpcId,
      description: 'VPC ID (NAT Gateway lives in the public subnet of this VPC)',
    });

    new cdk.CfnOutput(this, 'DrainNatGatewayId', {
      value: drainNat.ref,
      description:
        'NAT Gateway ID of the MaxDrainDurationSeconds gateway (issue #1411 — must be provisioned via Cloud Control API)',
    });

    new cdk.CfnOutput(this, 'RegionalNatGatewayId', {
      value: regionalNat.ref,
      description: 'NAT Gateway ID of the regional gateway (go-to-k/cdkd#2762 — SDK provider)',
    });

    new cdk.CfnOutput(this, 'RegionalNatRouteTableId', {
      value: regionalNat.attrRouteTableId,
      description: 'The route table AWS created for the regional gateway (Fn::GetAtt RouteTableId)',
    });
  }
}

