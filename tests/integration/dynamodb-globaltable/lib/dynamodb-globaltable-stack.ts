import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ddb from 'aws-cdk-lib/aws-dynamodb';
import * as sqs from 'aws-cdk-lib/aws-sqs';

export class DynamoDBGlobalTableStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: cdk.StackProps) {
    super(scope, id, props);

    const updateMode = (process.env.CDKD_TEST_UPDATE ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0);

    const useAutoScaling = updateMode.includes('autoscaling');
    const useProvisioned = useAutoScaling || updateMode.includes('billing-provisioned');

    const deployRegion = props.env?.region ?? 'us-east-1';
    const wantsCrossRegion = updateMode.includes('cross-region');

    const tableProps: ddb.TablePropsV2 = {
      partitionKey: { name: 'sessionId', type: ddb.AttributeType.STRING },
      sortKey: { name: 'timestamp', type: ddb.AttributeType.STRING },
      billing: useProvisioned
        ? ddb.Billing.provisioned({
            readCapacity: useAutoScaling
              ? ddb.Capacity.autoscaled({
                  minCapacity: 5,
                  maxCapacity: 50,
                  targetUtilizationPercent: 70,
                })
              : ddb.Capacity.fixed(5),
            // TableV2 rejects Capacity.fixed() for writeCapacity; it must be autoscaled.
            writeCapacity: ddb.Capacity.autoscaled({
              minCapacity: 5,
              maxCapacity: 100,
              targetUtilizationPercent: 70,
            }),
          })
        : ddb.Billing.onDemand(),
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      ...(updateMode.includes('ttl') && { timeToLiveAttribute: 'expiresAt' }),
      ...(updateMode.includes('deletion-protection') && { deletionProtection: true }),
      // allow-mode-gated-drop: step 12d removes this replica on purpose — the
      // add-then-remove round-trip IS the test (verify.sh asserts the eu-west-1
      // replica reaches ACTIVE, then that it is gone). The removal is safe here
      // because it runs inside the opt-in CDKD_INTEG_MULTI_REGION block and is
      // the last thing that touches this replica.
      ...(wantsCrossRegion && {
        // MinCapacity is what reaches the replica; 7 differs from the source's 5 so an inherited
        // value cannot pass.
        replicas: [
          {
            region: 'eu-west-1',
            readCapacity: ddb.Capacity.autoscaled({
              minCapacity: 7,
              maxCapacity: 70,
              targetUtilizationPercent: 70,
            }),
            // AWS refuses to remove a deletion-protected replica, so unprotect it before the step
            // that removes it.
            ...(updateMode.includes('replica-unprotected') && { deletionProtection: false }),
          },
        ],
      }),
    };

    const historyTable = new ddb.TableV2(this, 'HistoryTable', tableProps);

    // TableV2 renders the deploy-region replica last, hence the index.
    if (updateMode.includes('disassociation-probe')) {
      (historyTable.node.defaultChild as cdk.CfnResource).addPropertyOverride(
        `Replicas.${wantsCrossRegion ? 1 : 0}.DisassociationProtectionEnabled`,
        false
      );
    }

    if (updateMode.includes('tags')) {
      cdk.Tags.of(historyTable).add('UpdateTest', 'true');
    }

    new cdk.CfnOutput(this, 'TableName', {
      value: historyTable.tableName,
      description: 'AWS-side physical name of the deployed GlobalTable',
    });
    new cdk.CfnOutput(this, 'TableArn', {
      value: historyTable.tableArn,
      description: 'AWS-side ARN of the deployed GlobalTable',
    });
    new cdk.CfnOutput(this, 'DeployRegion', {
      value: deployRegion,
      description: 'Deploy (primary) region',
    });

    // Add the replica only by update, and never remove it by update: that arms a 24h source-region
    // delete lock.
    const onDemandReplicaMode = updateMode.includes('cross-region-ondemand-dropped')
      ? 'dropped'
      : updateMode.includes('cross-region-ondemand-changed')
        ? 'changed'
        : updateMode.includes('cross-region-ondemand')
          ? 'initial'
          : 'none';

