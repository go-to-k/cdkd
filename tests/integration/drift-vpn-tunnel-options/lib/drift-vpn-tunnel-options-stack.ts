import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';

/**
 * A VPN connection that declares no tunnel option. The gateway is attached to no VPC.
 * covers: AWS::EC2::VPNConnection
 */
export class DriftVpnTunnelOptionsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const customerGateway = new ec2.CfnCustomerGateway(this, 'CustomerGateway', {
      type: 'ipsec.1',
      ipAddress: '198.51.100.21',
      bgpAsn: 65000,
    });
    const vpnGateway = new ec2.CfnVPNGateway(this, 'VpnGateway', { type: 'ipsec.1' });
    new ec2.CfnVPNConnection(this, 'Vpn', {
      type: 'ipsec.1',
      customerGatewayId: customerGateway.ref,
      vpnGatewayId: vpnGateway.ref,
      staticRoutesOnly: true,
    });
  }
}
