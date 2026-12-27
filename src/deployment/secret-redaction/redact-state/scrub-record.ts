import { isSingleDynamicReferenceToken } from '../rules.js';
import type { RecordedSecretValues } from '../pairs.js';
import { mentionsDynamicReference, mentionsMask } from '../recorded-secrecy.js';
import { redactForState, redactAtProvenance } from '../context.js';
import { flattenComposedSecretText } from '../derived-secret-leaves.js';
import { withMaskedSources } from '../masked-sources/records.js';
import {
  attributeIdCopiesOf,
  physicalNameCopiesOf,
  withNestedNameAttributes,
} from '../physical-name-copies.js';
import { NESTED_STACK_RESOURCE_TYPE } from '../nested-stack/parameter-tables.js';

export interface ScrubGenerationClaims {
  readonly properties?: 'same-generation' | 'unproven';
  readonly observed?: 'same-generation' | 'unproven';
  /**
   * Positioned properties must not be value-scanned again: that rewrites template literals that
   * contain a secret's text.
   */
  readonly propertiesPositioned?: boolean;
  readonly propertiesPreviousGeneration?: boolean;
}

export function scrubResourceRecord<
  T extends {
    properties: Record<string, unknown>;
    attributes?: Record<string, unknown>;
    observedProperties?: Record<string, unknown>;
  },
>(
  record: T,
  secrets: RecordedSecretValues,
  sourceProperties?: Record<string, unknown>,
  observedProvenance?: 'state-readback' | 'state-cross-generation',
  claims: ScrubGenerationClaims = {}
): T {
  const propertiesClaimed = claims.properties === 'same-generation';
  const observedClaimed = claims.observed === 'same-generation';
  if (secrets.size === 0 && sourceProperties === undefined && !record.observedProperties) {
    return record;
  }
  const isRow = (record as { resourceType?: unknown }).resourceType === NESTED_STACK_RESOURCE_TYPE;
  const next = isRow ? withNestedNameAttributes({ ...record }, secrets) : { ...record };
  next.properties =
    claims.propertiesPositioned === true
      ? record.properties
      : sourceProperties === undefined
        ? redactForState(record.properties, { provenance: 'value-scan', secrets })
        : redactAtProvenance(
            record.properties,
            secrets,
            sourceProperties,
            claims.propertiesPreviousGeneration === true
              ? 'template-previous-generation'
              : 'template-derived',
            propertiesClaimed
          );
  if (record.attributes) {
    // A copy of the record's own physical id stays plaintext, or a later Fn::GetAtt cannot resolve
    // the attribute.
    const ownId = (record as { physicalId?: unknown }).physicalId;
    const ids = [...(attributeIdCopiesOf.get(secrets) ?? [])];
    if (typeof ownId === 'string' && ownId !== '') ids.push(ownId);
    const attributes = record.attributes;
    next.attributes =
      ids.length > 0
        ? withPhysicalNameCopies(secrets, ids, () =>
            redactForState(attributes, { provenance: 'value-scan', secrets })
          )
        : redactForState(attributes, { provenance: 'value-scan', secrets });
    next.attributes = flattenComposedSecretText(next.attributes, secrets, ids);
    for (const name of (next as { nestedNameAttributes?: string[] }).nestedNameAttributes ?? []) {
      next.attributes = { ...next.attributes, [name]: attributes[name] };
    }
  }
  const sourced = withMaskedSources(record, next, secrets);
  if (sourced !== next) Object.assign(next, sourced);
  const attemptedItems = (record as { unsettledItems?: unknown }).unsettledItems;
  if (
    typeof attemptedItems === 'object' &&
    attemptedItems !== null &&
    !Array.isArray(attemptedItems)
  ) {
    (next as { unsettledItems?: unknown }).unsettledItems = redactForState(
      attemptedItems as Record<string, unknown>,
      { provenance: 'value-scan', secrets }
    );
  }
  if (record.observedProperties) {
    // Use `next.properties`, not `record.properties`: only the redacted bag is sure to hold
    // expressions.
    const observedSource =
      claims.propertiesPreviousGeneration === true ? undefined : sourceProperties;
    next.observedProperties = redactAtProvenance(
      record.observedProperties,
      secrets,
      observedSource ?? next.properties,
      observedProvenance ??
        // Fail closed only for an empty map AND a bag this run read: masking a re-written prior
        // baseline causes permanent phantom drift.
        (observedSource !== undefined
          ? 'template-sourced'
          : secrets.size === 0 && observedClaimed
            ? 'state-baseline'
            : 'state-readback'),
      observedClaimed,
      observedSource === undefined ? next.properties : undefined
    );
  }
  return next;
}

export function withoutPhysicalNameCopies<T>(secrets: RecordedSecretValues, run: () => T): T {
  const names = physicalNameCopiesOf.get(secrets);
  if (names === undefined) return run();
  physicalNameCopiesOf.delete(secrets);
  try {
    return run();
  } finally {
    physicalNameCopiesOf.set(secrets, names);
  }
}

