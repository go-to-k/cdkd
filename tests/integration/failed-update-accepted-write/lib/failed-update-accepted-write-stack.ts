import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import type { Construct } from 'constructs';

const awsManaged = (name: string): string => `arn:aws:iam::aws:policy/${name}`;

/**
 * `fail` and `failAgain` attach one policy and then fail on one that does not exist. Two sibling resources
 * attach policies of their own to the same role, which no revert may touch.
 */
export class FailedUpdateAcceptedWriteStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const extra: Record<string, string[]> = {
      base: [],
      fail: ['AmazonSQSReadOnlyAccess', 'CdkdNoSuchPolicy'],
      failAgain: ['AmazonSNSReadOnlyAccess', 'CdkdNoSuchPolicy'],
      third: ['AmazonSNSReadOnlyAccess'],
    };
    const mode = process.env.CDKD_TEST_MODE ?? 'base';
    const role = new iam.CfnRole(this, 'Role', {
      assumeRolePolicyDocument: {
        Version: '2012-10-17',
        Statement: [
          {
            Effect: 'Allow',
            Principal: { Service: 'lambda.amazonaws.com' },
            Action: 'sts:AssumeRole',
          },
        ],
      },
      managedPolicyArns: ['AmazonS3ReadOnlyAccess', ...extra[mode]!].map(awsManaged),
    });
    const document = {
      Version: '2012-10-17',
      Statement: [{ Effect: 'Allow', Action: 'sqs:ListQueues', Resource: '*' }],
    };
    new iam.CfnManagedPolicy(this, 'SiblingManaged', {
      roles: [role.ref],
      policyDocument: document,
    });
    new iam.CfnPolicy(this, 'SiblingInline', {
      policyName: 'SiblingInline',
      roles: [role.ref],
      policyDocument: document,
    });
    new cdk.CfnOutput(this, 'RoleName', { value: role.ref });
  }
}
