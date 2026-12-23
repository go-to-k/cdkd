import * as cdk from 'aws-cdk-lib';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import type { Construct } from 'constructs';

/**
 * `BillingMode` is left out on purpose: CloudFormation makes such a table PROVISIONED.
 *
 * covers: AWS::DynamoDB::GlobalTable
 */
export class GlobalTableAbsentBillingModeStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const modes = (process.env.CDKD_TEST_UPDATE ?? '').split(',');
    const on = (mode: string): boolean => modes.includes(mode);

    // Named from the stack and region, so a cleanup matches only this fixture's own tables.
    const nameOf = (table: string): string => `${this.stackName}-${table}-${this.region}`;
    const table = (
      logicalId: string,
      tableName: string,
      opts: { billingMode?: string; minCapacity?: number;
        maxCapacity?: number; seedCapacity?: number; tag?: string; index?: boolean; replica?: string; replicaIndexRead?: number }
    ): void => {
      const write = opts.minCapacity !== undefined && {
        writeProvisionedThroughputSettings: {
          writeCapacityAutoScalingSettings: {
            minCapacity: opts.minCapacity,
            maxCapacity: opts.maxCapacity ?? 6,
            ...(opts.seedCapacity !== undefined && { seedCapacity: opts.seedCapacity }),
            targetTrackingScalingPolicyConfiguration: { targetValue: 70 },
          },
        },
      };
      const indexReadOf = (readCapacityUnits: number) =>
        opts.index === true && {
          globalSecondaryIndexes: [
            { indexName: 'gsi', readProvisionedThroughputSettings: { readCapacityUnits } },
          ],
        };
      const indexRead = indexReadOf(5);
      const cfn = new dynamodb.CfnGlobalTable(this, logicalId, {
        tableName,
        attributeDefinitions: [
          { attributeName: 'pk', attributeType: 'S' },
          ...(indexRead ? [{ attributeName: 'gpk', attributeType: 'S' }] : []),
        ],
        keySchema: [{ attributeName: 'pk', keyType: 'HASH' }],
        ...(opts.billingMode !== undefined && { billingMode: opts.billingMode }),
        ...write,
        ...(indexRead && {
          globalSecondaryIndexes: [
            {
              indexName: 'gsi',
              keySchema: [{ attributeName: 'gpk', keyType: 'HASH' }],
              projection: { projectionType: 'ALL' },
              ...write,
            },
          ],
        }),
        replicas: [
          {
            region: this.region,
            ...(opts.minCapacity !== undefined && {
              readProvisionedThroughputSettings: { readCapacityUnits: 7 },
            }),
            ...indexRead,
            ...(opts.tag !== undefined && { tags: [{ key: 'cdkd-8877', value: opts.tag }] }),
          },
          ...(opts.replica !== undefined
            ? [
                {
                  region: opts.replica,
                  readProvisionedThroughputSettings: { readCapacityUnits: 9 },
                  ...indexReadOf(opts.replicaIndexRead ?? 5),
                },
              ]
            : []),
        ],
      });
      cfn.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    };

    table('ScaledTable', nameOf('Scaled'), {
      minCapacity: on('min5') ? 5 : on('min4') ? 4 : 3,
      tag: on('tag') ? 'b' : 'a',
      ...(on('declare') && { billingMode: 'PROVISIONED' }),
    });
    table(
      'OnDemandTable',
      nameOf('OnDemand'),
      // CloudFormation refuses this switch without a seed.
      on('remove-mode') ? { minCapacity: 3, seedCapacity: 4 } : { billingMode: 'PAY_PER_REQUEST' }
    );
    // allow-mode-gated-drop: only the last phase adds this table, and destroy runs with its mode.
    if (on('replicated')) {
      table('ReplicatedTable', nameOf('Replicated'), {
        billingMode: on('switch') ? 'PROVISIONED' : 'PAY_PER_REQUEST',
        minCapacity: 3,
        seedCapacity: 4,
        ...(on('max8') && { maxCapacity: 8 }),
        index: !on('no-index'),
        ...(on('index-read6') && { replicaIndexRead: 6 }),
        ...(!on('one-region') && { replica: process.env.CDKD_TEST_REPLICA_REGION ?? 'us-west-2' }),
      });
    }
    // allow-mode-gated-drop: this table is refused before CreateTable, so it never exists.
    if (on('bare')) table('BareTable', nameOf('Bare'), {});
  }
}
