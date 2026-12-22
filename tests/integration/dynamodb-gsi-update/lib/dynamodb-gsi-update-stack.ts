import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';

/** The fixed TableName lets verify.sh prove the table was updated in place, not replaced. */
export class DynamodbGsiUpdateStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const table = new dynamodb.Table(this, 'GsiTable', {
      tableName: 'cdkd-gsi-update-test-table',
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    if (process.env.CDKD_TEST_UPDATE === 'true') {
      table.addGlobalSecondaryIndex({
        indexName: 'gsi1',
        partitionKey: { name: 'gsipk', type: dynamodb.AttributeType.STRING },
      });
      // Keep a DECREASE below AWS's 12000/4000 floor (drives the skip), and only one member
      // (verify.sh checks the readback emits just that one).
      (table.node.defaultChild as dynamodb.CfnTable).addPropertyOverride('WarmThroughput', {
        ReadUnitsPerSecond: 6000,
      });
      // Keep 12001/4000: the smallest raise above AWS's default floor, so only this declaration
      // can produce it. Incurs a small billed pre-warming.
      (table.node.defaultChild as dynamodb.CfnTable).addPropertyOverride(
        'GlobalSecondaryIndexes.0.WarmThroughput',
        { ReadUnitsPerSecond: 12001, WriteUnitsPerSecond: 4000 }
      );
      (table.node.defaultChild as dynamodb.CfnTable).addPropertyOverride(
        'GlobalSecondaryIndexes.0.ContributorInsightsSpecification',
        { Enabled: true }
      );
    }
  }
}
