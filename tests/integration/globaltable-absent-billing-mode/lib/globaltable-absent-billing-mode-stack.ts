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

    const table = (
      logicalId: string,
      tableName: string,
      opts: { billingMode?: string; minCapacity?: number; tag?: string }
    ): void => {
      const cfn = new dynamodb.CfnGlobalTable(this, logicalId, {
        tableName,
        attributeDefinitions: [{ attributeName: 'pk', attributeType: 'S' }],
        keySchema: [{ attributeName: 'pk', keyType: 'HASH' }],
        ...(opts.billingMode !== undefined && { billingMode: opts.billingMode }),
        ...(opts.minCapacity !== undefined && {
          writeProvisionedThroughputSettings: {
            writeCapacityAutoScalingSettings: {
              minCapacity: opts.minCapacity,
              maxCapacity: 6,
              targetTrackingScalingPolicyConfiguration: { targetValue: 70 },
            },
          },
        }),
        replicas: [
          {
            region: this.region,
            ...(opts.minCapacity !== undefined && {
              readProvisionedThroughputSettings: { readCapacityUnits: 7 },
            }),
            ...(opts.tag !== undefined && { tags: [{ key: 'cdkd-8877', value: opts.tag }] }),
          },
        ],
      });
      cfn.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    };

    table('ScaledTable', 'CdkdGtAbsentModeScaled8877', {
      minCapacity: on('min5') ? 5 : on('min4') ? 4 : 3,
      tag: on('tag') ? 'b' : 'a',
      ...(on('declare') && { billingMode: 'PROVISIONED' }),
    });
    table(
      'OnDemandTable',
      'CdkdGtAbsentModeOnDemand8877',
      on('remove-mode') ? { minCapacity: 3 } : { billingMode: 'PAY_PER_REQUEST' }
    );
    // allow-mode-gated-drop: this table is refused before CreateTable, so it never exists.
    if (on('bare')) table('BareTable', 'CdkdGtAbsentModeBare8877', {});
  }
}
