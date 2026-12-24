import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';

/**
 * covers: AWS::EC2::SecurityGroup
 * covers: AWS::EC2::SecurityGroupIngress
 * covers: AWS::EC2::SecurityGroupEgress
 */
export class DriftSgSiblingRulesStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const modes = (process.env.CDKD_TEST_UPDATE ?? '').split(',');

    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 1,
      natGateways: 0,
      subnetConfiguration: [{ name: 'pub', subnetType: ec2.SubnetType.PUBLIC }],
    });

    const a = new ec2.SecurityGroup(this, 'SgA', {
      vpc,
      allowAllOutbound: false,
      description: 'cdkd 6418 group A',
    });
    a.addIngressRule(ec2.Peer.ipv4('10.0.0.0/16'), ec2.Port.tcp(443), 'inline https');
    a.addEgressRule(ec2.Peer.ipv4('10.0.0.0/16'), ec2.Port.tcp(443), 'inline egress https');
    if (modes.includes('inline')) {
      a.addIngressRule(ec2.Peer.ipv4('10.2.0.0/16'), ec2.Port.tcp(8443), 'inline update');
    }

    const b = new ec2.SecurityGroup(this, 'SgB', {
      vpc,
      allowAllOutbound: true,
      description: 'cdkd 6418 group B',
    });
    b.addIngressRule(ec2.Peer.ipv4('10.1.0.0/16'), ec2.Port.tcp(22), 'inline ssh');

    if (!modes.includes('nofrom')) {
      a.connections.allowFrom(b, ec2.Port.tcp(5432), 'from B');
    }
    a.connections.allowTo(b, ec2.Port.tcp(8080), 'to B');

    const c = new ec2.CfnSecurityGroup(this, 'SgC', {
      groupDescription: 'cdkd 6761 group C',
      vpcId: vpc.vpcId,
    });

    // Separate rules whose address state holds only as a reference (go-to-k/cdkd#8931).
    const d = new ec2.CfnSecurityGroup(this, 'SgD', {
      groupDescription: 'cdkd 8931 group D',
      vpcId: vpc.vpcId,
      securityGroupIngress: [
        { ipProtocol: 'tcp', fromPort: 22, toPort: 22, cidrIp: '10.1.0.0/16' },
      ],
    });
    const secretAddress = `{{resolve:secretsmanager:${process.env.CDKD_TEST_RULE_SECRET ?? 'unset'}:SecretString}}`;
    const secretRule = { groupId: d.attrGroupId, ipProtocol: 'tcp', cidrIp: secretAddress };
    new ec2.CfnSecurityGroupIngress(this, 'SecretIngress', {
      ...secretRule,
      fromPort: 6443,
      toPort: 6443,
    });
    new ec2.CfnSecurityGroupEgress(this, 'SecretEgress', {
      ...secretRule,
      fromPort: 7443,
      toPort: 7443,
    });

    // Declares no ingress of its own: separate rules only (go-to-k/cdkd#9076).
    const e = new ec2.CfnSecurityGroup(this, 'SgE', {
      groupDescription: 'cdkd 9076 group E',
      vpcId: vpc.vpcId,
      tags: [{ key: 'phase', value: modes.includes('group-e') ? '2' : '1' }],
    });
    const separate = { groupId: e.attrGroupId, ipProtocol: 'tcp', cidrIp: '10.0.0.0/16' };
    new ec2.CfnSecurityGroupIngress(this, 'EIngress', { ...separate, fromPort: 6379, toPort: 6379 });
    if (modes.includes('group-e')) {
      new ec2.CfnSecurityGroupIngress(this, 'EIngress2', {
        ...separate,
        fromPort: 6380,
        toPort: 6380,
      });
    }

    new cdk.CfnOutput(this, 'GroupA', { value: a.securityGroupId });
    new cdk.CfnOutput(this, 'GroupB', { value: b.securityGroupId });
    new cdk.CfnOutput(this, 'GroupC', { value: c.attrGroupId });
    new cdk.CfnOutput(this, 'GroupD', { value: d.attrGroupId });
    new cdk.CfnOutput(this, 'GroupE', { value: e.attrGroupId });
    new cdk.CfnOutput(this, 'VpcId', { value: vpc.vpcId });
  }
}
