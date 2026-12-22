import { safeMsg } from '../../utils/display-safe.js';
import { type NewCopyReaders } from './replay-scope.js';
import { cdkdRemedy, proseQuoted } from '../../utils/pasteable-command.js';
import { heldCopyRemedy } from './credential-hold.js';
import { UNVERIFIED_COPY_REMEDY } from './replaced-survivor.js';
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
