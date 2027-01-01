/**
 * Must stay a leaf (only type imports from ../types): the resolver and deploy engine both import
 * it.
 */
import type { ResourceState } from '../types/state.js';

/** Never thrown: a failed heal must not fail a deploy. */
export type StaleAttributeHealOutcome =
  | {
      readonly kind: 'read';
      readonly attributes: Readonly<Record<string, unknown>>;
      readonly withheldKeys?: readonly string[];
      /**
       * Live but about to change: serve these, never merge them into the record or treat them as
       * settled.
       */
      readonly pendingKeys?: readonly string[];
    }
  | { readonly kind: 'not-found' }
  | { readonly kind: 'failed'; readonly error: unknown }
  | { readonly kind: 'not-attempted' };

/** The supplier must single-flight and memoize per run, and must not throw. */
export type StaleAttributeHealer = {
  (logicalId: string, resource: ResourceState): Promise<StaleAttributeHealOutcome>;
  readonly readOnly?: true;
  readonly readProperties?: (
    logicalId: string,
    resource: ResourceState
  ) => Promise<Record<string, unknown> | undefined>;
  /** Whether this deploy wrote the record. */
  readonly wroteRecord?: (logicalId: string, resource: ResourceState) => boolean;
};

export type StaleAttributeHealPhase =
  | { readonly phase: 'probe' }
  | { readonly phase: 'settled'; readonly outcome: StaleAttributeHealOutcome };

export class StaleAttributeMissSignal extends Error {
  constructor() {
    super('stale attribute miss (internal control flow — must not escape resolveGetAtt)');
    this.name = 'StaleAttributeMissSignal';
    Object.setPrototypeOf(this, StaleAttributeMissSignal.prototype);
  }
}

const NESTED_STACK_RESOURCE_TYPE = 'AWS::CloudFormation::Stack';

export function isHealExcludedType(resourceType: string): boolean {
  return (
    resourceType === NESTED_STACK_RESOURCE_TYPE ||
    resourceType === 'AWS::CloudFormation::CustomResource' ||
    resourceType.startsWith('Custom::')
  );
}

/**
 * Drop empty values: a persisted '' (e.g. endpoint of a creating DBInstance) would be served
 * forever and block later heals.
 */
export function normalizeHealedAttributes(
  attributes: Readonly<Record<string, unknown>> | undefined
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (attributes === undefined || attributes === null || typeof attributes !== 'object') return out;
  for (const [key, value] of Object.entries(attributes)) {
    if (value === undefined || value === null || value === '') continue;
    if (key === '__proto__') continue; // `out['__proto__'] = ...` would set the prototype.
    out[key] = value;
  }
  return out;
}

/** Object.hasOwn at every step: attributeName is template text. */
export function readHealedAttribute(
  attributes: Readonly<Record<string, unknown>>,
  attributeName: string
): unknown {
  if (Object.hasOwn(attributes, attributeName)) {
    const flat = attributes[attributeName];
    if (flat !== undefined && flat !== null && flat !== '') return flat;
  }
  if (!attributeName.includes('.')) return undefined;
  let cursor: unknown = attributes;
  for (const part of attributeName.split('.')) {
    if (
      cursor !== null &&
      typeof cursor === 'object' &&
      Object.hasOwn(cursor as Record<string, unknown>, part)
    ) {
      cursor = (cursor as Record<string, unknown>)[part];
    } else {
      return undefined;
    }
  }
  return cursor === null || cursor === '' ? undefined : cursor;
}

/**
 * Recorded values win unless stale. Returns the same `recorded` reference when nothing was added;
 * callers compare identity.
 */
export function mergeHealedAttributes(
  recorded: Record<string, unknown> | undefined,
  healed: Readonly<Record<string, unknown>>,
  isStaleValue: (key: string, value: unknown, healedValue: unknown) => boolean
): Record<string, unknown> | undefined {
  let merged: Record<string, unknown> | undefined;
  for (const [key, value] of Object.entries(healed)) {
    if (value === undefined || value === null || value === '') continue;
    // `merged['__proto__'] = value` would replace the prototype.
    if (key === '__proto__') continue;
    const has = recorded !== undefined && Object.hasOwn(recorded, key);
    if (has && !isStaleValue(key, recorded[key], value)) continue;
    merged ??= { ...recorded };
    merged[key] = value;
  }
  return merged ?? recorded;
}
