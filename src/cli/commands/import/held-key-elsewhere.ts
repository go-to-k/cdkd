import type { S3StateBackend } from '../../../state/s3-state-backend.js';
import { supersededResourcesOf } from '../../../deployment/superseded-resources.js';
import { deleteKeptKeyCommand } from '../../../deployment/stack-access-keys.js';
import { displayPhysicalId } from '../../../provisioning/secret-physical-id.js';
import { CdkdError } from '../../../utils/error-handler.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import { displayStackName, safeMsg } from '../../../utils/display-safe.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import type { ImportRow } from './types.js';

const ACCESS_KEY = 'AWS::IAM::AccessKey';
const READ_CONCURRENCY = 8;

/**
 * Refuses importing an access key another stack in this state bucket keeps for its readers: the
 * importing stack could then delete it. Reads other states only when an access key is imported.
 */
export async function refuseImportOfKeysHeldElsewhere(
  backend: Pick<S3StateBackend, 'listStacks' | 'getState'>,
  rows: readonly ImportRow[],
  self: { stackName: string; region: string }
): Promise<void> {
  const imported = rows.filter(
    (row) =>
      row.outcome === 'imported' &&
      row.resourceType === ACCESS_KEY &&
      typeof row.physicalId === 'string' &&
      row.physicalId !== ''
  );
  if (imported.length === 0) return;
  const ids = new Set(imported.map((row) => row.physicalId!));
  const nothing = 'Nothing was imported and cdkd state was not written for it.';
  let refs: Awaited<ReturnType<S3StateBackend['listStacks']>>;
  try {
    refs = await backend.listStacks();
  } catch (error) {
    throw unreadable(
      imported[0]!,
      ['(the state bucket listing)'],
      describeAwsFailure(error).detail
    );
  }
  // A legacy-layout record predates the held-key record, so it cannot hold one.
  const others = refs.filter(
    (ref): ref is { stackName: string; region: string } =>
      ref.region !== undefined && !(ref.stackName === self.stackName && ref.region === self.region)
  );
  const failed: string[] = [];
  let firstFailure: unknown;
  for (let at = 0; at < others.length; at += READ_CONCURRENCY) {
    const batch = others.slice(at, at + READ_CONCURRENCY);
    const reads = await Promise.allSettled(
      batch.map((ref) => backend.getState(ref.stackName, ref.region))
    );
    reads.forEach((read, i) => {
      const ref = batch[i]!;
      if (read.status === 'rejected') {
        failed.push(`${displayStackName(ref.stackName)} (${ref.region})`);
        firstFailure ??= read.reason;
        return;
      }
      for (const entry of supersededResourcesOf(read.value?.state)) {
        if (entry.heldForCredentialReaders === undefined) continue;
        const id = entry.state.physicalId;
        if (!ids.has(id)) continue;
        const row = imported.find((r) => r.physicalId === id)!;
        throw markNonRetryable(
          new CdkdError(
            safeMsg`Not importing ${row.logicalId}: its access key ${displayPhysicalId(ACCESS_KEY, id)} is kept by stack ` +
              safeMsg`${displayStackName(ref.stackName)} (${ref.region}) for resources that may still read it. ${nothing} ` +
              `Leave it there, or move those readers off it and delete it with ${deleteKeptKeyCommand(entry.state)}.`,
            'IMPORT_HELD_ACCESS_KEY'
          )
        );
      }
    });
  }
  if (failed.length > 0) {
    throw unreadable(imported[0]!, failed, describeAwsFailure(firstFailure).detail);
  }

  function unreadable(row: ImportRow, stacks: string[], detail: string): CdkdError {
    return markNonRetryable(
      new CdkdError(
        safeMsg`Not importing ${row.logicalId}: cdkd could not read ${stacks.join(', ')} to check that no other stack ` +
          `keeps this access key for its readers (${detail}). ${nothing} Retry once those records can be read.`,
        'IMPORT_HELD_ACCESS_KEY_UNVERIFIED'
      )
    );
  }
}
