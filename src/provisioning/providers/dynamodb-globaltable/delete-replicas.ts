import {
  DescribeTableCommand,
  UpdateTableCommand,
  type TableDescription,
} from '@aws-sdk/client-dynamodb';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import {
  continueAfterDeadline,
  enclosingDeadlineExpired,
  rethrowIfDeadlineStopped,
  throwIfDeadlineExpired,
} from '../../../deployment/resource-deadline.js';
import { isInterruptedWaitError } from '../../interrupt-watch.js';
import type { DeleteProgress } from '../../delete-started.js';
import type { ElapsedBudget } from '../../../utils/elapsed-budget.js';
import type { SecretMasker } from '../../../types/resource.js';
import { REPLICA_GONE_WAIT_ATTEMPTS } from './capacity.js';
import type { DynamoDBGlobalTableProvider } from '../dynamodb-globaltable-provider.js';

/**
 * A strong-consistency table refuses lone replica removal, so all go in one UpdateTable; decide
 * from the live table, as records can be missing or stale.
 */
export interface ReplicaTeardownPlan {
  readonly replicaRegions: readonly string[];
  readonly witnessRegions: readonly string[];
  readonly dropRegions: readonly string[];
  readonly dropWitnessRegions: readonly string[];
  readonly batched: boolean;
}

export function replicaTeardownPlan(
  table: TableDescription | undefined,
  localRegion: string
): ReplicaTeardownPlan {
  const others = <T extends { RegionName?: string | undefined }>(
    list: readonly T[] | undefined,
    live: (entry: T) => boolean
  ): string[] =>
    (list ?? [])
      .filter(live)
      .map((entry) => entry.RegionName)
      .filter((region): region is string => !!region && region !== localRegion);
  const replicaRegions = others(table?.Replicas, () => true);
  const witnessRegions = others(table?.GlobalTableWitnesses, () => true);
  return {
    replicaRegions,
    witnessRegions,
    dropRegions: others(table?.Replicas, (r) => r.ReplicaStatus !== 'DELETING'),
    dropWitnessRegions: others(table?.GlobalTableWitnesses, (w) => w.WitnessStatus !== 'DELETING'),
    // DynamoDB refuses an empty ReplicaUpdates, and a re-entered delete can find a strong table
    // already stripped.
    batched:
      (table?.MultiRegionConsistency === 'STRONG' || witnessRegions.length > 0) &&
      replicaRegions.length + witnessRegions.length > 0,
  };
}

