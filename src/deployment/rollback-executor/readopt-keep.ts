import { safeMsg } from '../../utils/display-safe.js';
import { displayPhysicalId } from '../../provisioning/secret-physical-id.js';
import { CdkdError } from '../../utils/error-handler.js';
import { markNonRetryable } from '../retryable-errors.js';
import { type NewCopyReaders } from './replay-scope.js';
import { cdkdRemedy, proseQuoted } from '../../utils/pasteable-command.js';
import { heldCopyRemedy } from './credential-hold.js';
import { keptCopyIdentity, UNVERIFIED_COPY_REMEDY } from './replaced-survivor.js';
import { canRecordSuperseded } from '../superseded-resources.js';
import type { RollbackExecutorContext } from './types.js';
import { shownLogicalId } from './messages.js';
import type {
  HeldCredentialReaders,
  ResourceState,
  SupersededResourceRecord,
} from '../../types/state.js';

/** Records a re-adopt's kept new copy as superseded, held for its credential readers if any. */
export function recordKeep(
  readers: NewCopyReaders,
  logicalId: string,
  current: ResourceState,
  recorded: Partial<SupersededResourceRecord>
): SupersededResourceRecord {
  const held = readers.credentialHold?.();
  const entry: SupersededResourceRecord = {
    logicalId,
    supersededAt: Date.now(),
    state: current,
    ...recorded,
    ...(held !== undefined && { heldForCredentialReaders: held }),
  };
  readers.recordSuperseded!(entry);
  return entry;
}

export function keepRemedy(
  held: HeldCredentialReaders | undefined,
  verifiable: boolean,
  current: Pick<ResourceState, 'physicalId' | 'properties'>
): string {
  if (held !== undefined) return safeMsg`${heldCopyRemedy(current, held)}.`;
  return verifiable
    ? safeMsg`It is recorded as superseded; the next ${proseQuoted(cdkdRemedy('cdkd deploy'), '`')} deletes it once nothing uses it.`
    : safeMsg`${UNVERIFIED_COPY_REMEDY}.`;
}

/** Refuses, before anything changes, letting go of a Retain-left key a started reader may hold. */
export function refuseUnrecordableRetainedKey(
  readers: NewCopyReaders | undefined,
  logicalId: string,
  current: ResourceState
): void {
  const started = readers?.settledStarted ?? [];
  if (started.length === 0) return;
  if (readers!.recordSuperseded !== undefined && canRecordSuperseded(current, {})) return;
  throw markNonRetryable(
    new CdkdError(
      safeMsg`Not letting go of the new ${shownLogicalId(logicalId)} (${String(displayPhysicalId(current.resourceType, current.physicalId))}): ` +
        safeMsg`${started.map(shownLogicalId).join(', ')} may still read it, and cdkd cannot record it as kept. ` +
        `State and the rollback journal keep the new resource: ` +
        safeMsg`run ${proseQuoted(cdkdRemedy('cdkd deploy'), '`')} to go forward with it.`,
      'ROLLBACK_NEW_COPY_IN_USE'
    )
  );
}

/**
 * A Retain-left new key a started reader may hold stays tracked, else the rollback refuses;
 * `undefined` if no reader started or its copy cannot be verified.
 */
export async function holdRetainedNewKey(
  ctx: Pick<RollbackExecutorContext, 'providerRegistry' | 'region'>,
  readers: NewCopyReaders | undefined,
  logicalId: string,
  current: ResourceState
): Promise<string | undefined> {
  if (readers === undefined || (readers.settledStarted?.length ?? 0) === 0) return undefined;
  refuseUnrecordableRetainedKey(readers, logicalId, current);
  const { verifiable, recorded } = await keptCopyIdentity(
    ctx,
    current.resourceType,
    current.physicalId
  );
  if (!verifiable) return undefined;
  const held = recordKeep(readers, logicalId, current, recorded).heldForCredentialReaders;
  return (
    safeMsg`  Rollback: keeping the new ${shownLogicalId(logicalId)} tracked though UpdateReplacePolicy is Retain: ` +
    safeMsg`${readers.settledStarted!.map(shownLogicalId).join(', ')} may still read it. ` +
    keepRemedy(held, verifiable, current)
  );
}
