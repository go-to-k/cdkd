import * as cdk from 'aws-cdk-lib';
import { aws_ec2 as ec2, aws_iam as iam } from 'aws-cdk-lib';
import type { Construct } from 'constructs';

// `shrink` changes every list below: one managed policy and one ingress rule fewer, one more
// inline policy.
const shrink = (process.env['CDKD_TEST_UPDATE'] ?? '').split(',').includes('shrink');

const statement = (action: string): iam.PolicyDocument =>
  new iam.PolicyDocument({
    statements: [new iam.PolicyStatement({ actions: [action], resources: ['*'] })],
  });

export class DriftRevertUntouchedListEntriesStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    new iam.Role(this, 'ListRole', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSLambdaBasicExecutionRole'),
        ...(shrink ? [] : [iam.ManagedPolicy.fromAwsManagedPolicyName('AmazonS3ReadOnlyAccess')]),
      ],
      inlinePolicies: {
        declared: statement('s3:ListAllMyBuckets'),
        ...(shrink ? { added: statement('sqs:ListQueues') } : {}),
      },
    });

    const vpc = new ec2.CfnVPC(this, 'ListVpc', { cidrBlock: '10.90.0.0/16' });
    new ec2.CfnSecurityGroup(this, 'ListSg', {
      groupDescription: 'cdkd integ untouched list entries',
      vpcId: vpc.ref,
      securityGroupIngress: [
        { ipProtocol: 'tcp', fromPort: 443, toPort: 443, cidrIp: '10.90.0.0/16' },
        ...(shrink ? [] : [{ ipProtocol: 'tcp', fromPort: 8443, toPort: 8443, cidrIp: '10.90.0.0/16' }]),
      ],
    });
  }
}
