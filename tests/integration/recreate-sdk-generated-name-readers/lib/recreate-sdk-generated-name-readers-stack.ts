import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import type { Construct } from 'constructs';

/** covers: AWS::EC2::SecurityGroup, AWS::EC2::SecurityGroupIngress, AWS::EC2::VPC */
export class RecreateSdkGeneratedNameReadersStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const vpc = new ec2.CfnVPC(this, 'Vpc', { cidrBlock: '10.62.0.0/16' });
    cdk.Tags.of(vpc).add('cdkd-integ', 'recreate-sdk-generated-name-readers');

    // No GroupName: cdkd generates one, and EC2 refuses to delete the group while BFromA names it.
    const target = new ec2.CfnSecurityGroup(this, 'SgA', {
      groupDescription: 'cdkd 9133 recreated group',
      vpcId: vpc.ref,
    });
    const reader = new ec2.CfnSecurityGroup(this, 'SgB', {
      groupDescription: 'cdkd 9133 reader group',
      vpcId: vpc.ref,
    });
    new ec2.CfnSecurityGroupIngress(this, 'BFromA', {
      groupId: reader.attrGroupId,
      ipProtocol: 'tcp',
      fromPort: 5432,
      toPort: 5432,
      sourceSecurityGroupId: target.attrGroupId,
    });

    new cdk.CfnOutput(this, 'TargetId', { value: target.attrGroupId });
    new cdk.CfnOutput(this, 'ReaderId', { value: reader.attrGroupId });
  }
}
