import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import type { Construct } from 'constructs';

/** covers: AWS::EC2::SecurityGroup, AWS::EC2::SecurityGroupIngress, AWS::EC2::SecurityGroupEgress, AWS::EC2::VPC */
export class DriftRevertCcSgRuleDirectionStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const vpc = new ec2.CfnVPC(this, 'Vpc', { cidrBlock: '10.61.0.0/16' });
    cdk.Tags.of(vpc).add('cdkd-integ', 'drift-revert-cc-sg-rule-direction');
    const https = { ipProtocol: 'tcp', fromPort: 443, toPort: 443, cidrIp: '10.61.0.0/16' };

    // Its standalone rule is egress, so an ingress revert through Cloud Control leaves it alone.
    const opp = new ec2.CfnSecurityGroup(this, 'SgOpp', {
      groupDescription: 'cdkd 9132 opposite-direction rule',
      vpcId: vpc.ref,
      securityGroupIngress: [{ ...https, description: 'inline https' }],
    });
    new ec2.CfnSecurityGroupEgress(this, 'OppEgress', { ...https, groupId: opp.attrGroupId });

    // Its standalone rule is ingress, which a Cloud Control ingress revert would drop.
    const same = new ec2.CfnSecurityGroup(this, 'SgSame', {
      groupDescription: 'cdkd 9132 same-direction rule',
      vpcId: vpc.ref,
      securityGroupIngress: [{ ...https, description: 'inline https' }],
    });
    new ec2.CfnSecurityGroupIngress(this, 'SameIngress', {
      groupId: same.attrGroupId,
      ipProtocol: 'tcp',
      fromPort: 6379,
      toPort: 6379,
      cidrIp: '10.61.0.0/16',
    });

    new cdk.CfnOutput(this, 'OppId', { value: opp.attrGroupId });
    new cdk.CfnOutput(this, 'SameId', { value: same.attrGroupId });
  }
}