export function withPhysicalNameCopies<T>(
  secrets: RecordedSecretValues,
  ids: readonly string[],
  run: () => T
): T {
  const previous = physicalNameCopiesOf.get(secrets);
  const names = new Set(previous);
  for (const id of ids) if (id !== '') names.add(id);
  physicalNameCopiesOf.set(secrets, names);
  try {
    return run();
  } finally {
    if (previous === undefined) physicalNameCopiesOf.delete(secrets);
    else physicalNameCopiesOf.set(secrets, previous);
  }
}

export function repairPhysicalNameCopyLeaves(
  stored: unknown,
  legacy: unknown,
  current: unknown
): unknown {
  if (typeof stored === 'string') {
    return typeof legacy === 'string' &&
      typeof current === 'string' &&
      stored === legacy &&
      current !== legacy
      ? current
      : stored;
  }
  if (Array.isArray(stored)) {
    if (!Array.isArray(legacy) || !Array.isArray(current)) return stored;
    if (legacy.length !== stored.length || current.length !== stored.length) return stored;
    let changed = false;
    const out = stored.map((item, i) => {
      const next = repairPhysicalNameCopyLeaves(item, legacy[i], current[i]);
      if (next !== item) changed = true;
      return next;
    });
    return changed ? out : stored;
  }
  if (stored !== null && typeof stored === 'object') {
    if (legacy === null || typeof legacy !== 'object' || Array.isArray(legacy)) return stored;
    if (current === null || typeof current !== 'object' || Array.isArray(current)) return stored;
    const l = legacy as Record<string, unknown>;
    const c = current as Record<string, unknown>;
    let out: Record<string, unknown> | undefined;
    for (const [key, value] of Object.entries(stored as Record<string, unknown>)) {
      if (!Object.hasOwn(l, key) || !Object.hasOwn(c, key)) continue;
      const next = repairPhysicalNameCopyLeaves(value, l[key], c[key]);
      if (next !== value) {
        out ??= { ...(stored as Record<string, unknown>) };
        out[key] = next;
      }
    }
    return out ?? stored;
  }
  return stored;
}

/**
 * Skip copies rewritten whole into one token: such a leaf can be a literal reference the template
 * spells.
 */
export function embeddedPhysicalNameRewrites(
  secrets: RecordedSecretValues,
  legacySecrets: RecordedSecretValues = secrets
): Array<readonly [string, string]> {
  const names = physicalNameCopiesOf.get(secrets);
  if (names === undefined) return [];
  const pairs: Array<readonly [string, string]> = [];
  withoutPhysicalNameCopies(legacySecrets, () => {
    for (const name of names) {
      const legacy = redactForState(name, { provenance: 'value-scan', secrets: legacySecrets });
      if (
        typeof legacy === 'string' &&
        legacy !== name &&
        mentionsDynamicReference(legacy) &&
        !isSingleDynamicReferenceToken(legacy) &&
        !mentionsMask(legacy)
      ) {
        pairs.push([legacy, name]);
      }
    }
  });
  return pairs;
}

export function replaceEmbeddedPhysicalNameRewrites(
  value: unknown,
  pairs: ReadonlyArray<readonly [string, string]>
): unknown {
  if (pairs.length === 0) return value;
  if (typeof value === 'string') {
    let next = value;
    for (const [legacy, name] of pairs) next = next.split(legacy).join(name);
    return next;
  }
  if (Array.isArray(value)) {
    let changed = false;
    const out = value.map((item) => {
      const next = replaceEmbeddedPhysicalNameRewrites(item, pairs);
      if (next !== item) changed = true;
      return next;
    });
    return changed ? out : value;
  }
  if (value !== null && typeof value === 'object') {
    let out: Record<string, unknown> | undefined;
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      const next = replaceEmbeddedPhysicalNameRewrites(item, pairs);
      if (next !== item) {
        out ??= { ...(value as Record<string, unknown>) };
        out[key] = next;
      }
    }
    return out ?? value;
  }
  return value;
}

export function repairEmbeddedPhysicalNamesTowards(
  stored: unknown,
  target: unknown,
  pairs: ReadonlyArray<readonly [string, string]>
): unknown {
  if (pairs.length === 0) return stored;
  if (typeof stored === 'string') {
    if (typeof target !== 'string' || stored === target) return stored;
    const repaired = replaceEmbeddedPhysicalNameRewrites(stored, pairs);
    return repaired === target ? repaired : stored;
  }
  if (Array.isArray(stored)) {
    if (!Array.isArray(target) || target.length !== stored.length) return stored;
    let changed = false;
    const out = stored.map((item, i) => {
      const next = repairEmbeddedPhysicalNamesTowards(item, target[i], pairs);
      if (next !== item) changed = true;
      return next;
    });
    return changed ? out : stored;
  }
  if (stored !== null && typeof stored === 'object') {
    if (target === null || typeof target !== 'object' || Array.isArray(target)) return stored;
    const t = target as Record<string, unknown>;
    let out: Record<string, unknown> | undefined;
    for (const [key, value] of Object.entries(stored as Record<string, unknown>)) {
      if (!Object.hasOwn(t, key)) continue;
      const next = repairEmbeddedPhysicalNamesTowards(value, t[key], pairs);
      if (next !== value) {
        out ??= { ...(stored as Record<string, unknown>) };
        out[key] = next;
      }
    }
    return out ?? stored;
  }
  return stored;
}
