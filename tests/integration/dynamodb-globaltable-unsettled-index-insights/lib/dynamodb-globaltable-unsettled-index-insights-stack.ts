import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';

/**
 * Integ probe for go-to-k/cdkd#7453: a single-region `TableV2` with a global
 * secondary index and `contributorInsights: true` renders
 * `Replicas[].GlobalSecondaryIndexes[].ContributorInsightsSpecification`. A
 * failed update leaves `Replicas` unsettled; the next successful deploy must
 * settle it and the deploy after that must plan no change.
 *
 * covers: AWS::DynamoDB::GlobalTable
 *
 * `CDKD_TEST_UPDATE`:
 *   - unset:    baseline (tag `fixture`).
 *   - `badtag`: adds a tag DynamoDB's TagResource rejects (value of 300
 *               chars, the limit is 256), so the update fails after the
 *               table call and `Replicas` stays unsettled.
 *   - `fixed`:  baseline plus a valid extra tag `step=fixed`.
 */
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
