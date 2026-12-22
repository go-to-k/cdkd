import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as sqs from 'aws-cdk-lib/aws-sqs';

/**
 * covers: AWS::SQS::Queue
 * covers: AWS::IAM::Role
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
      failing.addDependency(reader);
    }
  }
}
