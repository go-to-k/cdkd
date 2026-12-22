import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as lambdaEventSources from 'aws-cdk-lib/aws-lambda-event-sources';

export class DynamodbTtlAttrChangeStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const ttlAttribute = process.env.CDKD_TEST_UPDATE === 'true' ? 'ttlB' : 'ttlA';

    const disableTtl = process.env.CDKD_TEST_TTL === 'disable';

    const table = new dynamodb.Table(this, 'TtlTable', {
      tableName: 'cdkd-ttl-attr-change-test',
      partitionKey: {
        name: 'id',
        type: dynamodb.AttributeType.STRING,
      },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      timeToLiveAttribute: disableTtl ? undefined : ttlAttribute,
      stream:
        process.env.CDKD_TEST_UPDATE === 'true'
          ? dynamodb.StreamViewType.NEW_AND_OLD_IMAGES
          : dynamodb.StreamViewType.NEW_IMAGE,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const consumer = new lambda.Function(this, 'StreamConsumer', {
      functionName: 'cdkd-ttl-attr-change-stream-consumer',
      runtime: lambda.Runtime.PYTHON_3_12,
      handler: 'index.handler',
      code: lambda.Code.fromInline('def handler(event, context):\n    return None\n'),
    });
    consumer.addEventSource(
      new lambdaEventSources.DynamoEventSource(table, {
        startingPosition: lambda.StartingPosition.LATEST,
        batchSize: 1,
      })
    );

    if (disableTtl) {
      // The L2 always pairs Enabled with AttributeName; the escape hatch writes the name-less
      // disable.
      (table.node.defaultChild as dynamodb.CfnTable).addPropertyOverride(
        'TimeToLiveSpecification',
        { Enabled: false }
      );
    }
  }
}
