import {
  carriesDynamicReference,
  isImpossibleEmptyStoredAttribute,
  isStalePlaceholderArnAttribute,
} from '../../deployment/intrinsic-function-resolver.js';
import { isAlwaysLiveAttribute } from '../../deployment/intrinsic-resolver/getatt.js';
import { carriesSecretMask, SECRET_MASK } from '../../deployment/secret-redaction.js';
import type { ResourceState } from '../../types/state.js';
import { isSecretValuedAttribute, isSensitiveAttributeName } from '../../utils/stringify.js';
import { isCustomResourceType } from '../../provisioning/custom-resource-secure-references.js';
import { isReadableBag } from '../../types/state.js';
import { isReadableResourceEntry } from '../../state/malformed-resources-bag.js';
import { containsSecretDynamicReference } from '../outputs-diff/values.js';
import { secretPhysicalIdSegment } from '../../provisioning/secret-physical-id.js';

export const UNREADABLE_ORPHAN_RECORD_REASON =
  "the orphaned resource's state record is not a readable resource record (not an object, " +
  'no resource type, or no physical id), so nothing in it can be substituted';

/**
 * Also requires physicalId: every live value the fetcher produces derives from it, and cached
 * values of a record without one cannot be trusted.
 */
export function isResolvableOrphanRecord(entry: unknown): boolean {
  if (!isReadableResourceEntry(entry)) return false;
  const physicalId = (entry as { physicalId?: unknown }).physicalId;
  return typeof physicalId === 'string' && physicalId !== '';
}

function carriesSensitiveNamedLeaf(value: unknown): boolean {
  if (value === null || typeof value !== 'object') return false;
  return Object.entries(value).some(
    ([key, leaf]) => isSensitiveAttributeName(key) || carriesSensitiveNamedLeaf(leaf)
  );
}

/**
 * Never serve a mask, a `{{resolve:...}}` or a possible secret plaintext: the value is persisted
 * and printed.
 */
export function servableRecordedAttribute(
  orphan: ResourceState,
  attribute: string
): { served: true; value: unknown } | { served: false } {
  if (
    isAlwaysLiveAttribute(orphan.resourceType, attribute) ||
    isSensitiveAttributeName(attribute) ||
    isCustomResourceType(orphan.resourceType) ||
    isSecretValuedAttribute(orphan.resourceType, attribute)
  ) {
    return { served: false };
  }
  const bag: unknown = orphan.attributes;
  if (bag === undefined || !isReadableBag(bag)) return { served: false };
  const attributes = bag as Record<string, unknown>;
  const stored = Object.hasOwn(attributes, attribute) ? attributes[attribute] : undefined;
  let value = isImpossibleEmptyStoredAttribute(
    orphan.resourceType,
    attribute,
    stored,
    orphan.physicalId
  )
    ? undefined
    : stored;
  if (value !== undefined) {
    if (isStalePlaceholderArnAttribute(orphan.resourceType, attribute, value)) {
      return { served: false };
    }
    if (
      orphan.resourceType === 'AWS::Route53::HostedZone' &&
      attribute === 'NameServers' &&
      typeof value === 'string'
    ) {
      value = value === '' ? [] : value.split(',');
    }
  } else if (attribute.includes('.')) {
    let cursor: unknown = attributes;
    for (const part of attribute.split('.')) {
      if (cursor !== null && typeof cursor === 'object' && Object.hasOwn(cursor, part)) {
        cursor = (cursor as Record<string, unknown>)[part];
      } else {
        cursor = undefined;
        break;
      }
    }
    value = cursor;
  }
  if (
    value === undefined ||
    carriesSecretMask(value) ||
    carriesDynamicReference(value) ||
    carriesSensitiveNamedLeaf(value)
  ) {
    return { served: false };
  }
  return { served: true, value };
}

export function unsplicableCachedAttribute(
  resourceType: string,
  attribute: string,
  cached: unknown
): string | undefined {
  if (isSensitiveAttributeName(attribute)) return 'a credential-named attribute';
  if (isCustomResourceType(resourceType)) return "a custom resource's attribute";
  if (isSecretValuedAttribute(resourceType, attribute)) {
    return 'a secret-valued attribute';
  }
  if (carriesSecretMask(cached)) return `the redaction mask ('${SECRET_MASK}')`;
  if (carriesDynamicReference(cached)) return 'an unresolved dynamic reference';
  if (carriesSensitiveNamedLeaf(cached)) return 'a value with a credential-named field';
  return undefined;
}

function recordedAttributeValue(
  orphan: ResourceState,
  attributes: Record<string, unknown>,
  attribute: string
): unknown {
  if (Object.hasOwn(attributes, attribute)) {
    const stored = attributes[attribute];
    if (
      isImpossibleEmptyStoredAttribute(orphan.resourceType, attribute, stored, orphan.physicalId)
    ) {
      return undefined;
    }
    if (
      stored !== undefined &&
      isStalePlaceholderArnAttribute(orphan.resourceType, attribute, stored)
    ) {
      return undefined;
    }
    return stored;
  }
  if (!attribute.includes('.')) return undefined;
  let cursor: unknown = attributes;
  for (const part of attribute.split('.')) {
    if (cursor === null || typeof cursor !== 'object' || !Object.hasOwn(cursor, part)) {
      return undefined;
    }
    cursor = (cursor as Record<string, unknown>)[part];
  }
  return cursor;
}

function namesAnything(field: unknown): boolean {
  if (Array.isArray(field)) return field.length > 0;
  return field !== null && typeof field === 'object' && Object.keys(field).length > 0;
}

/** Decide secrecy from the record's provenance only; the live text cannot tell. */
export function secretDerivedLiveAttribute(
  orphan: ResourceState,
  attribute: string
): string | undefined {
  if (secretPhysicalIdSegment(orphan.resourceType, orphan.physicalId) !== undefined) {
    return 'an attribute of a resource whose identifier is a credential';
  }
  if (isSensitiveAttributeName(attribute)) return 'a credential-named attribute';
  if (isCustomResourceType(orphan.resourceType)) return "a custom resource's attribute";
  if (isSecretValuedAttribute(orphan.resourceType, attribute)) return 'a secret-valued attribute';
  const top = attribute.split('.')[0]!;
  const declared = (field: unknown): boolean =>
    Array.isArray(field) && field.some((name) => name === attribute || name === top);
  if (declared(orphan.noEchoAttributeNames)) return 'an attribute its provider declared NoEcho';
  if (declared(orphan.secretNamedAttributes)) {
    return "an attribute holding a secret-derived name or a nested child's credential";
  }
  const bag: unknown = orphan.attributes;
  const recorded = isReadableBag(bag)
    ? recordedAttributeValue(orphan, bag as Record<string, unknown>, attribute)
    : undefined;
  const secretIn = (value: unknown): boolean =>
    carriesSecretMask(value) || containsSecretDynamicReference(value);
  if (recorded !== undefined) {
    return secretIn(recorded) || carriesSensitiveNamedLeaf(recorded)
      ? 'an attribute state recorded as secret-derived'
      : undefined;
  }
  if (
    secretIn(orphan.properties) ||
    secretIn(orphan.attributes) ||
    secretIn(orphan.observedProperties) ||
    namesAnything(orphan.noEchoLeaves) ||
    namesAnything(orphan.noEchoAttributeNames) ||
    namesAnything(orphan.secretNamedAttributes) ||
    namesAnything(orphan.maskedPropertyFingerprints) ||
    namesAnything(orphan.noEchoValueMacs)
  ) {
    return 'an attribute of a secret-carrying record that does not record it';
  }
  return undefined;
}
