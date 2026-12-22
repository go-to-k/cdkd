import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';

/** covers: AWS::ElasticLoadBalancingV2::LoadBalancer */
export class NlbSourceNatStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const removal = process.env.CDKD_TEST_REMOVAL === 'true';

    // An NLB cannot have a subnet removed, so the removal phase changes Subnets by adding a third
    // (hence 3 AZs).
    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 3,
      natGateways: 0,
      ipProtocol: ec2.IpProtocol.DUAL_STACK,
      subnetConfiguration: [
        {
          cidrMask: 24,
          name: 'Public',
          subnetType: ec2.SubnetType.PUBLIC,
        },
      ],
    });

    const subnetIds = vpc.publicSubnets.map((s) => s.subnetId);
    const attachedSubnetIds = removal ? subnetIds.slice(0, 3) : subnetIds.slice(0, 2);

    // `SourceNatIpv6Prefix: auto_assigned` is required on each mapping while the source-NAT flag
    // is on.
    new elbv2.CfnLoadBalancer(this, 'NlbSourceNat', {
      type: 'network',
      scheme: 'internal',
      ipAddressType: 'dualstack',
      subnetMappings: attachedSubnetIds.map((subnetId) =>
        removal ? { subnetId } : { subnetId, sourceNatIpv6Prefix: 'auto_assigned' }
      ),
      ...(removal ? {} : { enablePrefixForIpv6SourceNat: 'on' }),
    });

    const sg1 = new ec2.SecurityGroup(this, 'NlbSg1', {
      vpc,
      description: 'NLB SG 1 (baseline)',
      allowAllOutbound: true,
    });
    const sg2 = new ec2.SecurityGroup(this, 'NlbSg2', {
      vpc,
      description: 'NLB SG 2 (added by the removal phase)',
      allowAllOutbound: true,
    });

    // The second SG makes SetSecurityGroups fire; removing only the flag issues no call at all.
    const attachedSgs = removal
      ? [sg1.securityGroupId, sg2.securityGroupId]
      : [sg1.securityGroupId];

    new elbv2.CfnLoadBalancer(this, 'NlbEnforce', {
      type: 'network',
      scheme: 'internal',
      subnets: subnetIds.slice(0, 2),
      securityGroups: attachedSgs,
      // `off` must stay non-default (AWS defaults to `on`), or retained and reset read back the
      // same.
      ...(removal ? {} : { enforceSecurityGroupInboundRulesOnPrivateLinkTraffic: 'off' }),
    });
  }
}
