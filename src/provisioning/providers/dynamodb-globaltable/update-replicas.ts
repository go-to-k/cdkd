import {
  UpdateTableCommand,
  type ReplicaGlobalSecondaryIndex,
  type UpdateReplicationGroupMemberAction,
} from '@aws-sdk/client-dynamodb';
import type { ReplicaSetting } from '../../dynamodb-replica-settings.js';
import { markUnsettled } from './projection.js';
import {
  readReplicationMode,
  replicationModeUpdate,
  replicationModeCorrection,
  localReplicaEntry,
  readReplicaTableClass,
  tableClassToSend,
} from './replica-shape.js';
import { autoScalingTargetKey, asRecord } from './capacity.js';
import {
  fixedReplicaReads,
  toSdkReplicaGlobalSecondaryIndexes,
  toSdkReplicaThroughputOverrides,
  diffReplicas,
  collectTableOnDemandCeilings,
  deepEqual,
} from './gsi-diff.js';
import {
  declaresReadLimit,
  droppedIndexLimits,
  readLimitsOf,
  sendOwnRegionLimits,
  revertMayHideLimit,
} from './replica-limit-updates.js';
import type { DynamoDBGlobalTableProvider } from '../dynamodb-globaltable-provider.js';
import type { UpdateInScopeLocals } from './update.js';
import type { UpdatePhasePlanResult } from './update-plan.js';
import type { UpdatePhaseTableResult } from './update-table.js';
import { indexNamesOf, withoutReplicasIn } from './scalable-target-regions.js';
import { applyRegionalTarget, removeReplicaTargets } from './scaling-leftovers.js';
import { recordedPreviousOf } from '../../cloud-control/unapplied-update.js';
import { noteFreshTags } from '../../tag-list.js';
import { planningTagsOf } from '../../tag-sends.js';
import { replicaTagHolder } from '../../dynamodb-replica-settings.js';
import { throwIfDeadlineExpired } from '../../../deployment/resource-deadline.js';

export type UpdatePhaseReplicasResult = Awaited<ReturnType<typeof updatePhaseReplicas>>;

