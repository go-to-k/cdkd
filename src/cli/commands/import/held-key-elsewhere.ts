import type { S3StateBackend } from '../../../state/s3-state-backend.js';
import { supersededResourcesOf } from '../../../deployment/superseded-resources.js';
import { deleteKeptKeyCommand } from '../../../deployment/stack-access-keys.js';
import { displayPhysicalId } from '../../../provisioning/secret-physical-id.js';
import { CdkdError } from '../../../utils/error-handler.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import { displayIdent, displayStackName, safeMsg } from '../../../utils/display-safe.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { pasteableCommand } from '../../../utils/pasteable-command.js';
import type { StackState } from '../../../types/state.js';
import type { ImportRow } from './types.js';

const ACCESS_KEY = 'AWS::IAM::AccessKey';
const READ_CONCURRENCY = 8;

type Backend = Pick<
  S3StateBackend,
  'listStacks' | 'getState' | 'listTopLevelPrefixes' | 'siblingAtPrefix'
> & { config: { prefix: string } };

interface Ref {
  prefix: string;
  stackName: string;
  region: string;
  backend: Pick<S3StateBackend, 'getState'>;
}

/**
 * Refuses importing an access key any other stack record in this state bucket, under any prefix,
 * holds: that stack could delete it. Reads other states only when an access key is imported.
 */
export async function refuseImportOfKeysHeldElsewhere(
  backend: Backend,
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
  const ownPrefix = backend.config.prefix;
  const refs: Ref[] = [];
  try {
    const prefixes = new Set([ownPrefix, ...(await backend.listTopLevelPrefixes())]);
    for (const prefix of prefixes) {
      const scoped = prefix === ownPrefix ? backend : await backend.siblingAtPrefix(prefix);
      for (const ref of await scoped.listStacks()) {
        // A legacy-layout record predates kept keys and names no region to read it under.
        if (ref.region === undefined) continue;
        if (
          prefix === ownPrefix &&
          ref.stackName === self.stackName &&
          ref.region === self.region
        ) {
          continue;
        }
        refs.push({ prefix, stackName: ref.stackName, region: ref.region, backend: scoped });
      }
    }
  } catch (error) {
    throw unreadable(imported[0]!, [], describeAwsFailure(error).detail);
  }
  const failed: Ref[] = [];
  let firstFailure: unknown;
  for (let at = 0; at < refs.length; at += READ_CONCURRENCY) {
    const batch = refs.slice(at, at + READ_CONCURRENCY);
    const reads = await Promise.allSettled(
      batch.map((ref) => ref.backend.getState(ref.stackName, ref.region))
    );
    reads.forEach((read, i) => {
      const ref = batch[i]!;
      if (read.status === 'rejected') {
        failed.push(ref);
        firstFailure ??= read.reason;
        return;
      }
      refuseRecorded(read.value?.state, ref);
    });
  }
  if (failed.length > 0) {
    throw unreadable(imported[0]!, failed, describeAwsFailure(firstFailure).detail);
  }

  function refuseRecorded(state: StackState | undefined, ref: Ref): void {
    const where =
      safeMsg`stack ${displayStackName(ref.stackName)} (${ref.region})` +
      (ref.prefix === ownPrefix ? '' : safeMsg` under state prefix ${displayIdent(ref.prefix)}`);
    const resources = state?.resources;
    for (const [logicalId, record] of Object.entries(
      resources !== null && typeof resources === 'object' ? resources : {}
    )) {
      const id = (record as { physicalId?: unknown } | undefined)?.physicalId;
      if (typeof id !== 'string' || !ids.has(id)) continue;
      if ((record as { resourceType?: unknown }).resourceType !== ACCESS_KEY) continue;
      throw refusal(
        id,
        safeMsg`is ${logicalId} of ${where}, which deletes it when that stack removes or replaces it. ` +
          `Leave it there, or have that stack forget it first: ${pasteableCommand('cdkd state orphan', [{ hole: 'stack' }, { flag: '--resource', hole: 'logical-id' }]).command}.`
      );
    }
    for (const entry of supersededResourcesOf(state)) {
      const id = entry.state.physicalId;
      if (!ids.has(id) || entry.state.resourceType !== ACCESS_KEY) continue;
      throw refusal(
        id,
        entry.heldForCredentialReaders !== undefined
          ? safeMsg`is kept by ${where} for resources that may still read it. ` +
              `Leave it there, or move those readers off it and delete it with ${deleteKeptKeyCommand(entry.state)}.`
          : safeMsg`is a replaced copy ${where} deletes at its next deploy. Leave it there.`
      );
    }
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

  function unreadable(row: ImportRow, stacks: readonly Ref[], detail: string): CdkdError {
    const named = stacks.map(
      (ref) =>
        safeMsg`${displayStackName(ref.stackName)} (${ref.region}` +
        (ref.prefix === ownPrefix ? ')' : safeMsg`, state prefix ${displayIdent(ref.prefix)})`)
    );
    const repair =
      stacks.length === 0
        ? 'Retry once the state bucket can be listed.'
        : `Inspect each with ${pasteableCommand('cdkd state show', [{ hole: 'stack' }, { flag: '--stack-region', hole: 'region' }]).command} ` +
          `(with --state-prefix for another prefix), repair or remove the unreadable record, then retry.`;
    return markNonRetryable(
      new CdkdError(
        safeMsg`Not importing ${row.logicalId}: cdkd could not read ` +
          (stacks.length === 0 ? 'the state bucket listing' : `the state of ${named.join(', ')}`) +
          ` to check that no other stack records this access key (${detail}). ${nothing} ${repair}`,
        'IMPORT_HELD_ACCESS_KEY_UNVERIFIED'
      )
    );
  }
}
