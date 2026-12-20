/**
 * A rollback revert of a removal cdkd never sent (#8040 batch 11, #8765).
 *
 * A forward Cloud Control update leaves out of its patch every measured
 * `kept-cfn-parity` + `omitRemoval` key the template removed
 * ({@link ccKeptRemovalKeysToOmit}): AWS keeps the value, as under
 * CloudFormation. A revert of that update (the rollback's `revert` and
 * `revert-failed-update` arms, `UpdateContext.replayingState`) hands the
 * restored record as the desired side and the failed one as the previous
 * side, so the key comes back as an `add`. Nothing was removed, so there is
 * nothing to restore, and a handler can refuse the re-send: the RDS handler
 * answers "Resource is immutable" for a restored instance's
 * `DBClusterSnapshotIdentifier`, a key its read model never holds. The
 * revert restores the record only: the key leaves both sides of the patch
 * whenever the forward update would have omitted its removal, which is
 * {@link ccKeptRemovalKeysToOmit} with the two sides swapped.
 */
import { ccKeptRemovalKeysToOmit } from './cc-top-level-removals.js';
import type { UpdateContext } from '../types/resource.js';
import { getLogger } from '../utils/logger.js';
import { safeMsg } from '../utils/display-safe.js';

/**
 * The keys a revert leaves out: each omitted-removal key the restored bag
 * declares and the failed bag lacks, in the measured shape. Empty off a
 * revert. Sorted.
 */
export function ccUnsentRemovalReaddKeys(
  resourceType: string,
  restored: Readonly<Record<string, unknown>>,
  failed: Readonly<Record<string, unknown>> | undefined,
  context: Pick<UpdateContext, 'replayingState'> | undefined
): ReadonlySet<string> {
  if (context?.replayingState !== true || failed === undefined) return new Set();
  return ccKeptRemovalKeysToOmit(resourceType, failed, restored);
}

/**
 * Drops {@link ccUnsentRemovalReaddKeys} from a revert's clean desired bag.
 * The failed side lacks them already, so no op names them.
 */
export function dropUnsentReadds(
  resourceType: string,
  context: Pick<UpdateContext, 'replayingState'> | undefined,
  restored: Readonly<Record<string, unknown>>,
  failed: Readonly<Record<string, unknown>> | undefined,
  cleanRestored: Record<string, unknown>
): void {
  const keys = [...ccUnsentRemovalReaddKeys(resourceType, restored, failed, context)];
  for (const key of keys) delete cleanRestored[key];
  if (keys.length > 0) {
    getLogger().debug(
      safeMsg`Revert restores the record only for ${keys.join(', ')}: the failed update never sent its removal (#8765)`
    );
  }
}
