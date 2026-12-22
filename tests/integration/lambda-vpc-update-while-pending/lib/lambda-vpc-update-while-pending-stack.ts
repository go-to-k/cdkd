import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';

/**
 * The security group depends on HookFn (outside the VPC) in both phases to reproduce a
 * destroy-order cycle; keep that edge.
 *   covers: AWS::Lambda::Function
 *   covers: AWS::EC2::VPC
 *   covers: AWS::EC2::Subnet
 *   covers: AWS::EC2::SecurityGroup
 *   covers: AWS::IAM::Role
 */
export class LambdaVpcUpdateWhilePendingStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 2,
      natGateways: 0,
      subnetConfiguration: [
        { name: 'isolated', subnetType: ec2.SubnetType.PRIVATE_ISOLATED, cidrMask: 24 },
      ],
    });
    const securityGroup = new ec2.SecurityGroup(this, 'FnSg', {
      vpc,
      allowAllOutbound: false,
    });
    const role = new iam.Role(this, 'FnRole', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSLambdaBasicExecutionRole'),
        iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSLambdaVPCAccessExecutionRole'),
      ],
    });

    const hookFn = new lambda.Function(this, 'HookFn', {
      functionName: `${this.stackName}-hook`,
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'index.handler',
      code: lambda.Code.fromInline('exports.handler = async () => ({});'),
      role,
    });
    securityGroup.node.addDependency(hookFn);

    const inVpc = process.env.CDKD_TEST_UPDATE !== 'true';
    new lambda.Function(this, 'Fn', {
      functionName: `${this.stackName}-fn`,
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'index.handler',
      code: lambda.Code.fromInline('exports.handler = async () => ({});'),
      role,
      ...(inVpc
        ? {
            vpc,
            vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
            securityGroups: [securityGroup],
          }
        : {}),
    });
  }
}
