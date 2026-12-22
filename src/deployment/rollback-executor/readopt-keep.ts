import { safeMsg } from '../../utils/display-safe.js';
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
): HeldCredentialReaders | undefined {
  const held = readers.credentialHold?.();
  readers.recordSuperseded!({
    logicalId,
    supersededAt: Date.now(),
    state: current,
    ...recorded,
    ...(held !== undefined && { heldForCredentialReaders: held }),
  });
  return held;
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

/** A Retain-left new key a started reader may hold stays tracked; `undefined` if not recorded. */
export async function holdRetainedNewKey(
  ctx: Pick<RollbackExecutorContext, 'providerRegistry' | 'region'>,
  readers: NewCopyReaders | undefined,
  logicalId: string,
  current: ResourceState
): Promise<string | undefined> {
  if (readers === undefined || (readers.settledStarted?.length ?? 0) === 0) return undefined;
  if (readers.recordSuperseded === undefined || !canRecordSuperseded(current, {})) return undefined;
  const { verifiable, recorded } = await keptCopyIdentity(
    ctx,
    current.resourceType,
    current.physicalId
  );
  if (!verifiable) return undefined;
  const held = recordKeep(readers, logicalId, current, recorded);
  return (
    safeMsg`  Rollback: keeping the new ${shownLogicalId(logicalId)} tracked though UpdateReplacePolicy is Retain: ` +
    safeMsg`${readers.settledStarted!.map(shownLogicalId).join(', ')} may still read it. ` +
    keepRemedy(held, verifiable, current)
  );
}
