import {
  CreateSnapshotCommand,
  DescribeSnapshotsCommand,
  type EC2Client,
} from '@aws-sdk/client-ec2';
import { CdkdError } from '../../utils/error-handler.js';
import {
  EBS_FINAL_SNAPSHOT_TAG_KEY,
  PRE_DELETE_SNAPSHOT_POLL_INTERVAL_MS,
  PRE_DELETE_SNAPSHOT_TIMEOUT_MS,
  errMsg,
  failureSentence,
  finalSnapshotDelays,
  finalSnapshotFailure,
  finalSnapshotWaitStopped,
  startedAtOrAfter,
  type InfoLogger,
  type PreDeleteSnapshotOptions,
} from './shared.js';

/**
 * Margin for local clock lagging AWS, so an older attempt's snapshot is not reused. Applies only
 * to the attempt-start bound, not reuseStartedAtOrAfter.
 */
export const ATTEMPT_START_SKEW_MARGIN_MS = 5 * 60 * 1_000;

function isVolumeNotFound(error: unknown): boolean {
  const name = error instanceof Error ? error.name : '';
  return name === 'InvalidVolume.NotFound' || errMsg(error).includes('InvalidVolume.NotFound');
}

/**
 * Reuse a completed snapshot only if it started after this attempt began plus the skew margin.
 * Safe only for EBS, whose volume ids are never reused.
 */
export async function createEbsFinalSnapshot(
  client: EC2Client,
  volumeId: string,
  logicalId: string,
  logger: InfoLogger,
  options: PreDeleteSnapshotOptions = {}
): Promise<string | null> {
  let snapshotId: string | undefined;
  try {
    const existing = await client.send(
      new DescribeSnapshotsCommand({
        OwnerIds: ['self'],
        Filters: [
          { Name: `tag:${EBS_FINAL_SNAPSHOT_TAG_KEY}`, Values: [volumeId] },
          { Name: 'volume-id', Values: [volumeId] },
          { Name: 'status', Values: ['pending', 'completed'] },
        ],
      })
    );
    const bound = options.reuseStartedAtOrAfter;
    const completedBound =
      bound ?? (options.attemptStartedAt ?? Date.now()) + ATTEMPT_START_SKEW_MARGIN_MS;
    snapshotId = existing.Snapshots?.find((s) =>
      startedAtOrAfter(s.StartTime, s.State === 'pending' ? bound : completedBound)
    )?.SnapshotId;
    if (snapshotId) {
      logger.debug(
        `Reusing existing final snapshot ${snapshotId} for ${logicalId} (${volumeId}) from a previous destroy attempt`
      );
    }
  } catch (probeError) {
    logger.debug(`Final-snapshot reuse probe failed for ${volumeId}: ${errMsg(probeError)}`);
  }

  if (!snapshotId) {
    try {
      const created = await client.send(
        new CreateSnapshotCommand({
          VolumeId: volumeId,
          Description: `cdkd final snapshot for ${volumeId} (DeletionPolicy: Snapshot)`,
          TagSpecifications: [
            {
              ResourceType: 'snapshot',
              Tags: [{ Key: EBS_FINAL_SNAPSHOT_TAG_KEY, Value: volumeId }],
            },
          ],
        })
      );
      snapshotId = created.SnapshotId;
    } catch (createError) {
      if (isVolumeNotFound(createError)) {
        logger.debug(
          `Volume ${volumeId} no longer exists — skipping final snapshot for ${logicalId}`
        );
        return null;
      }
      const head = `Failed to create the final snapshot for ${logicalId} (${volumeId}) required by DeletionPolicy: Snapshot`;
      throw finalSnapshotFailure(
        `${head}: ${failureSentence(logger, head, createError)} The volume was NOT deleted.`,
        createError
      );
    }
  }
  if (!snapshotId) {
    throw new CdkdError(
      `CreateSnapshot for ${logicalId} (${volumeId}) returned no snapshot id. The volume was NOT deleted.`,
      'FINAL_SNAPSHOT_FAILED'
    );
  }

  logger.info(
    `Creating final snapshot ${snapshotId} for ${logicalId} (${volumeId}) — DeletionPolicy: Snapshot`
  );

  const deadline = Date.now() + PRE_DELETE_SNAPSHOT_TIMEOUT_MS;
  // EC2 is eventually consistent: a new snapshot id can 404 on the first polls.
  let notFoundPolls = 0;
  for (;;) {
    let state: string | undefined;
    try {
      const described = await client.send(
        new DescribeSnapshotsCommand({ SnapshotIds: [snapshotId] })
      );
      state = described.Snapshots?.[0]?.State;
      notFoundPolls = 0;
    } catch (pollError) {
      const name = pollError instanceof Error ? pollError.name : '';
      const isSnapshotNotFound =
        name === 'InvalidSnapshot.NotFound' ||
        errMsg(pollError).includes('InvalidSnapshot.NotFound');
      if (isSnapshotNotFound && ++notFoundPolls <= 24) {
        state = undefined;
      } else {
        // Wrap every poll error: delete heuristics match "not found" substrings and would drop a
        // live volume from state.
        const head = `Failed while waiting for final snapshot ${snapshotId} of ${logicalId} (${volumeId})`;
        throw finalSnapshotFailure(
          `${head}: ${failureSentence(logger, head, pollError)} The volume was NOT deleted; ` +
            `re-run the destroy (a snapshot still in progress is resumed, not duplicated).`,
          pollError
        );
      }
    }
    if (state === 'completed') {
      logger.info(`Final snapshot ${snapshotId} completed for ${logicalId} (${volumeId})`);
      return snapshotId;
    }
    if (state === 'error') {
      throw new CdkdError(
        `Final snapshot ${snapshotId} for ${logicalId} (${volumeId}) entered 'error' state. ` +
          `The volume was NOT deleted.`,
        'FINAL_SNAPSHOT_FAILED'
      );
    }
    if (Date.now() >= deadline) {
      throw new CdkdError(
        `Timed out waiting for final snapshot ${snapshotId} of ${logicalId} (${volumeId}) to ` +
          `complete. The volume was NOT deleted; the snapshot continues in AWS — re-run the ` +
          `destroy (a snapshot still in progress is resumed; once completed, the re-run ` +
          `takes a fresh one, which holds any writes since).`,
        'FINAL_SNAPSHOT_TIMEOUT'
      );
    }
    if (options.stop?.() === true) {
      throw finalSnapshotWaitStopped(snapshotId, logicalId, volumeId, 'volume');
    }
    await finalSnapshotDelays.sleep(PRE_DELETE_SNAPSHOT_POLL_INTERVAL_MS);
  }
}
