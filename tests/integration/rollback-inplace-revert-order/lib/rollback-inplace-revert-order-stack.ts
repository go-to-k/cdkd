import * as cdk from 'aws-cdk-lib';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as sources from 'aws-cdk-lib/aws-lambda-event-sources';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as destinations from 'aws-cdk-lib/aws-lambda-destinations';
import * as path from 'node:path';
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
 *
 * go-to-k/cdkd#7535: a second function names a layer whose content v2 changes
 * (a replacement) and sends failed async invocations to an SQS queue (v1) or an
 * SNS topic (v2). Its revert must leave the new layer before the layer's
 * reversal deletes it, which kept #7377's move from running: its role policy
 * reverted last, and the event invoke config's SQS destination was refused.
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

    const layer = new lambda.LayerVersion(this, 'Layer', {
      code: lambda.Code.fromAsset(
        path.join(import.meta.dirname, '..', fail ? 'layer-v2' : 'layer-v1')
      ),
      compatibleRuntimes: [lambda.Runtime.NODEJS_22_X],
    });
    const asyncQueue = new sqs.Queue(this, 'AsyncFailureQueue');
    const asyncTopic = new sns.Topic(this, 'AsyncFailureTopic');
    const asyncFn = new lambda.Function(this, 'AsyncFn', {
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: 'index.handler',
      code: lambda.Code.fromInline('exports.handler = async () => ({});'),
      layers: [layer],
      retryAttempts: fail ? 0 : 2,
      onFailure: fail
        ? new destinations.SnsDestination(asyncTopic)
        : new destinations.SqsDestination(asyncQueue),
    });

    // Review of #7535: a sibling sharing the role (so it depends on the same
    // default policy) and renamed by v2, a replacement whose reversal reads the
    // policy: the policy can neither pass it nor let the first function go
    // after the layer, yet must still revert first.
    new lambda.Function(this, 'SharedRoleFn', {
      functionName: `${this.stackName}-shared-${fail ? 'b' : 'a'}`,
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: 'index.handler',
      code: lambda.Code.fromInline('exports.handler = async () => ({});'),
      role: asyncFn.role,
    });

    new cdk.CfnOutput(this, 'FunctionName', { value: fn.functionName });
    new cdk.CfnOutput(this, 'AsyncFunctionName', { value: asyncFn.functionName });
    new cdk.CfnOutput(this, 'AsyncQueueArn', { value: asyncQueue.queueArn });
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
