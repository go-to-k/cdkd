import {
  crossRunIdentities,
  crossRunIdentityMatches,
  noteLinkSkip,
} from './recreated-copy-vouch.js';
import { readLiveIdentity, RECREATED_COPY_READ_TIMEOUT_MS } from './recreated-copy-read.js';
import { recordRollbackSkip, shownLogicalId } from './messages.js';
import { cdkdRemedy } from '../../utils/pasteable-command.js';
import { safeMsg } from '../../utils/display-safe.js';
import { displayPhysicalId } from '../../provisioning/secret-physical-id.js';
import type { ReplayOpScope } from './replay-scope.js';
import { markNonRetryable } from '../retryable-errors/marks.js';
import type { CompletedOperation } from './types.js';
import type { ReplayMoves } from './plan/classify.js';
import type { ResourceState } from '../../types/state.js';
import { physicalIdIsIdentity } from '../recorded-identity-attributes.js';

const CROSS_RUN_IDENTITY_SKIP_CAUSE =
  'AWS no longer answers the identity of the copy an earlier run of this rollback re-created (ids are reused)';

/**
 * Only an earlier run's link allows this step on `physicalId` (#9741, #9445): read the identity AWS
 * answers for it now, and skip, keeping the journal, unless it is the one the link vouched on.
 * Call it right before the step's first send.
 */
/** Whether a step on `physicalId` reads AWS for an identity an earlier run's link vouched on. */
export function readsCrossRunIdentity(logicalId: string, physicalId: string): boolean {
  return crossRunIdentities(logicalId, physicalId) !== undefined;
}

export async function skipUnlessCrossRunIdentity(
  s: Pick<ReplayOpScope, 'op' | 'ctx' | 'secrets' | 'logger'> &
    Parameters<typeof recordRollbackSkip>[0],
  physicalId: string
): Promise<boolean> {
  const { op, ctx, secrets, logger, mask } = s;
  if (!readsCrossRunIdentity(op.logicalId, physicalId)) return false;
  const live = await readLiveIdentity(
    { op, ctx, secrets },
    op.resourceType,
    physicalId,
    RECREATED_COPY_READ_TIMEOUT_MS
  );
  if (crossRunIdentityMatches(op.logicalId, physicalId, live)) return false;
  logger.warn(
    safeMsg`  ⚠ Rollback: Skipping ${shownLogicalId(op.logicalId)} at ${mask(String(displayPhysicalId(op.resourceType, physicalId)))}: ${CROSS_RUN_IDENTITY_SKIP_CAUSE}. ` +
      safeMsg`Settle it with ${cdkdRemedy('cdkd deploy')} or ${cdkdRemedy('cdkd destroy')}.`
  );
  recordRollbackSkip(s, op, CROSS_RUN_IDENTITY_SKIP_CAUSE);
  noteLinkSkip(ctx, op.logicalId);
  return true;
}

/**
 * The step landed on a copy a re-create made, which a later run takes as an earlier run's: stamp it
 * as `maskedValuesLeft` does, so a re-run whose record already holds the restored values takes it as
 * done instead of skipping it. An id AWS minted needs none: classify never gates it on a link.
 */
export function noteRevertOnRecreatedCopy(
  op: CompletedOperation,
  record: ResourceState,
  moves: ReplayMoves | undefined
): void {
  const { physicalId, resourceType } = record;
  if (typeof physicalId !== 'string') return;
  if (physicalIdIsIdentity(resourceType, physicalId, record.provisionedBy ?? 'sdk')) return;
  if (
    crossRunIdentities(op.logicalId, physicalId) !== undefined ||
    moves?.recreatedCopy?.(op.logicalId, physicalId) === true
  ) {
    op.maskedValuesLeft ??= [];
  }
}

const SKIPPED = Symbol('cross-run identity skip');

/**
 * The same read, before every attempt of a send (a retry's backoff is a window for reuse): on a
 * mismatch it records the skip and throws, so `crossRunIdentitySkipped` turns the throw into a skip.
 */
export function crossRunIdentityBeforeSend(
  s: Parameters<typeof skipUnlessCrossRunIdentity>[0],
  physicalId: string
): (() => Promise<void>) | undefined {
  if (!readsCrossRunIdentity(s.op.logicalId, physicalId)) return undefined;
  return async () => {
    if (await skipUnlessCrossRunIdentity(s, physicalId)) {
      throw markNonRetryable(
        Object.assign(new Error('skipped: ids are reused'), { [SKIPPED]: true })
      );
    }
  };
}

export function crossRunIdentitySkipped(error: unknown): boolean {
  return error instanceof Error && (error as { [SKIPPED]?: boolean })[SKIPPED] === true;
}
