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
 * The regions `delete()` must remove before `DeleteTable`, read from the
 * pre-delete `DescribeTable`: every replica but the local one, and every
 * witness. `batched` is set for a table in multi-Region strong consistency
 * (go-to-k/cdkd#8541): DynamoDB refuses to remove one of its replicas alone
 * ("Deletion of only one table replica is not supported for global tables
 * with MultiRegionConsistency set to STRONG", or "does not include all
 * witnesses" beside a witness), so they all go in ONE `UpdateTable`. Decided
 * on the live table, not the record: a record can be missing (an interrupted
 * create) or older than the table's mode.
 */
export interface ReplicaTeardownPlan {
  /** Every other replica and witness region: waited out, then cleaned up. */
  readonly replicaRegions: readonly string[];
  readonly witnessRegions: readonly string[];
  /**
   * Those still to drop: one already `DELETING` (an earlier attempt's drop,
   * re-entered) is waited out, never dropped again.
   */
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
    // Only with something to drop: DynamoDB refuses an empty `ReplicaUpdates`,
    // and a re-entered delete can find a strong table already stripped.
    batched:
      (table?.MultiRegionConsistency === 'STRONG' || witnessRegions.length > 0) &&
      replicaRegions.length + witnessRegions.length > 0,
  };
}

/**
 * `delete()`'s cross-region replica drop: the replicas in `regions` and the
 * witnesses in `witnessRegions`, in ONE `UpdateTable`. The per-replica path
 * passes one region and no witness; a multi-Region strong consistency table
 * passes all of them (go-to-k/cdkd#8541). Under `--remove-protection` each
 * replica's own deletion protection (go-to-k/cdkd#5355) is turned off first,
 * the same flag the local table's flip honours; without the flag AWS refuses a
 * protected replica's drop and that refusal propagates, as the local table's
 * `DeleteTable` refusal does. A witness has no deletion protection.
 *
 * Observe-then-flip like the local flip (issue #1978): only a guard that was
 * ON and that this call turned off is put back, and only when AWS refused the
 * drop (or the wait before it failed); once the drop is accepted the replicas
 * are on their way out.
 */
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
      // go-to-k/cdkd#8837: a guard restore must finish even past the
      // per-resource deadline, or the replica is left unprotected.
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
          // go-to-k/cdkd#8837: the catch below puts back the earlier regions' flips.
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
        // go-to-k/cdkd#8837: the deadline stops the destroy here, never the
        // best-effort path to the drop below: what this call turned off (this
        // region's flip included, which may have landed) is put back first.
        if (enclosingDeadlineExpired()) {
          if (flipSent) flipped.push(region);
          await restoreFlipped('the --resource-timeout passed');
          rethrowIfDeadlineStopped(flipError);
        }
        // A Ctrl-C in the wait before the write stops the destroy; what this
        // call already turned off is put back.
        if (isInterruptedWaitError(flipError)) {
          await restoreFlipped('the destroy was interrupted');
          throw flipError;
        }
        // Best-effort like the local flip: a guard left on makes the drop
        // below refuse, and that refusal is what the user sees.
        this.logger.debug(
          maskSecrets(
            `Could not disable DeletionProtectionEnabled on the ${region} replica of ${maskSecrets(tableName)}: ` +
              describeAwsFailure(flipError).detail
          )
        );
      }
      if (!flippedOff) continue;
      flipped.push(region);
      // Outside the best-effort catch: the source refuses the drop until the
      // change settles, and a wait that runs out or is interrupted must stop
      // the delete, with every guard this call turned off put back first.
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
        // The throttle wait runs even after a Ctrl-C: a replica left
        // unprotected costs more than 16 s.
        await restoreFlipped(
          isInterruptedWaitError(waitError)
            ? 'the destroy was interrupted'
            : 'its deletion-protection change did not settle'
        );
        throw waitError;
      }
    }
  }
  // go-to-k/cdkd#8837: no drop once the deadline has fired (a flip wait may
  // have crossed it); the guards this call turned off are put back.
  if (enclosingDeadlineExpired()) {
    await restoreFlipped('the --resource-timeout passed');
    throwIfDeadlineExpired();
  }
  try {
    await this.dynamoDBClient.send(
      new UpdateTableCommand({
        TableName: tableName,
        // DynamoDB refuses an empty list (minimum length 1).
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

/** What {@link dropAllReplicasAtOnce} needs from `delete()`. */
export interface BatchedReplicaTeardown {
  readonly tableName: string;
  readonly logicalId: string;
  readonly plan: ReplicaTeardownPlan;
  readonly tableIndexNames: readonly string[];
  readonly removeProtection: boolean;
  readonly budget: ElapsedBudget;
  readonly maskSecrets: SecretMasker;
  readonly progress: DeleteProgress;
  /** go-to-k/cdkd#5699: each region whose replica this delete dropped. */
  readonly droppedReplicaRegions: Set<string>;
  /** The dropped regions whose leftover scaling targets are not deregistered yet. */
  readonly targetsPending: Set<string>;
}

/**
 * go-to-k/cdkd#8541: a multi-Region strong consistency table's teardown, the
 * batched twin of `delete()`'s per-replica loop and the same steps in the same
 * order: each replica region's read auto-scaling first, then the ONE drop of
 * every replica and witness, then, per region, the wait for it to leave the
 * table and the deregistration of what DynamoDB registered there (the write
 * target survives the replica, #5581). A witness holds no auto-scaling.
 */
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
  // Recorded as soon as AWS took the drop: a wait failing below must not lose
  // a region a re-entered delete can no longer read off the table.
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
