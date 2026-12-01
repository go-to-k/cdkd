import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';

/**
 * Integ probe for go-to-k/cdkd#7460: a PROVISIONED `TableV2` with a GSI and a
 * cross-region replica that overrides the read capacity of the table and of
 * the index. A failed update leaves `Replicas` unsettled; every later deploy
 * used to fail (and so did its rollback) with "The provisioned throughput for
 * the index byG will not change". The next successful deploys must settle it
 * and the deploy after that must plan no change. go-to-k/cdkd#7462: `cdkd
 * drift` must report a capacity changed out of band on the same table.
 *
 * covers: AWS::DynamoDB::GlobalTable
 *
 * The replica region is passed in by the verify script (`REPLICA_REGION`).
 *
 * `CDKD_TEST_UPDATE`:
 *   - unset:    baseline (tag `fixture`).
 *   - `badtag`: adds a tag DynamoDB's TagResource rejects (value of 300
 *               chars, the limit is 256), so the update fails after the
 *               table call and `Replicas` stays unsettled.
 *   - `fixed`:  baseline plus a valid extra tag `step=fixed`.
 */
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
