import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';

/** covers: AWS::DynamoDB::GlobalTable */
export class DynamodbGlobalTableUnsettledIndexInsightsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const mode = process.env.CDKD_TEST_UPDATE ?? '';
    const tags: { key: string; value: string }[] = [{ key: 'fixture', value: 'unsettled-index-insights' }];
    if (mode === 'badtag') {
      tags.push({ key: 'bad', value: 'x'.repeat(300) });
    } else if (mode === 'fixed') {
      tags.push({ key: 'step', value: 'fixed' });
    }

    const table = new dynamodb.TableV2(this, 'Table', {
      tableName: 'cdkd-gt-unsettled-idx-test',
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
      globalSecondaryIndexes: [
        { indexName: 'byG', partitionKey: { name: 'g', type: dynamodb.AttributeType.STRING } },
      ],
      contributorInsights: true,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      tags,
    });

    new cdk.CfnOutput(this, 'TableName', { value: table.tableName });
  }
}
