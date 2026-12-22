import { displayPhysicalId } from '../../provisioning/secret-physical-id.js';
import { safeMsg } from '../../utils/display-safe.js';
import { CdkdError } from '../../utils/error-handler.js';
import { markNonRetryable } from '../retryable-errors.js';
import { shownLogicalId } from './messages.js';
import { settledReadersWhy, type NewCopyReaders } from './replay-scope.js';
import { cdkdRemedy, proseQuoted } from '../../utils/pasteable-command.js';
import { heldCopyRemedy } from './credential-hold.js';
import { UNVERIFIED_COPY_REMEDY } from './replaced-survivor.js';
import type {
  HeldCredentialReaders,
  ResourceState,
  SupersededResourceRecord,
} from '../../types/state.js';

/**
 * Refuses a re-adopt when every reader still on the new copy holds its rotated credential: a
 * re-run cannot move them, so only `--orphan` keeps the new resource.
 */
export function refuseOverCredentialReaders(args: {
  readers: NewCopyReaders | undefined;
  holders: readonly string[];
  oldKind: string;
  logicalId: string;
  current: { resourceType: string; physicalId: string };
  mask: (text: string) => string;
}): void {
  const { readers, holders, oldKind, logicalId, current, mask } = args;
  const credential = new Set([
    ...(readers?.settledLanded ?? []),
    ...(readers?.settledUnconfirmed ?? []),
  ]);
  if (readers === undefined || !holders.every((id) => credential.has(id))) return;
  throw markNonRetryable(
    new CdkdError(
      safeMsg`Not re-adopting the ${oldKind} old ${shownLogicalId(logicalId)}: ` +
        safeMsg`${holders.map(shownLogicalId).join(', ')}, ${settledReadersWhy({ ...readers, settled: [...holders] })}, ` +
        safeMsg`still ${holders.length === 1 ? 'uses' : 'use'} its new resource (${mask(String(displayPhysicalId(current.resourceType, current.physicalId)))}), which the re-adopt would delete. ` +
        safeMsg`State and the rollback journal keep the new resource; re-run with --orphan for ${shownLogicalId(logicalId)} to keep it.`,
      'ROLLBACK_NEW_COPY_IN_USE'
    )
  );
}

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
  if (held !== undefined) return safeMsg`${heldCopyRemedy(current)}.`;
  return verifiable
    ? safeMsg`It is recorded as superseded; the next ${proseQuoted(cdkdRemedy('cdkd deploy'), '`')} deletes it once nothing uses it.`
    : safeMsg`${UNVERIFIED_COPY_REMEDY}.`;
}
