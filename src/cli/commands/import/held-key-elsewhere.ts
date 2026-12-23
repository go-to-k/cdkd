import {
  describeStateRef,
  readAccessKeyRecords,
  unreadableStatesText,
  type KeyRecordsBackend,
} from '../../../deployment/access-key-records.js';
import { deleteKeptKeyCommand } from '../../../deployment/stack-access-keys.js';
import { displayPhysicalId } from '../../../provisioning/secret-physical-id.js';
import { CdkdError } from '../../../utils/error-handler.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { pasteableCommand } from '../../../utils/pasteable-command.js';
import type { ImportRow } from './types.js';

const ACCESS_KEY = 'AWS::IAM::AccessKey';

/**
 * Refuses importing an access key any other stack record in this state bucket, under any prefix,
 * holds: that stack could delete it. Reads other states only when an access key is imported.
 */
export async function refuseImportOfKeysHeldElsewhere(
  backend: KeyRecordsBackend,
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
  const read = await readAccessKeyRecords(
    backend,
    ids,
    // The stack's own retained.json and journal are read like any other's: an export moves its
    // kept keys there, and its journal keeps a rotated key until the rollback records it.
    (ref) =>
      ref.ownPrefix &&
      ref.retained !== true &&
      ref.journal !== true &&
      ref.stackName === self.stackName &&
      ref.region === self.region
  );
  // A key a destroy's `retained.json` kept is no stack's any more: importing it is how it is
  // taken back. One kept there for readers, or in a journal (its rollback orphans it), is held.
  const records = read.records.filter((r) => !(r.ref.retained === true && r.kind === 'retained'));
  const scan = { ...read, records };
  const hit = scan.records[0];
  if (hit !== undefined) {
    const where = describeStateRef(hit.ref);
    throw refusal(
      hit.keyId,
      hit.kind === 'current'
        ? safeMsg`is ${hit.logicalId} of ${where}, which deletes it when that stack removes or replaces it. ` +
            `Leave it there, or have that stack forget it first: ${pasteableCommand('cdkd state orphan', [{ hole: 'stack' }, { flag: '--resource', hole: 'logical-id' }]).command}.`
        : hit.kind === 'kept'
          ? safeMsg`is kept by ${where} for resources that may still read it. ` +
            `Leave it there, or move those readers off it and delete it with ${deleteKeptKeyCommand(hit.record)}.`
          : hit.ref.journal === true
            ? safeMsg`is ${hit.logicalId}, a failed create in the rollback journal of ${where} that its rollback leaves in AWS under a Retain policy and records again. Leave it there.`
            : hit.kind === 'retained'
              ? safeMsg`is ${hit.logicalId}, which a rollback of ${where} left in AWS under a Retain policy and a later deploy of that stack may adopt again. Leave it there.`
              : safeMsg`is a replaced copy ${where} deletes at its next deploy. Leave it there.`
    );
  }
  if (scan.unreadable !== undefined) {
    const row = imported[0]!;
    const { what, repair } = unreadableStatesText(scan.unreadable.stacks);
    throw markNonRetryable(
      new CdkdError(
        safeMsg`Not importing ${row.logicalId}: cdkd could not read ` +
          `${what} to check that no other stack records this access key (${scan.unreadable.detail}). ${nothing} ${repair}`,
        'IMPORT_HELD_ACCESS_KEY_UNVERIFIED'
      )
    );
  }

  function refusal(id: string, why: string): CdkdError {
    const row = imported.find((r) => r.physicalId === id)!;
    return markNonRetryable(
      new CdkdError(
        safeMsg`Not importing ${row.logicalId}: its access key ${displayPhysicalId(ACCESS_KEY, id)} ` +
          `${why} ${nothing}`,
        'IMPORT_HELD_ACCESS_KEY'
      )
    );
  }
}
