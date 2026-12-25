import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ddb from 'aws-cdk-lib/aws-dynamodb';

/**
 * The replica declares only its region on purpose: the test needs read-back members the template
 * never declared. The second table declares the index members, the third the read limits of a replica
 * in another Region. There its `byH` names nothing but itself, as CDK's TableV2 renders it.
 * `LIMIT_STEP` 1 changes the deploy Region's limits alone, 2 drops the other replica's index limit.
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

    const readLimit = (maxReadRequestUnits: number) => ({
      readOnDemandThroughputSettings: { maxReadRequestUnits },
    });
    const step = Number(process.env.LIMIT_STEP ?? '0');
    const limited = new ddb.CfnGlobalTable(this, 'LimitedTable', {
      tableName: `${this.stackName}-limited`,
      billingMode: 'PAY_PER_REQUEST',
      attributeDefinitions: ['pk', 'g'].map((attributeName) => ({
        attributeName,
        attributeType: 'S',
      })),
      keySchema: [key('pk', 'HASH')],
      streamSpecification: { streamViewType: 'NEW_AND_OLD_IMAGES' },
      globalSecondaryIndexes: ['byG', 'byH'].map((indexName) => ({
        indexName,
        keySchema: [key('g', 'HASH')],
        projection: { projectionType: 'ALL' },
      })),
      replicas: [
        {
          region: this.region,
          ...readLimit(step > 0 ? 55 : 50),
          globalSecondaryIndexes: [
            { indexName: 'byG', ...readLimit(step > 0 ? 45 : 40) },
            { indexName: 'byH', ...readLimit(step > 0 ? 35 : 30) },
          ],
        },
        {
          region: process.env.REPLICA_REGION ?? 'us-west-2',
          ...readLimit(20),
          globalSecondaryIndexes: [
            { indexName: 'byG', ...(step < 2 && readLimit(40)) },
            { indexName: 'byH' },
          ],
        },
      ],
    });
    limited.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    new cdk.CfnOutput(this, 'TableName', { value: table.ref });
  }
}
