import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as sqs from 'aws-cdk-lib/aws-sqs';

/**
 * Fixture for issue #8469: `cdkd rollback --orphan <reader>` leaves the
 * reader at the failed deploy's configuration, and that configuration names a
 * resource the same failed deploy CREATED. The rollback keeps the created
 * resource (recorded, warned, exit 2) instead of deleting it from under the
 * reader.
 *
 * covers: AWS::SQS::Queue
 * covers: AWS::IAM::Role
 *
 *   - `Reader`: a queue. Baseline: no redrive policy.
 *   - `CDKD_TEST_UPDATE=fail`:
 *     - `Dlq`, a new queue (the created resource);
 *     - `Reader` updated in place onto it (`RedrivePolicy.deadLetterTargetArn`
 *       = Dlq's ARN, a `Fn::GetAtt`, so Reader's record depends on Dlq);
 *     - `Failing`, an IAM role whose permissions boundary names a managed
 *       policy that does not exist (`NoSuchEntity`), created after Reader's
 *       update, so the deploy fails once Reader is on Dlq.
 */
export class RollbackOrphanReaderKeepStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    cdk.Tags.of(this).add('cdkd:integ-fixture', 'rollback-orphan-reader-keep');

    const fail = process.env.CDKD_TEST_UPDATE === 'fail';

    let dlq: sqs.CfnQueue | undefined;
    if (fail) {
      dlq = new sqs.CfnQueue(this, 'Dlq', {});
      dlq.overrideLogicalId('Dlq');
      dlq.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    }

    const reader = new sqs.CfnQueue(this, 'Reader', {
      visibilityTimeout: 30,
      ...(dlq !== undefined && {
        redrivePolicy: { deadLetterTargetArn: dlq.attrArn, maxReceiveCount: 5 },
      }),
    });
    reader.overrideLogicalId('Reader');
    reader.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    if (fail) {
      const failing = new iam.CfnRole(this, 'Failing', {
        assumeRolePolicyDocument: {
          Version: '2012-10-17',
          Statement: [
            { Effect: 'Allow', Principal: { Service: 'lambda.amazonaws.com' }, Action: 'sts:AssumeRole' },
          ],
        },
        permissionsBoundary: `arn:${cdk.Aws.PARTITION}:iam::${cdk.Aws.ACCOUNT_ID}:policy/cdkd-integ-rork-missing-boundary`,
      });
      failing.overrideLogicalId('Failing');
      // Created after Reader moved onto Dlq.
      failing.addDependency(reader);
    }
  }
}
