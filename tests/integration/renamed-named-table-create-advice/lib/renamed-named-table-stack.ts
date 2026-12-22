import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ddb from 'aws-cdk-lib/aws-dynamodb';

/** covers: AWS::DynamoDB::Table */
export class RenamedNamedTableStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const renamed = process.env.CDKD_TEST_RENAME === '1';
    new ddb.Table(this, renamed ? 'TableB' : 'TableA', {
      tableName: 'cdkd-renamed-named-table',
      partitionKey: { name: 'pk', type: ddb.AttributeType.STRING },
      billingMode: ddb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
  }
}
