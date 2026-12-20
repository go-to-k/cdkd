import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import type { Construct } from 'constructs';

/**
 * go-to-k/cdkd#8713: a Dedicated Host (Cloud Control) and an instance placed
 * on it. Once a deploy drops the instance's `HostId` / `Affinity`
 * (CDKD_TEST_PLACEMENT=released, which AWS accepts and which leaves the
 * instance on the host), nothing orders the two deletes, so the destroy sends
 * the host's while the instance is still on it. The handler then answers
 * NotFound for a host that is still allocated.
 *
 * covers: AWS::EC2::Host
 * covers: AWS::EC2::Instance
 */
export class CcEc2DedicatedHostDestroyStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const az = process.env.CDKD_TEST_HOST_AZ;
    const vpc = new ec2.CfnVPC(this, 'Network', { cidrBlock: '10.8.0.0/24' });
    const subnet = new ec2.CfnSubnet(this, 'Subnet', {
      vpcId: vpc.ref,
      cidrBlock: '10.8.0.0/24',
      availabilityZone: az,
    });
    const host = new ec2.CfnHost(this, 'Host', {
      availabilityZone: az!,
      instanceType: process.env.CDKD_TEST_HOST_TYPE ?? 'm5d.large',
      autoPlacement: 'off',
      tags: [{ key: 'Name', value: this.stackName }],
    });
    const placed = process.env.CDKD_TEST_PLACEMENT !== 'released';
    new ec2.CfnInstance(this, 'Inst', {
      imageId: process.env.CDKD_TEST_AMI,
      instanceType: process.env.CDKD_TEST_HOST_TYPE ?? 'm5d.large',
      subnetId: subnet.ref,
      tenancy: 'host',
      hostId: placed ? host.ref : undefined,
      affinity: placed ? 'host' : undefined,
      tags: [{ key: 'Name', value: this.stackName }],
    });
  }
}
