import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ddb from 'aws-cdk-lib/aws-dynamodb';

/** covers: AWS::DynamoDB::Table */
export class DynamodbSseStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const table = new ddb.Table(this, 'Table', {
      tableName: 'cdkd-dynamodb-sse-table',
      partitionKey: { name: 'pk', type: ddb.AttributeType.STRING },
      billingMode: ddb.BillingMode.PAY_PER_REQUEST,
      encryption: ddb.TableEncryption.AWS_MANAGED,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    if ((process.env.CDKD_TEST_UPDATE ?? '').split(',').includes('untyped-key')) {
      (table.node.defaultChild as ddb.CfnTable).addPropertyOverride(
        'SSESpecification.KMSMasterKeyId',
        'alias/aws/dynamodb'
      );
    }
  }
}
