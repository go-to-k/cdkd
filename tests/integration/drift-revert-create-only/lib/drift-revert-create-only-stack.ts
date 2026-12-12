import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';

/**
 * A VPC with its own DHCP options. The association has no SDK provider, so it
 * is provisioned through Cloud Control, whose update handler refuses a change
 * to its create-only `DhcpOptionsId` (go-to-k/cdkd#7989).
 *
 * Context (go-to-k/cdkd#8076): `domain` changes the options set's
 * `DomainName`, which replaces it and the association (a new identifier on
 * the VPC's one DHCP options slot); `fail=1` adds a queue AWS refuses
 * (out-of-range `MessageRetentionPeriod`), created after the association, so
 * the deploy fails and rolls the replacement back.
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
      domainName: this.node.tryGetContext('domain') ?? 'cdkd-integ.internal',
      domainNameServers: ['AmazonProvidedDNS'],
    });
    const assoc = new ec2.CfnVPCDHCPOptionsAssociation(this, 'DhcpAssoc', {
      vpcId: vpc.ref,
      dhcpOptionsId: dhcp.ref,
    });
    if (this.node.tryGetContext('fail') === '1') {
      new sqs.CfnQueue(this, 'FailingQueue', { messageRetentionPeriod: 1 }).addDependency(assoc);
    }

    new cdk.CfnOutput(this, 'VpcId', { value: vpc.ref });
    new cdk.CfnOutput(this, 'DhcpOptionsId', { value: dhcp.ref });
  }
}
