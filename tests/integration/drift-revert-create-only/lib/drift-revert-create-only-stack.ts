import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import type { Construct } from 'constructs';

/**
 * A VPC with its own DHCP options. The association has no SDK provider, so it
 * is provisioned through Cloud Control, whose update handler refuses a change
 * to its create-only `DhcpOptionsId` (go-to-k/cdkd#7989).
 */
export class DriftRevertCreateOnlyStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const vpc = new ec2.CfnVPC(this, 'Vpc', {
      cidrBlock: '10.42.0.0/16',
      enableDnsSupport: true,
      enableDnsHostnames: true,
    });
    const dhcp = new ec2.CfnDHCPOptions(this, 'Dhcp', {
      domainName: 'cdkd-integ.internal',
      domainNameServers: ['AmazonProvidedDNS'],
    });
    new ec2.CfnVPCDHCPOptionsAssociation(this, 'DhcpAssoc', {
      vpcId: vpc.ref,
      dhcpOptionsId: dhcp.ref,
    });

    new cdk.CfnOutput(this, 'VpcId', { value: vpc.ref });
    new cdk.CfnOutput(this, 'DhcpOptionsId', { value: dhcp.ref });
  }
}
