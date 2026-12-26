import type { RecordedSecretValues } from '../pairs.js';
import type { CrossStackAssociations } from '../cross-stack.js';

/** Duplicates intrinsic-resolver/context.ts on purpose: importing it would close a cycle. */
export const NESTED_STACK_RESOURCE_TYPE = 'AWS::CloudFormation::Stack';

/**
 * Holds plaintext, so keyed weakly by the parent pass bag. Keep separate from
 * crossStackAssociations: same-named grandchild parameters would poison it.
 */
export const nestedStackParameterExpressions = new WeakMap<
  RecordedSecretValues,
  CrossStackAssociations
>();

export const renderedParameterSpellings = new WeakMap<
  RecordedSecretValues,
  Map<
    string,
    {
      readonly spelling: string;
      readonly value: string;
      /** Certified by an ancestor's pass, whose short secrets this bag does not hold. */
      readonly handedOn?: true;
    } | null
  >
>();

export const UNFRAMED_SPELLING: unique symbol = Symbol('cdkd.nested-parameter.unframed-spelling');

/**
 * `masked`: mask every child read. `sub-floor`: place only by a certified arm, else mask; never by
 * value search.
 */
export const attributionRefusedParameters = new WeakMap<
  RecordedSecretValues,
  Map<string, 'masked' | 'sub-floor'>
>();

/** Short secrets of all ancestor passes; never enumerate into a log or record. */
export const inheritedSubFloorPlaintexts = new WeakMap<RecordedSecretValues, ReadonlySet<string>>();

export function markAttributionRefusedParameter(
  secrets: RecordedSecretValues,
  name: string,
  kind: 'masked' | 'sub-floor'
): void {
  let table = attributionRefusedParameters.get(secrets);
  if (table === undefined) {
    table = new Map();
    attributionRefusedParameters.set(secrets, table);
  }
  if (table.get(name) !== 'masked') table.set(name, kind);
}

/**
 * Display only: parameters fed a piece an `Fn::Split` cut from a secret, which below the floor no
 * value scan or plaintext search can place.
 */
export const cutSecretParameters = new WeakMap<RecordedSecretValues, Set<string>>();

export function markCutSecretParameter(secrets: RecordedSecretValues, name: string): void {
  let names = cutSecretParameters.get(secrets);
  if (names === undefined) {
    names = new Set();
    cutSecretParameters.set(secrets, names);
  }
  names.add(name);
}

export function carriesSubFloorEvidence(secrets: RecordedSecretValues): boolean {
  return (
    (attributionRefusedParameters.get(secrets)?.size ?? 0) > 0 ||
    (inheritedSubFloorPlaintexts.get(secrets)?.size ?? 0) > 0 ||
    (cutSecretParameters.get(secrets)?.size ?? 0) > 0
  );
}

export function containsCarriedSubFloorText(text: string, secrets: RecordedSecretValues): boolean {
  for (const plaintext of inheritedSubFloorPlaintexts.get(secrets) ?? []) {
    if (text.includes(plaintext)) return true;
  }
  return false;
}

export function isCarriedSubFloorText(text: string, secrets: RecordedSecretValues): boolean {
  return inheritedSubFloorPlaintexts.get(secrets)?.has(text) ?? false;
}
