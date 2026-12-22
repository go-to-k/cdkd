import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import { DynamoEventSource, SqsDlq } from 'aws-cdk-lib/aws-lambda-event-sources';
import { StartingPosition, FilterCriteria, FilterRule } from 'aws-cdk-lib/aws-lambda';

/**
 * The queue stays in both phases, so only the mapping's DestinationConfig changes.
 * covers: AWS::Lambda::EventSourceMapping
 * covers: AWS::DynamoDB::Table
 */
export class DynamodbStreamFilterStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const isUpdate = process.env.CDKD_TEST_UPDATE === 'true';

    const table = new dynamodb.Table(this, 'Table', {
      tableName: 'cdkd-ddb-stream-filter',
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
      stream: dynamodb.StreamViewType.NEW_AND_OLD_IMAGES,
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const fn = new lambda.Function(this, 'Consumer', {
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'index.handler',
      code: lambda.Code.fromInline(
        `exports.handler = async () => ({ batchItemFailures: [] });`,
      ),
    });

    const dlq = new sqs.Queue(this, 'Dlq', {
      queueName: 'cdkd-ddb-stream-filter-dlq',
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    fn.addEventSource(
      new DynamoEventSource(table, {
        ...(isUpdate ? {} : { onFailure: new SqsDlq(dlq) }),
        startingPosition: StartingPosition.LATEST,
        batchSize: 10,
        bisectBatchOnError: true,
        retryAttempts: 2,
        reportBatchItemFailures: true,
        filters: [
          FilterCriteria.filter({
            eventName: FilterRule.isEqual('INSERT'),
          }),
        ],
      }),
    );

    new cdk.CfnOutput(this, 'TableName', { value: table.tableName });
    new cdk.CfnOutput(this, 'FunctionName', { value: fn.functionName });
    new cdk.CfnOutput(this, 'DlqArn', { value: dlq.queueArn });
  }
}
