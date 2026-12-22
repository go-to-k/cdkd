import {
  UpdateTableCommand,
  type UpdateReplicationGroupMemberAction,
} from '@aws-sdk/client-dynamodb';
import type { ReplicaSetting } from '../../dynamodb-replica-settings.js';
import { markUnsettled } from './projection.js';
import {
  readReplicationMode,
  replicationModeUpdate,
  replicationModeCorrection,
  readReplicaTableClass,
  tableClassToSend,
} from './replica-shape.js';
import { autoScalingTargetKey, asRecord } from './capacity.js';
import {
  fixedReplicaReads,
  toSdkReplicaGlobalSecondaryIndexes,
  toSdkReplicaThroughputOverrides,
  diffReplicas,
  deepEqual,
} from './gsi-diff.js';
import type { DynamoDBGlobalTableProvider } from '../dynamodb-globaltable-provider.js';
import type { UpdateInScopeLocals } from './update.js';
import type { UpdatePhasePlanResult } from './update-plan.js';
import type { UpdatePhaseTableResult } from './update-table.js';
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
    Pick<UpdatePhasePlanResult, 'newBilling' | 'tableArn' | 'oldBilling' | 'describeResp'>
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
  } = scope;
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
    if (!region || region === currentRegion) continue;

    // Tear down read auto-scaling before the replica Delete: targets outlive the replica and
    // collide with a later re-add.
    const removedReadAutoScaling = (
      (replica['ReadProvisionedThroughputSettings'] ?? {}) as Record<string, unknown>
    )['ReadCapacityAutoScalingSettings'] as Record<string, unknown> | undefined;
    if (removedReadAutoScaling) {
      const regionalAutoScalingClient = this.getRegionalAutoScalingClient(region);
      await this.applyAutoScalingDiff(
        physicalId,
        'dynamodb:table:ReadCapacityUnits',
        removedReadAutoScaling,
        undefined,
        regionalAutoScalingClient,
        undefined,
        undefined,
        maskSecrets
      );
      autoScalingApplied.add(
        autoScalingTargetKey({ dimension: 'dynamodb:table:ReadCapacityUnits', region })
      );
    }

    markUnsettled('Replicas');
    throwIfDeadlineExpired();
    await this.dynamoDBClient.send(
      new UpdateTableCommand({
        TableName: physicalId,
        ReplicaUpdates: [{ Delete: { RegionName: region } }],
      })
    );
    await this.waitForReplicaGone(physicalId, region, logicalId, undefined, undefined, maskSecrets);
    await this.deregisterRemovedReplicaScalableTargets(physicalId, region, { maskSecrets });
  }
  for (const replica of replicaDiff.added) {
    const region = replica['Region'] as string | undefined;
    if (!region || region === currentRegion) continue;
    await this.addReplica(
      physicalId,
      replica,
      region,
      logicalId,
      newBilling,
      undefined,
      maskSecrets
    );

    const newReplicaTags: unknown = replica['Tags'];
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
      await this.applyAutoScalingDiff(
        physicalId,
        'dynamodb:table:ReadCapacityUnits',
        undefined,
        newReadAutoScaling,
        regionalAutoScalingClient,
        undefined,
        undefined,
        maskSecrets
      );
      autoScalingApplied.add(
        autoScalingTargetKey({ dimension: 'dynamodb:table:ReadCapacityUnits', region })
      );
    }
  }
  for (const replica of replicaDiff.modified) {
    throwIfDeadlineExpired();
    const region = replica['Region'] as string | undefined;
    if (!region || region === currentRegion) continue;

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
      await this.applyAutoScalingDiff(
        physicalId,
        'dynamodb:table:ReadCapacityUnits',
        oldReadAutoScaling,
        effectiveNewReadAutoScaling,
        regionalAutoScalingClient,
        undefined,
        undefined,
        maskSecrets
      );
      autoScalingApplied.add(
        autoScalingTargetKey({ dimension: 'dynamodb:table:ReadCapacityUnits', region })
      );
    }

    // Don't send a KMS key here: DynamoDB refuses a one-replica key change; applyReplicaKeys sets
    // every region's key in one call.
    const updateAction: UpdateReplicationGroupMemberAction = { RegionName: region };
    const replicaIndexes = toSdkReplicaGlobalSecondaryIndexes(
      replica['GlobalSecondaryIndexes'],
      newBilling,
      undefined,
      maskSecrets
    );
    if (replicaIndexes) {
      updateAction.GlobalSecondaryIndexes = replicaIndexes;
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
        !declaresReplicaMember(replica, 'ReadOnDemandThroughputSettings')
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
    addedReplicaRegions,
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
    properties,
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
    maskSecrets
  );
  return { addedReplicaRegions, replicaKeepOnRemoval };
}

export const REPLICA_ON_DEMAND_OVERRIDE_RESET = -1;

function declaresReplicaMember(replica: unknown, member: string): boolean {
  return (
    replica !== null &&
    typeof replica === 'object' &&
    (replica as Record<string, unknown>)[member] !== undefined
  );
}
