import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';

export class NetworkStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 1,
      natGateways: 0,
      subnetConfiguration: [
        {
          cidrMask: 24,
          name: 'Public',
          subnetType: ec2.SubnetType.PUBLIC,
        },
      ],
    });

    const sg = new ec2.SecurityGroup(this, 'SecurityGroup', {
      vpc,
      description: 'Security group for multi-stack-deps example',
      allowAllOutbound: true,
    });

    new cdk.CfnOutput(this, 'VpcIdExport', {
      value: vpc.vpcId,
      description: 'VPC ID',
      exportName: 'MultiStackDeps-VpcId',
    });

    new cdk.CfnOutput(this, 'SecurityGroupIdExport', {
      value: sg.securityGroupId,
      description: 'Security Group ID',
      exportName: 'MultiStackDeps-SecurityGroupId',
    });
  }
}
