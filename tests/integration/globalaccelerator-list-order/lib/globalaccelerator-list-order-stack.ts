import * as cdk from 'aws-cdk-lib';
import type { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as globalaccelerator from 'aws-cdk-lib/aws-globalaccelerator';

/**
 * AWS answers an endpoint group's port overrides in an order of its own (go-to-k/cdkd#9857).
 *
 * covers: AWS::GlobalAccelerator::Accelerator
 * covers: AWS::GlobalAccelerator::Listener
 * covers: AWS::GlobalAccelerator::EndpointGroup
 */
export class GlobalAcceleratorListOrderStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const update = process.env.CDKD_TEST_UPDATE === 'true';

    const accelerator = new globalaccelerator.CfnAccelerator(this, 'Accelerator', {
      name: `${this.stackName}`,
      enabled: true,
    });
    const listener = new globalaccelerator.CfnListener(this, 'Listener', {
      acceleratorArn: accelerator.attrAcceleratorArn,
      protocol: 'TCP',
      portRanges: [443, 80, 8000].map((port) => ({ fromPort: port, toPort: port })),
    });
    const addresses = ['AddressA', 'AddressB'].map(
      (name) => new ec2.CfnEIP(this, name, { domain: 'vpc' })
    );
    new globalaccelerator.CfnEndpointGroup(this, 'Group', {
      listenerArn: listener.attrListenerArn,
      endpointGroupRegion: this.region,
      endpointConfigurations: addresses.map((address, index) => ({
        endpointId: address.attrAllocationId,
        weight: index === 0 ? 100 : 20,
      })),
      // Not the order AWS answers in, which is 8000, 443, 80.
      portOverrides: update
        ? [
            { listenerPort: 443, endpointPort: 9443 },
            { listenerPort: 80, endpointPort: 9080 },
            { listenerPort: 8000, endpointPort: 9000 },
          ]
        : undefined,
    });
  }
}
