import { displayPhysicalId } from '../../provisioning/secret-physical-id.js';
import { createOnlyCredentialAttributesOf } from '../../provisioning/create-only-credential-attributes.js';
import type { ResourceState, SupersededResourceRecord } from '../../types/state.js';
import type { Logger } from '../../types/config.js';
import { displayIdent, safeMsg } from '../../utils/display-safe.js';
import { getNestedCleanupQueue, type NestedCleanupQueue } from '../nested-cleanup-scope.js';
import { secretResendOf } from '../secret-resends.js';

/** The resources that may still hold an earlier secret of `producer`: nothing sent them its new one. */
function owedReadersOf(producer: string, live: Readonly<Record<string, ResourceState>>): string[] {
  return Object.entries(live).flatMap(([reader, record]) => {
    const marks: unknown = record?.secretResends;
    if (marks === null || typeof marks !== 'object') return [];
    if (!Array.isArray(record.dependencies) || !record.dependencies.includes(producer)) return [];
    const owed = Object.keys(marks).some((key) => {
      const producers = secretResendOf(record, key)?.producers;
      return producers === undefined || producers.includes(producer);
    });
    return owed ? [reader] : [];
  });
}

/** Call before the clean-ups below a stack run: which nested stacks supply a reader left behind. */
export function noteOwedNestedStacks(
  stackName: string,
  live: Readonly<Record<string, ResourceState>>,
  queue: NestedCleanupQueue | undefined = getNestedCleanupQueue()
): void {
  for (const [id, record] of Object.entries(live)) {
    if (record?.resourceType !== 'AWS::CloudFormation::Stack') continue;
    const readers = owedReadersOf(id, live);
    if (readers.length > 0) queue?.owedReaders.set(`${stackName}~${id}`, readers);
  }
}

/** The old copies of a credential among `carried` that a reader may still use: they are not deleted. */
export function owedCredentialCopies(
  carried: readonly SupersededResourceRecord[],
  live: Readonly<Record<string, ResourceState>>,
  readersAbove: readonly string[],
  logger: Pick<Logger, 'info'>
): SupersededResourceRecord[] {
  return carried.filter((entry) => {
    const { resourceType, physicalId } = entry.state ?? {};
    if (
      entry.heldForCredentialReaders !== undefined ||
      createOnlyCredentialAttributesOf(resourceType).length === 0
    ) {
      return false;
    }
    const readers = [...owedReadersOf(entry.logicalId, live), ...readersAbove];
    if (readers.length === 0) return false;
    logger.info(
      safeMsg`  Old ${displayIdent(entry.logicalId)} (${displayPhysicalId(resourceType, physicalId)}) was not deleted: ${readers.map((id) => displayIdent(id)).join(', ')} may still use its secret. The deploy that sends the new one deletes it`
    );
    return true;
  });
}
