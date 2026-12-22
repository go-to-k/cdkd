import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { DynamoEventSource } from 'aws-cdk-lib/aws-lambda-event-sources';

export const STREAM_MEMBERS_TABLE_NAME = 'cdkd-stream-members-test-table';
export const STREAM_TAG = { Key: 'cdkd-stream-owner', Value: 'integ-3458' };
export const STREAM_CONSUMER_NAME = 'cdkd-stream-members-consumer';

/**
 * CDKD_TEST_UPDATE tokens accumulate across phases; none may be `true`, which the sibling stack
 * reads.
 */
export class DynamodbStreamMembersStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const tokens = new Set((process.env.CDKD_TEST_UPDATE ?? '').split(','));
    const table = new dynamodb.Table(this, 'MembersTable', {
      tableName: STREAM_MEMBERS_TABLE_NAME,
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      stream: tokens.has('viewtype')
        ? dynamodb.StreamViewType.KEYS_ONLY
        : dynamodb.StreamViewType.NEW_IMAGE,
    });

    const consumer = new lambda.Function(this, 'Consumer', {
      functionName: STREAM_CONSUMER_NAME,
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: 'index.handler',
      code: lambda.Code.fromInline('exports.handler = async () => ({});'),
    });
    consumer.addEventSource(
      new DynamoEventSource(table, { startingPosition: lambda.StartingPosition.LATEST, batchSize: 1 })
    );

    if (tokens.has('removed')) return;
    const cfnTable = table.node.defaultChild as dynamodb.CfnTable;
    cfnTable.addPropertyOverride('StreamSpecification.ResourcePolicy', {
      PolicyDocument: {
        Version: '2012-10-17',
        Statement: [
          {
            Sid: 'CdkdIntegStreamRead',
            Effect: 'Allow',
            Principal: { AWS: `arn:aws:iam::${this.account}:root` },
            Action: 'dynamodb:DescribeStream',
            // The stream arn does not exist until the table does, so the statement cannot name it.
            Resource: '*',
          },
        ],
      },
    });
    cfnTable.addPropertyOverride('StreamSpecification.Tags', [STREAM_TAG]);
  }
}
