/**
 * A revert must not re-add a key whose removal the forward update never sent; handlers can refuse
 * the re-send as immutable.
 */
import { ccKeptRemovalKeysToOmit } from './cc-top-level-removals.js';
import type { UpdateContext } from '../types/resource.js';
import { getLogger } from '../utils/logger.js';
import { safeMsg } from '../utils/display-safe.js';

export function ccUnsentRemovalReaddKeys(
  resourceType: string,
  restored: Readonly<Record<string, unknown>>,
  failed: Readonly<Record<string, unknown>> | undefined,
  context: Pick<UpdateContext, 'replayingState'> | undefined
): ReadonlySet<string> {
  if (context?.replayingState !== true || failed === undefined) return new Set();
  return ccKeptRemovalKeysToOmit(resourceType, failed, restored);
}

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
