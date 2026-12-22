import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';

export class DynamodbGsiInsightsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const table = new dynamodb.Table(this, 'InsightsTable', {
      tableName: 'cdkd-gsi-insights-test-table',
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    table.addGlobalSecondaryIndex({
      indexName: 'giA',
      partitionKey: { name: 'apk', type: dynamodb.AttributeType.STRING },
    });
    table.addGlobalSecondaryIndex({
      indexName: 'giB',
      partitionKey: { name: 'bpk', type: dynamodb.AttributeType.STRING },
    });

    const cfnTable = table.node.defaultChild as dynamodb.CfnTable;
    if (process.env.CDKD_TEST_UPDATE === 'true') {
      cfnTable.addPropertyOverride('GlobalSecondaryIndexes.1.ContributorInsightsSpecification', {
        Enabled: true,
        Mode: 'THROTTLED_KEYS',
      });
    } else {
      cfnTable.addPropertyOverride('GlobalSecondaryIndexes.0.ContributorInsightsSpecification', {
        Enabled: true,
      });
    }
  }
}
