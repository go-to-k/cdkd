import { Stack, type StackProps, aws_ec2 as ec2 } from 'aws-cdk-lib';
import type { Construct } from 'constructs';

/**
 * A private NAT gateway with no routes or traffic. MaxDrainDurationSeconds
 * selects the Cloud Control route, whose reads include AWS-assigned addresses.
 * covers: AWS::EC2::NatGateway
 */
export class CcNatSecondaryCountStack extends Stack {
  constructor(scope: Construct, id: string, props: StackProps) {
    super(scope, id, props);
    const vpc = new ec2.CfnVPC(this, 'Vpc', { cidrBlock: '10.33.0.0/16' });
    const subnet = new ec2.CfnSubnet(this, 'Subnet', { vpcId: vpc.ref, cidrBlock: '10.33.0.0/24' });
    new ec2.CfnNatGateway(this, 'Nat', {
      connectivityType: 'private',
      subnetId: subnet.ref,
      maxDrainDurationSeconds: 5,
      secondaryPrivateIpAddressCount: process.env.CDKD_TEST_UPDATE === 'true' ? 2 : 1,
    });
    const namedSubnet = new ec2.CfnSubnet(this, 'NamedSubnet', {
      vpcId: vpc.ref,
      cidrBlock: '10.33.1.0/24',
    });
    new ec2.CfnNatGateway(this, 'Named', {
      connectivityType: 'private',
      subnetId: namedSubnet.ref,
      maxDrainDurationSeconds: 5,
      privateIpAddress: '10.33.1.10',
      secondaryPrivateIpAddresses: ['10.33.1.20'],
    });
  }
}
