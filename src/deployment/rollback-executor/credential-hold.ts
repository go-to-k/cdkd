import { createOnlyCredentialAttributesOf } from '../../provisioning/create-only-credential-attributes.js';
import { journaledCredentialReads } from '../credential-reads.js';
import type {
  HeldCredentialHolder,
  HeldCredentialReaders,
  ResourceState,
} from '../../types/state.js';
import type { CompletedOperation, FailedOperation } from './types.js';

/** The remedy a kept copy held for its credential readers names; no trailing period. */
export const HELD_COPY_REMEDY =
  'cdkd keeps it in state, and a later `cdkd deploy` deletes it only once each reader is shown ' +
  'to read another value: rotate the key again, or update the reader that still uses it';

/**
 * What a kept credential copy's superseded entry carries so a later deploy can prove each holder
 * moved off it. A holder with no journaled position stays unprovable, which keeps the copy.
 */
export function credentialHoldFor(
  target: CompletedOperation,
  holderIds: readonly string[],
  failedOperations: readonly FailedOperation[] | undefined,
  stateResources: Record<string, ResourceState>
): HeldCredentialReaders | undefined {
  const attributes = createOnlyCredentialAttributesOf(target.resourceType);
  if (attributes.length === 0) return undefined;
  const holders = holderIds.flatMap((id): HeldCredentialHolder[] => {
    const failed = failedOperations?.find((op) => op.logicalId === id);
    const record = Object.hasOwn(stateResources, id) ? stateResources[id] : undefined;
    const resourceType = failed?.resourceType ?? record?.resourceType;
    const physicalId =
      failed?.physicalId ?? failed?.previousState?.physicalId ?? record?.physicalId;
    const provisionedBy =
      failed?.provisionedBy ?? failed?.previousState?.provisionedBy ?? record?.provisionedBy;
    const base = {
      logicalId: id,
      ...(typeof resourceType === 'string' && { resourceType }),
      ...(typeof physicalId === 'string' && physicalId !== '' && { physicalId }),
      ...(provisionedBy !== undefined && { provisionedBy }),
    };
    const reads =
      failed === undefined
        ? undefined
        : journaledCredentialReads(failed)?.filter((read) => read.producer === target.logicalId);
    if (reads === undefined || reads.length === 0) {
      return attributes.map((attribute) => ({ ...base, attribute }));
    }
    return reads.map((read) => ({
      ...base,
      attribute: read.attribute,
      ...(read.path !== undefined && { path: [...read.path] }),
    }));
  });
  if (holders.length === 0) return undefined;
  return {
    macs: { ...(target.newCredentialMacs ?? {}) },
    ...(target.newCredentialMacBinding !== undefined && {
      binding: { ...target.newCredentialMacBinding },
    }),
    holders,
  };
}
