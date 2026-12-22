import * as cdk from 'aws-cdk-lib';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as sources from 'aws-cdk-lib/aws-lambda-event-sources';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as destinations from 'aws-cdk-lib/aws-lambda-destinations';
import * as path from 'node:path';
import type { Construct } from 'constructs';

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

    // Must share the role and be renamed by v2: its replacement reversal reads the default policy,
    // which must still revert first.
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
