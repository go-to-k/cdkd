import { isCustomResourceType } from '../../provisioning/custom-resource-secure-references.js';
import { mayNameCopy, type CopyRef } from './registry-identity.js';
import { isCopy } from './moved-id-readers.js';
import type { MovedIdCleanupQueue } from './replay-moved-id-cleanup.js';

/** The logical ids naming the target's resource: its own, and any whose record, entry or row may. */
export function aliasesOf(
  queue: Pick<MovedIdCleanupQueue, 'leftLiveReaders'> &
    Partial<Pick<MovedIdCleanupQueue, 'records' | 'listedCopies'>>,
  target: CopyRef & { readonly logicalId: string }
): Set<string> {
  // A custom resource's id is its handler's to mint, per logical id as it likes: another logical
  // id answering the same one is no evidence it is the same resource.
  if (isCustomResourceType(target.resourceType)) return new Set([target.logicalId]);
  return new Set([
    target.logicalId,
    ...Object.entries(queue.records ?? {})
      .filter(([, record]) => mayNameCopy(record, target))
      .map(([id]) => id),
    ...queue.leftLiveReaders
      .filter((r) => isCopy(r) && mayNameCopy(r.record, target))
      .map((r) => r.logicalId),
    ...(queue.listedCopies?.() ?? [])
      .filter((row) => mayNameCopy(row.state, target))
      .map((row) => row.logicalId),
  ]);
}
