import { createOnlyCredentialAttributesOf } from '../../provisioning/create-only-credential-attributes.js';
import { journaledCredentialReads } from '../credential-reads.js';
import { mentionsMask, recordedSecrecyOf } from '../secret-redaction/recorded-secrecy.js';
import type {
  HeldCredentialHolder,
  HeldCredentialReaders,
  ResourceState,
} from '../../types/state.js';
import type { CompletedOperation, FailedOperation } from './types.js';

/** The remedy a kept copy held for its credential readers names; no trailing period. */
export const HELD_COPY_REMEDY =
  'cdkd keeps it in state. Change each reader named so it no longer reads the key (or remove it) ' +
  'and run `cdkd deploy`: once each has written another value or is gone, that deploy deletes the ' +
  'kept key; then rotate the key again for a new secret. Or delete the kept key in IAM yourself, ' +
  'and the next deploy drops it';

/**
 * The top-level properties any of `records` (or the `attempted` journal bag) does not record in the
 * clear: a recorded credential copy is always masked. `undefined` when none is readable.
 */
function maskedProperties(
  records: ReadonlyArray<ResourceState | undefined>,
  attempted: unknown
): string[] | undefined {
  const keys = new Set<string>();
  let readable = false;
  for (const record of records) {
    const bag = record?.properties;
    if (bag === null || typeof bag !== 'object') continue;
    readable = true;
    for (const key of Object.keys(bag)) {
      if (recordedSecrecyOf(record, { field: 'properties', key }) !== 'clear') keys.add(key);
    }
  }
  if (attempted !== null && typeof attempted === 'object') {
    readable = true;
    for (const [key, value] of Object.entries(attempted)) if (mentionsMask(value)) keys.add(key);
  }
  return readable ? [...keys].sort() : undefined;
}

/**
 * What a kept credential copy's superseded entry carries so a later deploy can prove each holder
 * moved off it. A reader that reads nothing of the copy holds nothing; one whose reads are unknown
 * is held without a position, which keeps the copy until it is gone.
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
    if (reads !== undefined) {
      return reads.map((read) => {
        const property = read.property ?? read.path?.[0];
        return {
          ...base,
          attribute: read.attribute,
          ...(read.path !== undefined && { path: [...read.path] }),
          ...(property !== undefined && { properties: [property] }),
        };
      });
    }
    if (record === undefined && failed === undefined) {
      // Not a resource of this stack (a nested Output's reader): only the copy's own absence releases it.
      return attributes.map((attribute) => ({ ...base, attribute }));
    }
    const masked = maskedProperties([record, failed?.previousState], failed?.attemptedProperties);
    if (masked !== undefined && masked.length === 0) return [];
    return attributes.map((attribute) => ({
      ...base,
      attribute,
      ...(masked !== undefined && { properties: masked }),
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

/** `later`, keeping every holder `earlier` named: a holder is never dropped once recorded. */
export function mergeHolds(
  earlier: HeldCredentialReaders | undefined,
  later: HeldCredentialReaders
): HeldCredentialReaders {
  if (earlier === undefined) return later;
  const key = (h: HeldCredentialHolder): string =>
    JSON.stringify([h.logicalId, h.attribute, h.path ?? null]);
  const seen = new Set(later.holders.map(key));
  return {
    ...later,
    holders: [...later.holders, ...earlier.holders.filter((h) => !seen.has(key(h)))],
  };
}