    const onDemandCeiling = onDemandReplicaMode === 'changed' ? 40 : 20;
    const declaresCeiling = onDemandReplicaMode === 'initial' || onDemandReplicaMode === 'changed';
    const wantsOnDemandReplica = onDemandReplicaMode !== 'none';

    const onDemandReplicaTable = new ddb.TableV2(this, 'OnDemandReplicaTable', {
      partitionKey: { name: 'pk', type: ddb.AttributeType.STRING },
      billing: ddb.Billing.onDemand(),
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      ...(wantsOnDemandReplica && {
        replicas: [
          {
            region: 'eu-west-1',
            ...(declaresCeiling && { maxReadRequestUnits: onDemandCeiling }),
          },
        ],
      }),
    });

    new cdk.CfnOutput(this, 'OnDemandReplicaTableName', {
      value: onDemandReplicaTable.tableName,
      description: 'AWS-side physical name of the on-demand replica-override table',
    });

    const gsiProvisionedTable = new ddb.TableV2(this, 'GsiProvisionedTable', {
      partitionKey: { name: 'pk', type: ddb.AttributeType.STRING },
      billing: ddb.Billing.provisioned({
        readCapacity: ddb.Capacity.fixed(5),
        // seedCapacity differs from minCapacity: verify.sh asserts a create uses minCapacity (1).
        writeCapacity: ddb.Capacity.autoscaled({
          minCapacity: 1,
          maxCapacity: 10,
          seedCapacity: 8,
          targetUtilizationPercent: 70,
        }),
      }),
      globalSecondaryIndexes: [
        {
          indexName: 'byStatus',
          partitionKey: { name: 'status', type: ddb.AttributeType.STRING },
          readCapacity: ddb.Capacity.autoscaled({
            minCapacity: 7,
            maxCapacity: 70,
            targetUtilizationPercent: 65,
          }),
          // A create uses minCapacity, not seedCapacity; verify.sh asserts 2.
          writeCapacity: ddb.Capacity.autoscaled({
            minCapacity: 2,
            maxCapacity: 20,
            seedCapacity: 3,
            targetUtilizationPercent: 60,
          }),
        },
      ],
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const gsiOnDemandTable = new ddb.TableV2(this, 'GsiOnDemandTable', {
      partitionKey: { name: 'pk', type: ddb.AttributeType.STRING },
      billing: ddb.Billing.onDemand({
        ...(updateMode.includes('drop-table-ondemand-read-limit')
          ? {}
          : { maxReadRequestUnits: 100 }),
        ...(updateMode.includes('drop-table-ondemand-limit')
          ? {}
          : { maxWriteRequestUnits: 200 }),
      }),
      globalSecondaryIndexes: [
        {
          indexName: 'byOwner',
          partitionKey: { name: 'owner', type: ddb.AttributeType.STRING },
          maxReadRequestUnits: 50,
          ...(updateMode.includes('drop-gsi-ondemand-limits')
            ? {}
            : { maxWriteRequestUnits: 60 }),
        },
      ],
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const flipToProvisioned = updateMode.includes('gsi-billing-flip');
    const gsiFlipTable = new ddb.TableV2(this, 'GsiFlipTable', {
      partitionKey: { name: 'pk', type: ddb.AttributeType.STRING },
      billing: flipToProvisioned
        ? ddb.Billing.provisioned({
            readCapacity: ddb.Capacity.fixed(4),
            writeCapacity: ddb.Capacity.autoscaled({
              minCapacity: 1,
              maxCapacity: 10,
              // Differs from minCapacity: the billing flip uses SeedCapacity, and verify.sh
              // expects 6.
              seedCapacity: 6,
              targetUtilizationPercent: 70,
            }),
          })
        : ddb.Billing.onDemand(),
      globalSecondaryIndexes: flipToProvisioned
        ? [
            {
              indexName: 'flipKeep',
              partitionKey: { name: 'keep', type: ddb.AttributeType.STRING },
              readCapacity: ddb.Capacity.fixed(3),
              writeCapacity: ddb.Capacity.autoscaled({
                minCapacity: 2,
                maxCapacity: 20,
                seedCapacity: 5,
                targetUtilizationPercent: 60,
              }),
            },
          ]
        : [
            {
              indexName: 'flipKeep',
              partitionKey: { name: 'keep', type: ddb.AttributeType.STRING },
            },
            {
              indexName: 'flipDrop',
              partitionKey: { name: 'drop', type: ddb.AttributeType.STRING },
            },
          ],
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // allow-mode-gated-drop: its CREATE is refused before any AWS call (#7897, issue #8133), so no record exists for a later deploy to delete.
    if (updateMode.includes('unresolvable-capacity')) {
      // Must stay an unresolved token at synth: L1 rejects '' or {}, and an all-literal Fn::join
      // is constant-folded.
      const unparseableCapacity = cdk.Token.asNumber(cdk.Fn.join('-', [cdk.Aws.REGION, 'x']));
      const unresolvableCapacityTable = new ddb.CfnGlobalTable(
        this,
        'UnresolvableCapacityTable',
        {
          keySchema: [{ attributeName: 'pk', keyType: 'HASH' }],
          attributeDefinitions: [{ attributeName: 'pk', attributeType: 'S' }],
          billingMode: 'PROVISIONED',
          // No auto-scaling on read, so the bad value breaks only capacity derivation, not
          // RegisterScalableTarget.
          replicas: [
            {
              region: this.region,
              readProvisionedThroughputSettings: { readCapacityUnits: unparseableCapacity },
            },
          ],
          writeProvisionedThroughputSettings: {
            writeCapacityAutoScalingSettings: {
              minCapacity: 1,
              maxCapacity: 10,
              targetTrackingScalingPolicyConfiguration: { targetValue: 70 },
            },
          },
        }
      );
      unresolvableCapacityTable.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

      new cdk.CfnOutput(this, 'UnresolvableCapacityTableName', {
        value: unresolvableCapacityTable.ref,
        description:
          'PROVISIONED GlobalTable whose declared read + write capacities do not resolve to a number (issue #1511)',
      });
    }

    // Keep the table unconditional: a mode-gated resource is deleted by any later deploy that
    // omits the mode.
    const gsiJunkState = updateMode.includes('gsi-state-junk');
    const gsiStateRecovered = updateMode.includes('gsi-state-recovery');
    const gsiRecoveryTable = new ddb.CfnGlobalTable(this, 'GsiRecoveryTable', {
      keySchema: [{ attributeName: 'pk', keyType: 'HASH' }],
      attributeDefinitions: [
        { attributeName: 'pk', attributeType: 'S' },
        { attributeName: 'gsiPk', attributeType: 'S' },
      ],
      billingMode: 'PAY_PER_REQUEST',
      globalSecondaryIndexes: gsiJunkState
        ?
          // The pseudo-parameter keeps Fn::Join unresolved until deploy; Token.asAny bypasses the
          // L1 validator.
          (cdk.Token.asAny(
            cdk.Fn.join('-', [cdk.Aws.REGION, 'x'])
          ) as unknown as ddb.CfnGlobalTable.GlobalSecondaryIndexProperty[])
        : [
            {
              indexName: 'recoverIdx',
              keySchema: [{ attributeName: 'gsiPk', keyType: 'HASH' }],
              projection: { projectionType: 'ALL' },
              ...(gsiStateRecovered
                ? {}
                : { writeOnDemandThroughputSettings: { maxWriteRequestUnits: 50 } }),
            },
            // allow-mode-gated-drop: the recovery phase drops this index on
            // purpose — the live-only / removes path (issue #1585) asserts the
            // provider issues NO Delete for an index that exists live but not
            // in the template while the state record is junk, and that the
            // warning names it. verify.sh asserts the index is still live
            // AFTER the recovery deploy; only `cdkd destroy` removes it (with
            // the whole table).
            ...(gsiStateRecovered
              ? []
              : [
                  {
                    indexName: 'liveOnlyIdx',
                    keySchema: [{ attributeName: 'gsiPk', keyType: 'HASH' }],
                    projection: { projectionType: 'KEYS_ONLY' },
                  },
                ]),
          ],
      replicas: [
        {
          region: this.region,
          globalSecondaryIndexes: gsiJunkState
            ? undefined
            : [
                {
                  indexName: 'recoverIdx',
                  readOnDemandThroughputSettings: {
                    maxReadRequestUnits: gsiStateRecovered ? 90 : 40,
                  },
                },
              ],
        },
      ],
    });
    gsiRecoveryTable.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    new cdk.CfnOutput(this, 'GsiRecoveryTableName', {
      value: gsiRecoveryTable.ref,
      description:
        'On-demand GlobalTable used by the issue #1571 two-phase state-recovery sequence (gsi-state-junk then gsi-state-recovery)',
    });

    // KEYS_ONLY must differ from the default NEW_AND_OLD_IMAGES, or a wrongly applied default
    // passes unnoticed.
    const streamStateJunk = updateMode.includes('stream-state-junk');
    const streamRecoveryTable = new ddb.CfnGlobalTable(this, 'StreamRecoveryTable', {
      keySchema: [{ attributeName: 'pk', keyType: 'HASH' }],
      attributeDefinitions: [{ attributeName: 'pk', attributeType: 'S' }],
      billingMode: 'PAY_PER_REQUEST',
      streamSpecification: streamStateJunk
        ? (cdk.Token.asAny(
            cdk.Fn.join('-', [cdk.Aws.REGION, 'x'])
          ) as unknown as ddb.CfnGlobalTable.StreamSpecificationProperty)
        : { streamViewType: 'KEYS_ONLY' },
      replicas: [{ region: this.region }],
    });
    streamRecoveryTable.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    new cdk.CfnOutput(this, 'StreamRecoveryTableName', {
      value: streamRecoveryTable.ref,
      description:
        'GlobalTable used by the issue #1653 StreamSpecification warn-and-skip sequence (stream-state-junk)',
    });

    // Must stay PROVISIONED with an autoscaled index: the autoscaled exclusion exists only on that
    // path.
    const gsiProvRecoveryTable = new ddb.CfnGlobalTable(this, 'GsiProvRecoveryTable', {
      keySchema: [{ attributeName: 'pk', keyType: 'HASH' }],
      attributeDefinitions: [
        { attributeName: 'pk', attributeType: 'S' },
        { attributeName: 'autoPk', attributeType: 'S' },
      ],
      billingMode: 'PROVISIONED',
      writeProvisionedThroughputSettings: {
        writeCapacityAutoScalingSettings: {
          minCapacity: 1,
          maxCapacity: 10,
          targetTrackingScalingPolicyConfiguration: { targetValue: 70 },
        },
      },
      writeOnDemandThroughputSettings: { maxWriteRequestUnits: gsiJunkState ? 200 : 100 },
      globalSecondaryIndexes: gsiJunkState
        ?
          (cdk.Token.asAny(
            cdk.Fn.join('-', [cdk.Aws.REGION, 'y'])
          ) as unknown as ddb.CfnGlobalTable.GlobalSecondaryIndexProperty[])
        : [
            {
              indexName: 'autoProvIdx',
              keySchema: [{ attributeName: 'autoPk', keyType: 'HASH' }],
              projection: { projectionType: 'KEYS_ONLY' },
              // The autoscaling block is what makes the recovery deploy treat this index's
              // capacity as uncomparable.
              writeProvisionedThroughputSettings: {
                writeCapacityAutoScalingSettings: {
                  minCapacity: 1,
                  maxCapacity: 20,
                  targetTrackingScalingPolicyConfiguration: { targetValue: 70 },
                },
              },
            },
          ],
      replicas: [
        {
          region: this.region,
          readProvisionedThroughputSettings: { readCapacityUnits: 2 },
          globalSecondaryIndexes: gsiJunkState
            ? undefined
            : [
                {
                  indexName: 'autoProvIdx',
                  readProvisionedThroughputSettings: { readCapacityUnits: 2 },
                },
              ],
        },
      ],
    });
    gsiProvRecoveryTable.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    if (gsiJunkState) {
      // Must be a non-string: a resolvable intrinsic would reach AWS as a bogus BillingMode.
      gsiProvRecoveryTable.addPropertyOverride('BillingMode', { Unusable: 'not-a-string' });
    }

    const billingSeedFlip = updateMode.includes('billing-seed-flip');
    const billingSeedUnusable = updateMode.includes('billing-seed-unusable');
    const billingSeedTable = new ddb.CfnGlobalTable(this, 'BillingSeedTable', {
      keySchema: [{ attributeName: 'pk', keyType: 'HASH' }],
      attributeDefinitions: [{ attributeName: 'pk', attributeType: 'S' }],
      billingMode: billingSeedFlip || billingSeedUnusable ? 'PAY_PER_REQUEST' : 'PROVISIONED',
      writeProvisionedThroughputSettings: {
        writeCapacityAutoScalingSettings: {
          minCapacity: 1,
          maxCapacity: 5,
          targetTrackingScalingPolicyConfiguration: { targetValue: 70 },
        },
      },
      replicas: [
        {
          region: this.region,
          readProvisionedThroughputSettings: { readCapacityUnits: billingSeedUnusable ? 9 : 3 },
        },
      ],
    });
    billingSeedTable.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    if (billingSeedUnusable) {
      // Must be a non-string: a resolvable intrinsic would reach AWS as a bogus BillingMode.
      billingSeedTable.addPropertyOverride('BillingMode', { Unusable: 'not-a-string' });
    }

    const revertTables = [streamRecoveryTable, gsiRecoveryTable, gsiProvRecoveryTable, billingSeedTable];
    // allow-mode-gated-drop: the probe tag exists only for the failing deploy; the rollback and every later step correctly remove it.
    if (updateMode.includes('revert-probe')) {
      for (const table of revertTables) {
        table.addPropertyOverride('Replicas.0.Tags', [{ Key: 'RevertProbe', Value: '1' }]);
      }
    }
    // allow-mode-gated-drop: failure-injection queue that never succeeds at CREATE; the rollback and every later step correctly omit it.
    if (updateMode.includes('inject-fail')) {
      const failing = new sqs.CfnQueue(this, 'FailingQueue', {
        queueName: `${this.stackName}-failing-queue`,
        messageRetentionPeriod: 9999999,
      });
      for (const table of revertTables) failing.addDependency(table);
    }

    // Override keeps the numbers quoted through synth. Don't raise them above the defaults: that
    // is billed.
    const warmCoercionTable = new ddb.CfnGlobalTable(this, 'WarmCoercionTable', {
      keySchema: [{ attributeName: 'pk', keyType: 'HASH' }],
      attributeDefinitions: [
        { attributeName: 'pk', attributeType: 'S' },
        { attributeName: 'warmPk', attributeType: 'S' },
      ],
      billingMode: 'PAY_PER_REQUEST',
      globalSecondaryIndexes: [
        {
          indexName: 'warmIdx',
          keySchema: [{ attributeName: 'warmPk', keyType: 'HASH' }],
          projection: { projectionType: 'KEYS_ONLY' },
        },
      ],
      replicas: [{ region: this.region }],
    });
    warmCoercionTable.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    warmCoercionTable.addPropertyOverride('GlobalSecondaryIndexes.0.WarmThroughput', {
      ReadUnitsPerSecond: '12000',
      WriteUnitsPerSecond: '4000',
    });

    // Many indexes widen the delete race window; fixed index reads register no scaling target.
    const DELETE_RETRY_INDEX_COUNT = 12;
    const deleteRetryIndex = (i: number): string => `busyIdx${i}`;
    const deleteRetryAttr = (i: number): string => `busyPk${i}`;
    const deleteRetryAutoScaling = {
      writeCapacityAutoScalingSettings: {
        minCapacity: 1,
        maxCapacity: 2,
        targetTrackingScalingPolicyConfiguration: { targetValue: 70 },
      },
    };
    const gsiDeleteRetryTable = new ddb.CfnGlobalTable(this, 'GsiDeleteRetryTable', {
      keySchema: [{ attributeName: 'pk', keyType: 'HASH' }],
      attributeDefinitions: [
        { attributeName: 'pk', attributeType: 'S' },
        ...Array.from({ length: DELETE_RETRY_INDEX_COUNT }, (_, i) => ({
          attributeName: deleteRetryAttr(i),
          attributeType: 'S',
        })),
      ],
      // PROVISIONED so there is a table-level write scaling target: its deregistration log is the
      // test's signal.
      billingMode: 'PROVISIONED',
      writeProvisionedThroughputSettings: deleteRetryAutoScaling,
      globalSecondaryIndexes: Array.from({ length: DELETE_RETRY_INDEX_COUNT }, (_, i) => ({
        indexName: deleteRetryIndex(i),
        keySchema: [{ attributeName: deleteRetryAttr(i), keyType: 'HASH' }],
        projection: { projectionType: 'KEYS_ONLY' },
        writeProvisionedThroughputSettings:
          i === 0 && updateMode.includes('drop-index-write') ? {} : deleteRetryAutoScaling,
      })),
      replicas: [
        {
          region: this.region,
          ...(!updateMode.includes('drop-replica-read') && {
            readProvisionedThroughputSettings: { readCapacityUnits: 1 },
          }),
          globalSecondaryIndexes: Array.from({ length: DELETE_RETRY_INDEX_COUNT }, (_, i) => ({
            indexName: deleteRetryIndex(i),
            readProvisionedThroughputSettings:
              i === 0 && updateMode.includes('drop-replica-index-read')
                ? {}
                : { readCapacityUnits: 1 },
          })),
        },
      ],
    });
    gsiDeleteRetryTable.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    const unappliedEditsTable = new ddb.CfnGlobalTable(this, 'UnappliedEditsTable', {
      keySchema: [{ attributeName: 'pk', keyType: 'HASH' }],
      attributeDefinitions: [
        { attributeName: 'pk', attributeType: 'S' },
        { attributeName: 'gpk', attributeType: 'S' },
      ],
      billingMode: 'PAY_PER_REQUEST',
      globalSecondaryIndexes: [
        {
          indexName: 'byGpk',
          keySchema: [{ attributeName: 'gpk', keyType: 'HASH' }],
          projection: {
            projectionType: 'INCLUDE',
            nonKeyAttributes: updateMode.includes('ue-drop-nonkey') ? ['a'] : ['a', 'b'],
          },
        },
      ],
      timeToLiveSpecification: updateMode.includes('ue-drop-ttl-name')
        ? { enabled: true }
        : { enabled: true, attributeName: 'expiresAt' },
      sseSpecification: updateMode.includes('ue-drop-ssetype')
        ? { sseEnabled: true }
        : { sseEnabled: true, sseType: 'KMS' },
      replicas: [
        { region: this.region, sseSpecification: { kmsMasterKeyId: 'alias/aws/dynamodb' } },
      ],
    });
    unappliedEditsTable.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    const unappliedEditsPlainTable = new ddb.CfnTable(this, 'UnappliedEditsPlainTable', {
      keySchema: [{ attributeName: 'pk', keyType: 'HASH' }],
      attributeDefinitions: [{ attributeName: 'pk', attributeType: 'S' }],
      billingMode: 'PAY_PER_REQUEST',
      timeToLiveSpecification: updateMode.includes('ue-tb-drop-ttl-name')
        ? { enabled: true }
        : { enabled: true, attributeName: 'expiresAt' },
      sseSpecification: updateMode.includes('ue-tb-drop-ssetype')
        ? { sseEnabled: true, kmsMasterKeyId: 'alias/aws/dynamodb' }
        : { sseEnabled: true, sseType: 'KMS', kmsMasterKeyId: 'alias/aws/dynamodb' },
    });
    unappliedEditsPlainTable.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    // allow-mode-gated-drop: its CREATE is refused before CreateTable, so no record exists for a later deploy to delete.
    if (updateMode.includes('ue-create-ttl-gt')) {
      new ddb.CfnGlobalTable(this, 'UeTtlCreateGt', {
        keySchema: [{ attributeName: 'pk', keyType: 'HASH' }],
        attributeDefinitions: [{ attributeName: 'pk', attributeType: 'S' }],
        billingMode: 'PAY_PER_REQUEST',
        replicas: [{ region: this.region }],
        timeToLiveSpecification: { enabled: true },
      }).applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    }
    // allow-mode-gated-drop: its CREATE is refused before CreateTable, so no record exists for a later deploy to delete.
    if (updateMode.includes('ue-create-ttl-tb')) {
      new ddb.CfnTable(this, 'UeTtlCreateTb', {
        keySchema: [{ attributeName: 'pk', keyType: 'HASH' }],
        attributeDefinitions: [{ attributeName: 'pk', attributeType: 'S' }],
        billingMode: 'PAY_PER_REQUEST',
        timeToLiveSpecification: { enabled: true },
      }).applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    }
    new cdk.CfnOutput(this, 'UnappliedEditsTableName', {
      value: unappliedEditsTable.ref,
      description: 'GlobalTable for the issues #7743 / #7744 refusal and SSEType arms',
    });

    new cdk.CfnOutput(this, 'WarmCoercionTableName', {
      value: warmCoercionTable.ref,
      description:
        'PAY_PER_REQUEST GlobalTable whose GSI declares WarmThroughput as quoted strings (issue #1857)',
    });

    new cdk.CfnOutput(this, 'GsiDeleteRetryTableName', {
      value: gsiDeleteRetryTable.ref,
      description:
        'PROVISIONED GlobalTable with 12 GSIs, used by the issue #1830 index-busy delete-retry race',
    });

    new cdk.CfnOutput(this, 'BillingSeedTableName', {
      value: billingSeedTable.ref,
      description:
        'PROVISIONED GlobalTable used by the issues #1733 / #1738 seed + capacity-retention sequence',
    });

    new cdk.CfnOutput(this, 'GsiProvRecoveryTableName', {
      value: gsiProvRecoveryTable.ref,
      description:
        'PROVISIONED GlobalTable with an autoscaled GSI, used by the issue #1585 autoscaled-exclusion recovery sequence',
    });

    new cdk.CfnOutput(this, 'GsiFlipTableName', {
      value: gsiFlipTable.tableName,
      description:
        'PAY_PER_REQUEST GlobalTable with two GSIs; CDKD_TEST_UPDATE=gsi-billing-flip flips it to PROVISIONED and drops one index',
    });
    new cdk.CfnOutput(this, 'GsiProvisionedTableName', {
      value: gsiProvisionedTable.tableName,
      description: 'PROVISIONED GlobalTable whose GSI carries WriteProvisionedThroughputSettings',
    });
    new cdk.CfnOutput(this, 'GsiOnDemandTableName', {
      value: gsiOnDemandTable.tableName,
      description: 'On-demand GlobalTable whose GSI carries per-index on-demand limits',
    });
  }
}
