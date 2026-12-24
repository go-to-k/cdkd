import * as cdk from 'aws-cdk-lib';
import type { Construct } from 'constructs';

/**
 * A Cloud WAN VPC attachment with a NAT gateway (#9041). `CDKD_TEST_UPDATE`:
 * `on` declares NatGatewaySupport and the write-only NatGatewayRules,
 * `rules-removed` drops only the rules, `off` drops both.
 *
 * covers: AWS::NetworkManager::GlobalNetwork, AWS::NetworkManager::CoreNetwork,
 * AWS::NetworkManager::VpcAttachment, AWS::EC2::VPC, AWS::EC2::Subnet
 */
export class NatGatewayRemovalStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const phase = process.env.CDKD_TEST_UPDATE ?? 'on';
    const name = `b15l41-${process.env.CDKD_TEST_RUN_ID ?? 'standalone'}`;
    const tags = [{ Key: 'Name', Value: name }];
    const resource = (logicalId: string, type: string, properties: Record<string, unknown>) => {
      const created = new cdk.CfnResource(this, logicalId, { type, properties });
      created.overrideLogicalId(logicalId);
      created.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
      return created;
    };

    const globalNetwork = resource('GlobalNetwork', 'AWS::NetworkManager::GlobalNetwork', {
      Description: name,
      Tags: tags,
    });
    const coreNetwork = resource('CoreNetwork', 'AWS::NetworkManager::CoreNetwork', {
      GlobalNetworkId: globalNetwork.ref,
      Description: name,
      Tags: tags,
      PolicyDocument: {
        version: '2021.12',
        'core-network-configuration': {
          'asn-ranges': ['64512-64555'],
          'edge-locations': [{ location: this.region }],
        },
        segments: [{ name: 'main', 'require-attachment-acceptance': false }],
        'attachment-policies': [
          {
            'rule-number': 100,
            conditions: [{ type: 'any' }],
            action: { 'association-method': 'constant', segment: 'main' },
          },
        ],
      },
    });
    const vpc = resource('Vpc', 'AWS::EC2::VPC', { CidrBlock: '10.88.0.0/16', Tags: tags });
    const subnet = resource('Subnet', 'AWS::EC2::Subnet', {
      VpcId: vpc.ref,
      CidrBlock: '10.88.0.0/24',
      AvailabilityZone: `${this.region}a`,
      Tags: tags,
    });
    const arn = (kind: string, ref: string) =>
      `arn:${this.partition}:ec2:${this.region}:${this.account}:${kind}/${ref}`;
    resource('Attachment', 'AWS::NetworkManager::VpcAttachment', {
      CoreNetworkId: coreNetwork.getAtt('CoreNetworkId'),
      VpcArn: arn('vpc', vpc.ref),
      SubnetArns: [arn('subnet', subnet.ref)],
      Tags: tags,
      NatGatewaySupport: phase === 'off' ? undefined : 'ENABLE',
      NatGatewayRules:
        phase === 'on'
          ? [{ RuleNumber: 100, MatchSourceCidr: '10.200.7.0/24', NatCidr: '100.67.7.0/24' }]
          : undefined,
    });
  }
}
