import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as s3n from 'aws-cdk-lib/aws-s3-notifications';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as sqs from 'aws-cdk-lib/aws-sqs';

export const sharedBucketName = (): string =>
  `cdkd-s3evt-shared-${cdk.Aws.ACCOUNT_ID}-${cdk.Aws.REGION}`;

// covers: AWS::Lambda::Permission
/** covers: Custom::S3BucketNotifications */
export class S3EventNotificationStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const table = new dynamodb.Table(this, 'Events', {
      tableName: 'cdkd-s3evt-events',
      partitionKey: { name: 'key', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const fn = new lambda.Function(this, 'Handler', {
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'index.handler',
      timeout: cdk.Duration.seconds(30),
      environment: { TABLE_NAME: table.tableName },
      code: lambda.Code.fromInline(
        [
          "const { DynamoDBClient, PutItemCommand } = require('@aws-sdk/client-dynamodb');",
          'const ddb = new DynamoDBClient({});',
          'exports.handler = async (event) => {',
          '  for (const rec of event.Records || []) {',
          '    const key = rec.s3.object.key;',
          '    await ddb.send(new PutItemCommand({',
          '      TableName: process.env.TABLE_NAME,',
          '      Item: { key: { S: key } },',
          '    }));',
          "    console.log('recorded', key);",
          '  }',
          '};',
        ].join('\n')
      ),
    });
    table.grantWriteData(fn);

    const bucket = new s3.Bucket(this, 'Bucket', {
      bucketName: `cdkd-s3evt-${cdk.Aws.ACCOUNT_ID}-${cdk.Aws.REGION}`,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });
    bucket.addEventNotification(s3.EventType.OBJECT_CREATED, new s3n.LambdaDestination(fn));

    // Declare no notification on this bucket here; only the consumer stack adds one. `versioned`
    // gives verify.sh a key to drift and revert.
    new s3.Bucket(this, 'SharedBucket', {
      bucketName: sharedBucketName(),
      versioned: true,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    new cdk.CfnOutput(this, 'BucketName', { value: bucket.bucketName });
    new cdk.CfnOutput(this, 'TableName', { value: table.tableName });
  }
}

/**
 * `second` reuses the same construct ids on purpose: both stacks' custom resources must share one
 * logical id but get different StackIds.
 */
export class S3EventNotificationConsumerStack extends cdk.Stack {
  constructor(
    scope: Construct,
    id: string,
    props?: cdk.StackProps & { readonly second?: boolean }
  ) {
    super(scope, id, props);

    const queue = new sqs.Queue(this, 'Queue', {
      queueName: props?.second ? 'cdkd-s3evt-consumer2-q' : 'cdkd-s3evt-consumer-q',
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    // S3 refuses two configurations whose events and key filters overlap, so the event types
    // differ.
    s3.Bucket.fromBucketName(this, 'Shared', sharedBucketName()).addEventNotification(
      props?.second ? s3.EventType.OBJECT_CREATED : s3.EventType.OBJECT_REMOVED,
      new s3n.SqsDestination(queue)
    );
  }
}
