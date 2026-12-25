import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ddb from 'aws-cdk-lib/aws-dynamodb';

/**
 * The replica declares only its region on purpose: the test needs read-back members the template
 * never declared. The second table declares the index members.
 * covers: AWS::DynamoDB::GlobalTable
 */
export class GlobalTableTemplateBaselineDriftStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const table = new ddb.CfnGlobalTable(this, 'BaselineTable', {
      tableName: `${this.stackName}-table`,
      billingMode: 'PAY_PER_REQUEST',
      attributeDefinitions: [{ attributeName: 'pk', attributeType: 'S' }],
      keySchema: [{ attributeName: 'pk', keyType: 'HASH' }],
      sseSpecification: { sseEnabled: true, sseType: 'KMS' },
      replicas: [{ region: this.region }],
    });
    table.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    const key = (attributeName: string, keyType: string) => ({ attributeName, keyType });
    const indexed = new ddb.CfnGlobalTable(this, 'IndexedTable', {
      tableName: `${this.stackName}-indexed`,
      billingMode: 'PAY_PER_REQUEST',
      attributeDefinitions: ['pk', 'sk', 'l', 'g'].map((attributeName) => ({
        attributeName,
        attributeType: 'S',
      })),
      keySchema: [key('pk', 'HASH'), key('sk', 'RANGE')],
      localSecondaryIndexes: ['byL', 'byGRange'].map((indexName, i) => ({
        indexName,
        keySchema: [key('pk', 'HASH'), key(i === 0 ? 'l' : 'g', 'RANGE')],
        projection: { projectionType: 'KEYS_ONLY' },
      })),
      globalSecondaryIndexes: [
        {
          indexName: 'byG',
          keySchema: [key('g', 'HASH')],
          projection: { projectionType: 'ALL' },
        },
      ],
      replicas: [
        {
          region: this.region,
          globalSecondaryIndexes: [
            { indexName: 'byG', contributorInsightsSpecification: { enabled: true } },
          ],
        },
      ],
    });
    indexed.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    new cdk.CfnOutput(this, 'TableName', { value: table.ref });
  }
}
