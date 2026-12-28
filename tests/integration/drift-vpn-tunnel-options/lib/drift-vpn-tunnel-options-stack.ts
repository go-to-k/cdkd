import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';

/**
 * One VPN connection that declares no tunnel option, and one that declares a single tunnel with a
 * pre-shared key. The gateway is attached to no VPC.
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

    // EC2 holds one connection per pair of gateways, so this one has its own customer gateway.
    const otherCustomerGateway = new ec2.CfnCustomerGateway(this, 'OtherCustomerGateway', {
      type: 'ipsec.1',
      ipAddress: '198.51.100.22',
      bgpAsn: 65000,
    });
    // verify.sh creates the secret: the template and the state hold only the reference.
    const keySecret = process.env.CDKD_INTEG_VPN_KEY_SECRET ?? 'cdkd-integ-vpn-key';
    new ec2.CfnVPNConnection(this, 'OneTunnelVpn', {
      type: 'ipsec.1',
      customerGatewayId: otherCustomerGateway.ref,
      vpnGatewayId: vpnGateway.ref,
      staticRoutesOnly: true,
      vpnTunnelOptionsSpecifications: [
        {
          tunnelInsideCidr: '169.254.60.0/30',
          preSharedKey: cdk.SecretValue.secretsManager(keySecret).unsafeUnwrap(),
          dpdTimeoutSeconds: 45,
        },
      ],
    });
  }
}
