import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';

export class DynamodbVectorIndexStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const table = new dynamodb.Table(this, 'VectorTable', {
      tableName: 'cdkd-vector-index-test-table',
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    table.addGlobalSecondaryIndex({
      indexName: 'warmGsi',
      partitionKey: { name: 'tenant', type: dynamodb.AttributeType.STRING },
    });

    const cfnTable = table.node.defaultChild as dynamodb.CfnTable;
    cfnTable.addPropertyOverride('AttributeDefinitions', [
      { AttributeName: 'pk', AttributeType: 'S' },
      { AttributeName: 'tenant', AttributeType: 'S' },
    ]);
    const searchSchema = [{ AttributeName: 'tenant', SearchSchemaElementType: 'HASH' }];
    cfnTable.addPropertyOverride(
      'VectorIndexes',
      process.env.CDKD_TEST_UPDATE === 'true'
        ? [
            {
              IndexName: process.env.CDKD_TEST_VECTOR_MALFORMED === 'true' ? 7 : 'vec2',
              VectorAttribute: { AttributeName: 'embedding' },
              Dimensions: 4,
              DistanceFunction: 'EUCLIDEAN',
              Projection: { ProjectionType: 'INCLUDE', NonKeyAttributes: ['title'] },
              SearchSchema: searchSchema,
            },
          ]
        : [
            {
              IndexName: 'vec1',
              VectorAttribute: { AttributeName: 'embedding' },
              Dimensions: 3,
              DistanceFunction: 'COSINE',
              Projection: { ProjectionType: 'KEYS_ONLY' },
              SearchSchema: searchSchema,
            },
          ]
    );
    if (process.env.CDKD_TEST_WARM_RAISE === 'true') {
      const raised = { ReadUnitsPerSecond: 14000, WriteUnitsPerSecond: 6000 };
      cfnTable.addPropertyOverride('WarmThroughput', raised);
      cfnTable.addPropertyOverride('GlobalSecondaryIndexes.0.WarmThroughput', raised);
    }
  }
}