export async function updatePhaseReplicas(
  this: DynamoDBGlobalTableProvider,
  scope: Pick<
    UpdateInScopeLocals,
    | 'properties'
    | 'previousProperties'
    | 'physicalId'
    | 'logicalId'
    | 'maskSecrets'
    | 'currentRegion'
    | 'resourceType'
    | 'warn'
    | 'debug'
    | 'context'
  > &
    Pick<
      UpdatePhaseTableResult,
      | 'autoScalingApplied'
      | 'deferredSseUpdate'
      | 'deferredSseFromTemplate'
      | 'keylessSseFromTemplate'
    > &
    Pick<
      UpdatePhasePlanResult,
      'newBilling' | 'tableArn' | 'oldBilling' | 'describeResp' | 'liveIndexNames'
    > & {
      /** Recorded replicas AWS no longer lists: there is nothing to delete. */
      unlistedRegions: readonly string[];
    }
) {
  const {
    properties,
    previousProperties,
    physicalId,
    logicalId,
    maskSecrets,
    currentRegion,
    autoScalingApplied,
    newBilling,
    tableArn,
    resourceType,
    oldBilling,
    warn,
    debug,
    describeResp,
    context,
    deferredSseUpdate,
    deferredSseFromTemplate,
    keylessSseFromTemplate,
    unlistedRegions,
    liveIndexNames,
  } = scope;
  // A recorded index that is not live was deleted by hand; AWS refuses a changed read of it.
  const recordedIndexes = new Set(indexNamesOf(previousProperties));
  const existsFor =
    (replica: Record<string, unknown>, recorded?: Record<string, unknown>) =>
    (name: string): boolean =>
      liveIndexNames.has(name) ||
      (recordedIndexes.has(name) &&
        !deepEqual(replicaIndexEntry(replica, name), replicaIndexEntry(recorded, name)));
  // Reset a removed replication mode before the replica diff, while the table still has the one
  // replica a mode is valid on.
  const modeUpdate = replicationModeUpdate(properties, previousProperties);
  if (modeUpdate === 'DISABLED' && readReplicationMode(properties).kind === 'absent') {
    await this.sendReplicationMode(physicalId, logicalId, modeUpdate, maskSecrets);
  }
  // AWS allows one ReplicaUpdates entry per call for these changes: serialize and wait between.
  const replicaDiff = diffReplicas(
    (previousProperties['Replicas'] ?? []) as Array<Record<string, unknown>>,
    (properties['Replicas'] ?? []) as Array<Record<string, unknown>>
  );
  // Removes first: AWS rejects DeleteTable on a multi-replica table but tolerates dropping
  // replicas while the rest stay live.
  for (const replica of replicaDiff.removed) {
    throwIfDeadlineExpired();
    const region = replica['Region'] as string | undefined;
    if (!region || region === currentRegion || unlistedRegions.includes(region)) continue;

    // Tear down read auto-scaling before the replica Delete: targets outlive the replica and
    // collide with a later re-add.
    const removedReadAutoScaling = (
      (replica['ReadProvisionedThroughputSettings'] ?? {}) as Record<string, unknown>
    )['ReadCapacityAutoScalingSettings'] as Record<string, unknown> | undefined;
    if (removedReadAutoScaling) {
      const regionalAutoScalingClient = this.getRegionalAutoScalingClient(region);
      await applyRegionalTarget(
        this,
        physicalId,
        { region, dimension: 'dynamodb:table:ReadCapacityUnits' },
        removedReadAutoScaling,
        undefined,
        regionalAutoScalingClient,
        maskSecrets
      );
      autoScalingApplied.add(
        autoScalingTargetKey({ dimension: 'dynamodb:table:ReadCapacityUnits', region })
      );
    }

    await removeReplicaTargets(region, async () => {
      throwIfDeadlineExpired();
      await this.dynamoDBClient.send(
        new UpdateTableCommand({
          TableName: physicalId,
          ReplicaUpdates: [{ Delete: { RegionName: region } }],
        })
      );
      await this.waitForReplicaGone(
        physicalId,
        region,
        logicalId,
        undefined,
        undefined,
        maskSecrets
      );
      await this.deregisterRemovedReplicaScalableTargets(physicalId, region, { maskSecrets });
    });
  }
  for (const replica of replicaDiff.added) {
    const region = replica['Region'] as string | undefined;
    if (!region || region === currentRegion) continue;
    await this.addReplica(
      physicalId,
      withIndexesIn(replica, existsFor(replica)),
      region,
      logicalId,
      newBilling,
      undefined,
      maskSecrets,
      {
        table:
          collectTableOnDemandCeilings(properties, currentRegion).read.value !== undefined &&
          !revertMayHideLimit(context, region),
        indexes: new Set(
          [...readLimitsOf(describeResp.Table).indexes].filter(
            (name) => !revertMayHideLimit(context, region, name)
          )
        ),
      }
    );

    const newReplicaTags: unknown = replica['Tags'];
    planningTagsOf([replicaTagHolder(region)], () => noteFreshTags(newReplicaTags));
    throwIfDeadlineExpired();
    await this.applyCrossRegionReplicaTagsDiff(
      tableArn,
      region,
      undefined,
      newReplicaTags,
      resourceType,
      logicalId,
      physicalId,
      maskSecrets
    );

    const newReadAutoScaling = (
      (replica['ReadProvisionedThroughputSettings'] ?? {}) as Record<string, unknown>
    )['ReadCapacityAutoScalingSettings'] as Record<string, unknown> | undefined;
    if (newBilling === 'PROVISIONED' && newReadAutoScaling) {
      const regionalAutoScalingClient = this.getRegionalAutoScalingClient(region);
      await applyRegionalTarget(
        this,
        physicalId,
        { region, dimension: 'dynamodb:table:ReadCapacityUnits' },
        undefined,
        newReadAutoScaling,
        regionalAutoScalingClient,
        maskSecrets
      );
      autoScalingApplied.add(
        autoScalingTargetKey({ dimension: 'dynamodb:table:ReadCapacityUnits', region })
      );
    }
  }
  const desiredIndexes = new Set(indexNamesOf(properties));
  for (const replica of replicaDiff.modified) {
    throwIfDeadlineExpired();
    const region = replica['Region'] as string | undefined;
    if (!region || region === currentRegion || unlistedRegions.includes(region)) continue;

    const oldReplica = (
      (previousProperties['Replicas'] ?? []) as Array<Record<string, unknown>>
    ).find((r) => r['Region'] === region);
    const oldReplicaTags: unknown = oldReplica?.['Tags'];
    const newReplicaTags: unknown = replica['Tags'];

    await this.applyCrossRegionReplicaTagsDiff(
      tableArn,
      region,
      oldReplicaTags,
      newReplicaTags,
      resourceType,
      logicalId,
      physicalId,
      maskSecrets
    );

    const oldReadAutoScaling = (
      (oldReplica?.['ReadProvisionedThroughputSettings'] ?? {}) as Record<string, unknown>
    )['ReadCapacityAutoScalingSettings'] as Record<string, unknown> | undefined;
    const newReadAutoScaling = (
      (replica['ReadProvisionedThroughputSettings'] ?? {}) as Record<string, unknown>
    )['ReadCapacityAutoScalingSettings'] as Record<string, unknown> | undefined;
    const effectiveNewReadAutoScaling =
      newBilling === 'PAY_PER_REQUEST' ? undefined : newReadAutoScaling;
    if (
      (newBilling === 'PROVISIONED' || oldBilling === 'PROVISIONED') &&
      !deepEqual(oldReadAutoScaling, effectiveNewReadAutoScaling)
    ) {
      const regionalAutoScalingClient = this.getRegionalAutoScalingClient(region);
      await applyRegionalTarget(
        this,
        physicalId,
        { region, dimension: 'dynamodb:table:ReadCapacityUnits' },
        oldReadAutoScaling,
        effectiveNewReadAutoScaling,
        regionalAutoScalingClient,
        maskSecrets
      );
      autoScalingApplied.add(
        autoScalingTargetKey({ dimension: 'dynamodb:table:ReadCapacityUnits', region })
      );
    }

    // Don't send a KMS key here: DynamoDB refuses a one-replica key change; applyReplicaKeys sets
    // every region's key in one call.
    const updateAction: UpdateReplicationGroupMemberAction = { RegionName: region };
    const existing = withIndexesIn(
      replica,
      // Unsettled, the previous side is AWS's, which no longer shows the index.
      existsFor(replica, localReplicaEntry(recordedPreviousOf(previousProperties, context), region))
    );
    const replicaIndexes = toSdkReplicaGlobalSecondaryIndexes(
      existing['GlobalSecondaryIndexes'],
      newBilling,
      undefined,
      maskSecrets
    );
    const indexResets =
      oldBilling === newBilling && newBilling !== 'PROVISIONED'
        ? droppedIndexLimits(
            oldReplica,
            replica,
            (name) =>
              liveIndexNames.has(name) &&
              desiredIndexes.has(name) &&
              !revertMayHideLimit(context, region, name)
          )
        : [];
    if (replicaIndexes || indexResets.length > 0) {
      updateAction.GlobalSecondaryIndexes = [...(replicaIndexes ?? []), ...indexResets];
    }
    // A dropped on-demand ceiling is reset with -1; never send an empty `{}` block, which wedges
    // the table in UPDATING.
    const replicaOverrides = toSdkReplicaThroughputOverrides(
      replica,
      newBilling,
      undefined,
      {},
      maskSecrets
    );
    if (replicaOverrides.ProvisionedThroughputOverride) {
      updateAction.ProvisionedThroughputOverride = replicaOverrides.ProvisionedThroughputOverride;
    }
    if (replicaOverrides.OnDemandThroughputOverride) {
      updateAction.OnDemandThroughputOverride = replicaOverrides.OnDemandThroughputOverride;
    }
    if (oldBilling === newBilling) {
      const oldReplicaOverrides = toSdkReplicaThroughputOverrides(
        oldReplica ?? {},
        oldBilling,
        undefined,
        {},
        maskSecrets
      );
      if (
        oldReplicaOverrides.OnDemandThroughputOverride?.MaxReadRequestUnits !== undefined &&
        updateAction.OnDemandThroughputOverride === undefined &&
        !declaresReadLimit(replica)
      ) {
        updateAction.OnDemandThroughputOverride = {
          MaxReadRequestUnits: REPLICA_ON_DEMAND_OVERRIDE_RESET,
        };
      }
      if (
        oldReplicaOverrides.ProvisionedThroughputOverride &&
        !replicaOverrides.ProvisionedThroughputOverride
      ) {
        warn(
          `Cross-region replica ${region} of ${physicalId}: the properties being applied no ` +
            `longer declare ReadProvisionedThroughputSettings, and a replica ` +
            `of a PROVISIONED table must keep its read capacity (CloudFormation refuses the ` +
            `removal). The previous capacity is STILL IN EFFECT on AWS.`
        );
      }
    }
    const replicaTableClassChange = tableClassToSend(
      readReplicaTableClass(oldReplica),
      readReplicaTableClass(replica)
    );
    if (replicaTableClassChange !== undefined) {
      updateAction.TableClassOverride = replicaTableClassChange;
    }
    // AWS rejects an UpdateReplica with no update fields (e.g. a Tags-only change).
    const hasUpdateField =
      updateAction.GlobalSecondaryIndexes !== undefined ||
      updateAction.TableClassOverride !== undefined ||
      updateAction.ProvisionedThroughputOverride !== undefined ||
      updateAction.OnDemandThroughputOverride !== undefined;
    if (!hasUpdateField) {
      debug(
        `Cross-region replica ${region} of ${maskSecrets(physicalId)}: only Tags-style ` +
          `changes detected; UpdateReplica skipped (AWS rejects empty ` +
          `Update actions). Tags propagation handled above via per-region client.`
      );
      continue;
    }
    markUnsettled('Replicas');
    throwIfDeadlineExpired();
    await this.dynamoDBClient.send(
      new UpdateTableCommand({
        TableName: physicalId,
        ReplicaUpdates: [{ Update: updateAction }],
      })
    );
    // The regional table can lag its ACTIVE replica status, and fixed capacity reads can lag the
    // regional table status.
    const fixed = fixedReplicaReads(replica, updateAction);
    await this.waitForGlobalTableSettled(
      physicalId,
      logicalId,
      maskSecrets,
      'ends-on-interrupt',
      fixed ? { replicaUpdate: fixed } : { region }
    );
  }
  const addedReplicaRegions = new Set(replicaDiff.added.map((r) => r['Region']));
  if (modeUpdate !== undefined && readReplicationMode(properties).kind === 'usable') {
    await this.sendReplicationMode(physicalId, logicalId, modeUpdate, maskSecrets);
  } else {
    const correction = replicationModeCorrection(
      properties,
      previousProperties,
      describeResp.Table?.GlobalTableSettingsReplicationMode
    );
    if (correction !== undefined) {
      await this.sendReplicationMode(physicalId, logicalId, correction, maskSecrets, false);
    }
  }
  await this.convergeReplicaDeletionProtection(
    physicalId,
    logicalId,
    currentRegion,
    previousProperties,
    properties,
    // A table of this name in an unlisted region is not this table's replica.
    new Set([...addedReplicaRegions, ...unlistedRegions]),
    context?.desiredFromAwsReadback === true,
    warn,
    maskSecrets
  );
  await this.convergeReplicaSettings(
    physicalId,
    logicalId,
    currentRegion,
    properties,
    addedReplicaRegions,
    maskSecrets
  );
  await this.applyReplicaKeys(
    physicalId,
    logicalId,
    currentRegion,
    properties,
    previousProperties,
    addedReplicaRegions,
    deferredSseUpdate,
    deferredSseFromTemplate,
    keylessSseFromTemplate,
    maskSecrets
  );
  // Absence here is no removal: a read-back omits a member whose read failed, and a rollback replay
  // must not turn recovery off.
  const replicaKeepOnRemoval = new Set<ReplicaSetting>(
    context?.desiredFromAwsReadback === true
      ? [
          'pitr',
          'contributorInsights',
          'kinesis',
          'tablePolicy',
          'streamPolicy',
          'indexContributorInsights',
          'streamTags',
        ]
      : context?.replayingState === true
        ? ['pitr']
        : []
  );
  await this.applyReplicaSettings(
    physicalId,
    logicalId,
    currentRegion,
    withoutReplicasIn(unlistedRegions, properties),
    previousProperties,
    addedReplicaRegions,
    !deepEqual(
      asRecord(properties['StreamSpecification'])?.['StreamViewType'],
      asRecord(previousProperties['StreamSpecification'])?.['StreamViewType']
    ),
    context?.replayingState === true || context?.desiredFromAwsReadback === true,
    replicaKeepOnRemoval,
    describeResp.Table?.LatestStreamArn,
    warn,
    maskSecrets
  );
  await this.convergeReplicaDisassociationProtection(
    physicalId,
    logicalId,
    currentRegion,
    properties,
    previousProperties,
    context?.desiredFromAwsReadback === true
      ? 'readback'
      : context?.replayingState === true
        ? 'replay'
        : 'template',
    warn,
    maskSecrets,
    unlistedRegions
  );
  return { addedReplicaRegions, replicaKeepOnRemoval };
}

