import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';

/** covers: AWS::DynamoDB::GlobalTable */
export class DynamodbGlobalTableUnsettledReplicaCapacityStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const replicaRegion = process.env.REPLICA_REGION ?? 'us-west-2';
    const mode = process.env.CDKD_TEST_UPDATE ?? '';
    const tags: { key: string; value: string }[] = [{ key: 'fixture', value: 'unsettled-replica-capacity' }];
    if (mode === 'badtag') {
      tags.push({ key: 'bad', value: 'x'.repeat(300) });
    } else if (mode === 'fixed') {
      tags.push({ key: 'step', value: 'fixed' });
    }

    const table = new dynamodb.TableV2(this, 'Table', {
      tableName: 'cdkd-gt-unsettled-cap-test',
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
      billing: dynamodb.Billing.provisioned({
        readCapacity: dynamodb.Capacity.fixed(1),
        writeCapacity: dynamodb.Capacity.autoscaled({ maxCapacity: 2 }),
      }),
      globalSecondaryIndexes: [
        {
          indexName: 'byG',
          partitionKey: { name: 'g', type: dynamodb.AttributeType.STRING },
          readCapacity: dynamodb.Capacity.fixed(1),
          writeCapacity: dynamodb.Capacity.autoscaled({ maxCapacity: 2 }),
        },
      ],
      replicas: [
        {
          region: replicaRegion,
          readCapacity: dynamodb.Capacity.fixed(2),
          globalSecondaryIndexOptions: { byG: { readCapacity: dynamodb.Capacity.fixed(2) } },
        },
      ],
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      tags,
    });

    new cdk.CfnOutput(this, 'TableName', { value: table.tableName });
  }
}
