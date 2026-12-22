import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as lambdaEventSources from 'aws-cdk-lib/aws-lambda-event-sources';

/** covers: AWS::Lambda::EventSourceMapping */
export class DynamodbStreamsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const isUpdate = process.env.CDKD_TEST_UPDATE === 'true';

    // AWS bills each warm-throughput raise, so keep 6/6: just above the 5/5 default, enough to
    // detect a drop.
    const table = new dynamodb.Table(this, 'EventsTable', {
      partitionKey: {
        name: 'id',
        type: dynamodb.AttributeType.STRING,
      },
      billingMode: dynamodb.BillingMode.PROVISIONED,
      readCapacity: 5,
      writeCapacity: 5,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      ...(isUpdate ? { stream: dynamodb.StreamViewType.NEW_AND_OLD_IMAGES } : {}),
      pointInTimeRecoverySpecification: {
        pointInTimeRecoveryEnabled: true,
      },
      timeToLiveAttribute: 'expiresAt',
      warmThroughput: {
        readUnitsPerSecond: 6,
        writeUnitsPerSecond: 6,
      },
    });

    const readScaling = table.autoScaleReadCapacity({
      minCapacity: 5,
      maxCapacity: 20,
    });
    readScaling.scaleOnUtilization({
      targetUtilizationPercent: 70,
    });

    const writeScaling = table.autoScaleWriteCapacity({
      minCapacity: 5,
      maxCapacity: 20,
    });
    writeScaling.scaleOnUtilization({
      targetUtilizationPercent: 70,
    });

    new cdk.CfnOutput(this, 'TableName', {
      value: table.tableName,
      description: 'DynamoDB table name',
    });

    new cdk.CfnOutput(this, 'TableArn', {
      value: table.tableArn,
      description: 'DynamoDB table ARN',
    });

    if (!isUpdate) {
      return;
    }

    const fn = new lambda.Function(this, 'StreamProcessor', {
      runtime: lambda.Runtime.PYTHON_3_12,
      handler: 'index.handler',
      code: lambda.Code.fromInline(`
import json

def handler(event, context):
    for record in event.get('Records', []):
        event_name = record.get('eventName', 'UNKNOWN')
        dynamodb_record = record.get('dynamodb', {})
        keys = dynamodb_record.get('Keys', {})
        print(f"Event: {event_name}, Keys: {json.dumps(keys)}")

        if event_name == 'INSERT':
            new_image = dynamodb_record.get('NewImage', {})
            print(f"New item: {json.dumps(new_image)}")
        elif event_name == 'MODIFY':
            old_image = dynamodb_record.get('OldImage', {})
            new_image = dynamodb_record.get('NewImage', {})
            print(f"Old: {json.dumps(old_image)}")
            print(f"New: {json.dumps(new_image)}")
        elif event_name == 'REMOVE':
            old_image = dynamodb_record.get('OldImage', {})
            print(f"Deleted item: {json.dumps(old_image)}")

    return {
        'statusCode': 200,
        'body': json.dumps({'processed': len(event.get('Records', []))})
    }
`),
      timeout: cdk.Duration.seconds(30),
      environment: {
        TABLE_NAME: table.tableName,
      },
    });

    // AWS persists the ESM's KmsKeyArn only when FilterCriteria exist, and the Lambda service
    // needs a grant on the key.
    const esmKey = new kms.Key(this, 'EsmFilterKey', {
      description: 'Encrypts the EventSourceMapping filter criteria (cdkd #609 integ)',
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      pendingWindow: cdk.Duration.days(7),
    });
    esmKey.grantEncryptDecrypt(new iam.ServicePrincipal('lambda.amazonaws.com'));

    fn.addEventSource(
      new lambdaEventSources.DynamoEventSource(table, {
        startingPosition: lambda.StartingPosition.TRIM_HORIZON,
        batchSize: 10,
        retryAttempts: 3,
        filters: [
          lambda.FilterCriteria.filter({ eventName: lambda.FilterRule.isEqual('INSERT') }),
        ],
      })
    );

    const esms = fn.node.findAll().filter((c) => c instanceof lambda.CfnEventSourceMapping);
    if (esms.length !== 1) {
      throw new Error(
        `Expected exactly one CfnEventSourceMapping in the StreamProcessor subtree, found ${esms.length}`
      );
    }
    const esmL1 = esms[0] as lambda.CfnEventSourceMapping;
    esmL1.addPropertyOverride('KmsKeyArn', esmKey.keyArn);
    esmL1.addPropertyOverride('MetricsConfig', { Metrics: ['EventCount'] });

    new cdk.CfnOutput(this, 'StreamArn', {
      value: table.tableStreamArn!,
      description: 'DynamoDB stream ARN (resolved via Fn::GetAtt after update-time enable)',
    });

    new cdk.CfnOutput(this, 'FunctionName', {
      value: fn.functionName,
      description: 'Stream processor Lambda function name',
    });

    new cdk.CfnOutput(this, 'EsmFilterKeyArn', {
      value: esmKey.keyArn,
      description: 'KMS key ARN used by the EventSourceMapping for filter-criteria encryption',
    });
  }
}