function replicaIndexEntry(replica: Record<string, unknown> | undefined, name: string): unknown {
  const declared = replica?.['GlobalSecondaryIndexes'];
  if (!Array.isArray(declared)) return undefined;
  return declared.find((entry) => asRecord(entry)?.['IndexName'] === name);
}

/** DynamoDB answers HTTP 500 for a replica read on an index that does not exist yet. */
function withIndexesIn(
  replica: Record<string, unknown>,
  keep: (indexName: string) => boolean
): Record<string, unknown> {
  const declared = replica['GlobalSecondaryIndexes'];
  if (!Array.isArray(declared)) return replica;
  return {
    ...replica,
    GlobalSecondaryIndexes: declared.filter((entry) => {
      const name = asRecord(entry)?.['IndexName'];
      return typeof name !== 'string' || keep(name);
    }),
  };
}

/** The reads `updatePhaseReplicas` held back, once the indexes this update created
 * exist. Returns whether it waited for the indexes. */
export async function sendNewIndexReads(
  this: DynamoDBGlobalTableProvider,
  scope: Pick<
    UpdateInScopeLocals,
    | 'properties'
    | 'previousProperties'
    | 'physicalId'
    | 'logicalId'
    | 'maskSecrets'
    | 'currentRegion'
    | 'context'
  > &
    Pick<UpdatePhasePlanResult, 'newBilling' | 'describeResp'> & {
      /** The deploy Region's index read limits, held back from the table-wide update. */
      ownReads: readonly ReplicaGlobalSecondaryIndex[];
      /** Only the indexes this update created: one deleted by hand is not made again. */
      created: ReadonlySet<string>;
      unlistedRegions: readonly string[];
    }
): Promise<boolean> {
  const { properties, physicalId, logicalId, maskSecrets, currentRegion, newBilling } = scope;
  let indexesReady = false;
  const waitForCreated = async (): Promise<void> => {
    if (indexesReady) return;
    await this.waitForIndexesActive(physicalId, logicalId, {
      maskSecrets,
      proceedNote: 'AWS may refuse the replica reads and auto-scaling of a still-building index.',
    });
    indexesReady = true;
  };
  if (scope.ownReads.length > 0) {
    if (scope.ownReads.some((index) => scope.created.has(index.IndexName ?? ''))) {
      await waitForCreated();
    }
    await sendOwnRegionLimits.call(this, scope, { GlobalSecondaryIndexes: [...scope.ownReads] });
  }
  for (const entry of (properties['Replicas'] ?? []) as Array<Record<string, unknown>>) {
    const region = entry['Region'] as string | undefined;
    if (!region || region === currentRegion || scope.unlistedRegions.includes(region)) continue;
    const replica = withIndexesIn(entry, (name) => scope.created.has(name));
    const indexes = toSdkReplicaGlobalSecondaryIndexes(
      replica['GlobalSecondaryIndexes'],
      newBilling,
      undefined,
      maskSecrets
    );
    if (!indexes) continue;
    const update = { RegionName: region, GlobalSecondaryIndexes: indexes };
    await waitForCreated();
    await this.waitForGlobalTableSettled(physicalId, logicalId, maskSecrets, 'ends-on-interrupt', {
      region,
    });
    markUnsettled('Replicas');
    throwIfDeadlineExpired();
    await this.dynamoDBClient.send(
      new UpdateTableCommand({ TableName: physicalId, ReplicaUpdates: [{ Update: update }] })
    );
    const fixed = fixedReplicaReads(replica, update);
    await this.waitForGlobalTableSettled(
      physicalId,
      logicalId,
      maskSecrets,
      'ends-on-interrupt',
      fixed ? { replicaUpdate: fixed } : { region }
    );
  }
  return indexesReady;
}

export const REPLICA_ON_DEMAND_OVERRIDE_RESET = -1;
