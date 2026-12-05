import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as sqs from 'aws-cdk-lib/aws-sqs';

/**
 * Fixture for issue #7747: a reader whose previous configuration names a copy
 * of its producer that was lost before the deploy. `cdkd rollback` sends the
 * reader's revert, AWS refuses it for good (`QueueDoesNotExist`), and the
 * rollback settles it as unrecoverable: the reader stays as the deploy left it,
 * the queue the deploy created for it is kept and recorded, the warning names
 * `cdkd deploy`, and the journal goes, instead of failing the same way on
 * every re-run.
 *
 * covers: AWS::SQS::Queue
 * covers: AWS::SQS::QueuePolicy
 *
 *   - `Queue` (no fixed name: a re-create gets a new URL) and `QueuePolicy`,
 *     which names the queue's URL (the reader; SQS writes the policy with
 *     SetQueueAttributes on that URL, refused for a queue that does not exist).
 *   - `CDKD_TEST_UPDATE=fail`: adds an IAM role whose permissions boundary
 *     names a managed policy that does not exist (`NoSuchEntity`), created
 *     after the policy, so the deploy fails once the policy was moved.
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
      // Created after the policy moved onto the new queue.
      failing.addDependency(policy);
    }
  }
}