export async function dropReplicasForDelete(
  this: DynamoDBGlobalTableProvider,
  tableName: string,
  regions: readonly string[],
  witnessRegions: readonly string[],
  removeProtection: boolean,
  logicalId: string,
  budget: ElapsedBudget,
  maskSecrets: SecretMasker
): Promise<void> {
  const flipped: string[] = [];
  const restoreFlipped = async (reason: string): Promise<void> => {
    for (const region of flipped) {
      // Guard restore must finish even past the per-resource deadline, or the replica is left
      // unprotected.
      await continueAfterDeadline(() =>
        this.restoreReplicaDeletionProtection(tableName, region, logicalId, maskSecrets, reason)
      );
    }
  };
  if (removeProtection) {
    for (const region of regions) {
      let flippedOff = false;
      let flipSent = false;
      try {
        const before = await this.getRegionalClient(region).send(
          new DescribeTableCommand({ TableName: tableName })
        );
        if (before.Table?.DeletionProtectionEnabled === true) {
          throwIfDeadlineExpired();
          flipSent = true;
          await this.sendReplicaDeletionProtection(
            tableName,
            region,
            false,
            logicalId,
            maskSecrets,
            {
              budget,
            }
          );
          flippedOff = true;
        }
      } catch (flipError) {
        if (enclosingDeadlineExpired()) {
          if (flipSent) flipped.push(region);
          await restoreFlipped('the --resource-timeout passed');
          rethrowIfDeadlineStopped(flipError);
        }
        if (isInterruptedWaitError(flipError)) {
          await restoreFlipped('the destroy was interrupted');
          throw flipError;
        }
        this.logger.debug(
          maskSecrets(
            `Could not disable DeletionProtectionEnabled on the ${region} replica of ${maskSecrets(tableName)}: ` +
              describeAwsFailure(flipError).detail
          )
        );
      }
      if (!flippedOff) continue;
      flipped.push(region);
      try {
        await this.waitForReplicaProtectionSettled(
          tableName,
          region,
          false,
          logicalId,
          maskSecrets,
          budget
        );
      } catch (waitError) {
        // The throttle wait runs even after Ctrl-C: a replica left unprotected costs more than 16
        // s.
        await restoreFlipped(
          isInterruptedWaitError(waitError)
            ? 'the destroy was interrupted'
            : 'its deletion-protection change did not settle'
        );
        throw waitError;
      }
    }
  }
  if (enclosingDeadlineExpired()) {
    await restoreFlipped('the --resource-timeout passed');
    throwIfDeadlineExpired();
  }
  try {
    await this.dynamoDBClient.send(
      new UpdateTableCommand({
        TableName: tableName,
        ...(regions.length > 0 && {
          ReplicaUpdates: regions.map((region) => ({ Delete: { RegionName: region } })),
        }),
        ...(witnessRegions.length > 0 && {
          GlobalTableWitnessUpdates: witnessRegions.map((region) => ({
            Delete: { RegionName: region },
          })),
        }),
      })
    );
  } catch (dropError) {
    await restoreFlipped('it could not be dropped');
    throw dropError;
  }
}

export interface BatchedReplicaTeardown {
  readonly tableName: string;
  readonly logicalId: string;
  readonly plan: ReplicaTeardownPlan;
  readonly tableIndexNames: readonly string[];
  readonly removeProtection: boolean;
  readonly budget: ElapsedBudget;
  readonly maskSecrets: SecretMasker;
  readonly progress: DeleteProgress;
  readonly droppedReplicaRegions: Set<string>;
  readonly targetsPending: Set<string>;
}

export async function dropAllReplicasAtOnce(
  this: DynamoDBGlobalTableProvider,
  teardown: BatchedReplicaTeardown
): Promise<void> {
  const { tableName, plan, budget, maskSecrets, progress } = teardown;
  for (const region of plan.dropRegions) {
    await this.applyAutoScalingDiff(
      tableName,
      'dynamodb:table:ReadCapacityUnits',
      {},
      undefined,
      this.getRegionalAutoScalingClient(region),
      undefined,
      budget,
      maskSecrets,
      progress
    );
    for (const indexName of teardown.tableIndexNames) {
      await this.applyAutoScalingDiff(
        tableName,
        'dynamodb:index:ReadCapacityUnits',
        {},
        undefined,
        this.getRegionalAutoScalingClient(region),
        indexName,
        budget,
        maskSecrets,
        progress
      );
    }
  }
  if (plan.dropRegions.length + plan.dropWitnessRegions.length > 0) {
    await this.dropReplicasForDelete(
      tableName,
      plan.dropRegions,
      plan.dropWitnessRegions,
      teardown.removeProtection,
      teardown.logicalId,
      budget,
      maskSecrets
    );
  }
  progress.stripped = true;
  // Record as soon as AWS takes the drop: a re-entered delete can no longer read these regions off
  // the table.
  for (const region of plan.replicaRegions) {
    teardown.droppedReplicaRegions.add(region);
    teardown.targetsPending.add(region);
  }
  for (const region of [...plan.replicaRegions, ...plan.witnessRegions]) {
    await this.waitForReplicaGone(
      tableName,
      region,
      teardown.logicalId,
      REPLICA_GONE_WAIT_ATTEMPTS,
      budget,
      maskSecrets
    );
  }
  for (const region of plan.replicaRegions) {
    await this.deregisterRemovedReplicaScalableTargets(tableName, region, {
      budget,
      maskSecrets,
      progress,
    });
    teardown.targetsPending.delete(region);
  }
}
