import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';

/**
 * Must match SWEEP_TAG_KEY in verify.sh, whose teardown sweep finds the address and instance by
 * it.
 */
export const SWEEP_TAG_KEY = 'cdkd-integ-6752';

/**
 * Must stay a non-default VPC (only there does ReleaseAddress refuse an associated address) and on
 * the SDK route.
 * covers: AWS::EC2::EIP
 */
export class Ec2EipInstanceAssociationStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const sweepTag = { key: SWEEP_TAG_KEY, value: this.stackName };

    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 1,
      natGateways: 0,
      subnetConfiguration: [{ cidrMask: 24, name: 'Public', subnetType: ec2.SubnetType.PUBLIC }],
    });

    const instance = new ec2.CfnInstance(this, 'Instance', {
      imageId: ec2.MachineImage.latestAmazonLinux2023().getImage(this).imageId,
      instanceType: 't3.nano',
      subnetId: vpc.publicSubnets[0].subnetId,
      availabilityZone: vpc.publicSubnets[0].availabilityZone,
      tags: [sweepTag],
    });

    const eip = new ec2.CfnEIP(this, 'Eip', {
      domain: 'vpc',
      instanceId: instance.ref,
      tags: [sweepTag],
    });
    // AssociateAddress needs an attached internet gateway, and nothing else in the template orders
    // the EIP after the attachment.
    eip.addDependency(vpc.node.findChild('VPCGW') as ec2.CfnVPCGatewayAttachment);

    // verify.sh moves the address here outside cdkd. The dependency makes the destroy reach the
    // address first, while it is still attached.
    const strayInterface = new ec2.CfnNetworkInterface(this, 'StrayInterface', {
      subnetId: vpc.publicSubnets[0].subnetId,
      tags: [sweepTag],
    });
    eip.addDependency(strayInterface);

    new cdk.CfnOutput(this, 'StrayInterfaceId', { value: strayInterface.ref });
    new cdk.CfnOutput(this, 'VpcId', { value: vpc.vpcId });
    new cdk.CfnOutput(this, 'InstanceId', { value: instance.ref });
    new cdk.CfnOutput(this, 'AllocationId', { value: eip.attrAllocationId });
  }
}
