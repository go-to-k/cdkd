import * as cdk from 'aws-cdk-lib';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as sources from 'aws-cdk-lib/aws-lambda-event-sources';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';

/**
 * go-to-k/cdkd#7377: a rollback reverts an in-place update after the in-place
 * reverts of what its old record depends on, through unchanged records.
 *
 * v1 (default): a DynamoDB stream mapping with an OnFailure SQS destination,
 * an `eventName: INSERT` filter, bisect and 2 retries. CDK grants the function
 * role `sqs:SendMessage` on the destination through its default policy, and
 * the function depends on that policy.
 *
 * v2 (`ROLLBACK_ORDER_FAIL=true`): the mapping without those settings, so the
 * policy drops the SQS statement and then the mapping updates, plus an
 * `AWS::SQS::Queue` with an out-of-range `MessageRetentionPeriod` (valid range
 * [60, 1209600]) that depends on everything else and fails last. The rollback
 * must restore the policy before the mapping: restored first, the mapping's
 * destination is refused while the role cannot send to it.
 */
export class RollbackInPlaceRevertOrderStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const fail = process.env.ROLLBACK_ORDER_FAIL === 'true';

    const table = new dynamodb.Table(this, 'Table', {
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
      stream: dynamodb.StreamViewType.NEW_AND_OLD_IMAGES,
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    const dlq = new sqs.Queue(this, 'Dlq');
    const fn = new lambda.Function(this, 'Fn', {
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: 'index.handler',
      code: lambda.Code.fromInline('exports.handler = async () => ({});'),
    });
    fn.addEventSource(
      new sources.DynamoEventSource(
        table,
        fail
          ? { startingPosition: lambda.StartingPosition.LATEST, batchSize: 50 }
          : {
              startingPosition: lambda.StartingPosition.LATEST,
              batchSize: 50,
              onFailure: new sources.SqsDlq(dlq),
              bisectBatchOnError: true,
              retryAttempts: 2,
              filters: [
                lambda.FilterCriteria.filter({ eventName: lambda.FilterRule.isEqual('INSERT') }),
              ],
            }
      )
    );

    new cdk.CfnOutput(this, 'FunctionName', { value: fn.functionName });
    new cdk.CfnOutput(this, 'DlqArn', { value: dlq.queueArn });

    if (fail) {
      const others = [...this.node.children];
      // L1, so CDK does not reject the out-of-range value at synth.
      const failing = new sqs.CfnQueue(this, 'FailingQueue', {
        queueName: 'CdkdRollbackInPlaceRevertOrder-failing',
        messageRetentionPeriod: 10,
      });
      for (const other of others) failing.node.addDependency(other);
    }
  }
}
