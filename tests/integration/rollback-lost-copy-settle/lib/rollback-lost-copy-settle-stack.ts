import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as sqs from 'aws-cdk-lib/aws-sqs';

/**
 * covers: AWS::SQS::Queue
 * covers: AWS::SQS::QueuePolicy
 */
export class RollbackLostCopySettleStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    cdk.Tags.of(this).add('cdkd:integ-fixture', 'rollback-lost-copy-settle');

    const queue = new sqs.Queue(this, 'Queue', { removalPolicy: cdk.RemovalPolicy.DESTROY });
    (queue.node.defaultChild as sqs.CfnQueue).overrideLogicalId('Queue');

    const policy = new sqs.CfnQueuePolicy(this, 'QueuePolicy', {
      queues: [queue.queueUrl],
      policyDocument: {
        Version: '2012-10-17',
        Statement: [
          {
            Sid: 'OwnerOnly',
            Effect: 'Allow',
            Principal: { AWS: `arn:${cdk.Aws.PARTITION}:iam::${cdk.Aws.ACCOUNT_ID}:root` },
            Action: 'sqs:GetQueueAttributes',
            Resource: queue.queueArn,
          },
        ],
      },
    });
    policy.overrideLogicalId('QueuePolicy');

    if (process.env.CDKD_TEST_UPDATE === 'fail') {
      const failing = new iam.CfnRole(this, 'Failing', {
        assumeRolePolicyDocument: {
          Version: '2012-10-17',
          Statement: [
            { Effect: 'Allow', Principal: { Service: 'lambda.amazonaws.com' }, Action: 'sts:AssumeRole' },
          ],
        },
        permissionsBoundary: `arn:${cdk.Aws.PARTITION}:iam::${cdk.Aws.ACCOUNT_ID}:policy/cdkd-integ-rlcs-missing-boundary`,
      });
      failing.overrideLogicalId('Failing');
      failing.addDependency(policy);
    }
  }
}
