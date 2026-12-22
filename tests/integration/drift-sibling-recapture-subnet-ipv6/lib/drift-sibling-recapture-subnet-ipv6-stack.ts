import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';

/**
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
