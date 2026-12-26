import { SECRET_MASK, type RecordedSecretValues } from '../pairs.js';
import { storeAssociation, crossStackAssociations, crossStackSourceKey } from '../cross-stack.js';
import { isSingleDynamicReferenceToken, MIN_NEEDLE_LENGTH } from '../rules.js';
import { redactForState } from '../context.js';
import { certifiedListForLeaf, certifiedExpressionForLeaf } from '../certified-positions.js';
import { literalTextHoldsSubFloorSecret, rendersLiteralTo, renderedTokenOf } from '../positions.js';
import { deepEqualJsonValue } from '../redact-path.js';
import {
  attributionRefusedParameters,
  carriesSubFloorEvidence,
  cutSecretParameters,
  inheritedSubFloorPlaintexts,
  markAttributionRefusedParameter,
  markCutSecretParameter,
  nestedStackParameterExpressions,
  renderedParameterSpellings,
} from './parameter-tables.js';
import { carriesChildOnlyPlaintext } from './child-only-plaintext.js';
import { hasMaskableValues } from '../log-only.js';
import { isMaskLeaf } from '../recorded-secrecy.js';

export function inheritNestedStackParameterAssociations(
  childSecrets: RecordedSecretValues,
  parentSecrets: RecordedSecretValues
): void {
  for (const [name, kind] of attributionRefusedParameters.get(parentSecrets) ?? []) {
    markAttributionRefusedParameter(childSecrets, name, kind);
  }
  for (const name of cutSecretParameters.get(parentSecrets) ?? []) {
    markCutSecretParameter(childSecrets, name);
  }
  inheritSubFloorPlaintexts(childSecrets, parentSecrets);
  const table = nestedStackParameterExpressions.get(parentSecrets);
  if (table === undefined || table.size === 0) return;
  let associations = crossStackAssociations.get(childSecrets);
  for (const [name, association] of table) {
    const key = crossStackSourceKey({ Ref: name });
    if (key === undefined) continue;
    if (associations === undefined) {
      associations = new Map();
      crossStackAssociations.set(childSecrets, associations);
    }
    if (typeof association === 'symbol') {
      associations.set(key, association);
      continue;
    }
    storeAssociation(associations, key, association.expression, association.plaintext);
  }
}

export function inheritedParameterExpression(
  parentSecrets: RecordedSecretValues,
  parameterName: string,
  resolvedValue: unknown
): string | unknown[] | undefined {
  const association = nestedStackParameterExpressions.get(parentSecrets)?.get(parameterName);
  if (association === undefined) {
    return renderedParameterSpelling(parentSecrets, parameterName, resolvedValue);
  }
  if (typeof association === 'symbol') return undefined;

  if (Array.isArray(resolvedValue)) {
    return certifiedListForLeaf(parentSecrets, association, resolvedValue);
  }

  // No rendered-spelling fallback here: an association needs a value that is itself a recorded
  // plaintext.
  return certifiedExpressionForLeaf(parentSecrets, association, resolvedValue);
}

function renderedParameterSpelling(
  parentSecrets: RecordedSecretValues,
  parameterName: string,
  resolvedValue: unknown
): string | undefined {
  if (typeof resolvedValue !== 'string' || parentSecrets.has(resolvedValue)) return undefined;
  const rendered = renderedParameterSpellings.get(parentSecrets)?.get(parameterName);
  if (rendered == null || rendered.value !== resolvedValue) return undefined;
  if (
    rendered.handedOn !== true &&
    !rendersLiteralTo(rendered.spelling, parentSecrets, resolvedValue)
  ) {
    return undefined;
  }
  return rendered.spelling;
}

export function inheritedRenderedToken(
  parentSecrets: RecordedSecretValues,
  parameterName: string,
  value: unknown,
  plaintext: string
): string | undefined {
  const spelling = inheritedParameterExpression(parentSecrets, parameterName, value);
  if (typeof spelling !== 'string' || isSingleDynamicReferenceToken(spelling)) return undefined;
  return renderedTokenOf(spelling, parentSecrets, plaintext);
}

export function withdrawRenderedParameterSpelling(
  parentSecrets: RecordedSecretValues,
  parameterName: string
): void {
  const rendered = renderedParameterSpellings.get(parentSecrets);
  if (rendered?.has(parameterName)) rendered.set(parameterName, null);
}

export function inheritedRenderedSpan(
  childSecrets: RecordedSecretValues,
  key: string,
  text?: string
): { readonly value: string; readonly spelling: string } | undefined {
  const reads = inheritedParameterReads.get(childSecrets);
  if (reads === undefined || typeof reads === 'symbol') return undefined;
  for (const name of reads.names) {
    if (crossStackSourceKey({ Ref: name }) !== key) continue;
    const value = renderedParameterSpellings.get(reads.parent)?.get(name)?.value;
    if (value === undefined || (text !== undefined && text !== value)) return undefined;
    if (carriesChildOnlyPlaintext(value, childSecrets, reads.parent)) return undefined;
    const spelling = inheritedParameterExpression(reads.parent, name, value);
    if (typeof spelling !== 'string') return undefined;
    if (redactForState(spelling, { provenance: 'value-scan', secrets: childSecrets }) !== spelling)
      return undefined;
    return { value, spelling };
  }
  return undefined;
}

export const inheritedParameterReads = new WeakMap<
  RecordedSecretValues,
  | {
      readonly parent: RecordedSecretValues;
      readonly names: Set<string>;
      readonly values: Map<string, unknown>;
      declared?: ReadonlySet<string>;
    }
  | symbol
>();
const POISONED_PARAMETER_READS: unique symbol = Symbol('cdkd.inherited-parameter-reads.poisoned');

function parameterReadsFor(
  childSecrets: RecordedSecretValues,
  parentSecrets: RecordedSecretValues
):
  | {
      readonly names: Set<string>;
      readonly values: Map<string, unknown>;
      declared?: ReadonlySet<string>;
    }
  | undefined {
  const reads = inheritedParameterReads.get(childSecrets);
  if (reads === undefined) {
    const created = { parent: parentSecrets, names: new Set<string>(), values: new Map() };
    inheritedParameterReads.set(childSecrets, created);
    return created;
  }
  if (typeof reads === 'symbol') return undefined;
  if (reads.parent !== parentSecrets) {
    inheritedParameterReads.set(childSecrets, POISONED_PARAMETER_READS);
    return undefined;
  }
  return reads;
}

export function recordInheritedParameterValue(
  childSecrets: RecordedSecretValues,
  parentSecrets: RecordedSecretValues,
  parameterName: string,
  value: unknown,
  declared?: ReadonlySet<string>
): void {
  const reads = parameterReadsFor(childSecrets, parentSecrets);
  if (reads === undefined) return;
  if (declared !== undefined) {
    if (reads.declared === undefined) reads.declared = declared;
    else if (
      reads.declared.size !== declared.size ||
      [...declared].some((name) => !reads.declared!.has(name))
    ) {
      inheritedParameterReads.set(childSecrets, POISONED_PARAMETER_READS);
      return;
    }
  }
  if (reads.values.has(parameterName)) {
    if (!deepEqualJsonValue(reads.values.get(parameterName), value)) {
      inheritedParameterReads.set(childSecrets, POISONED_PARAMETER_READS);
    }
    return;
  }
  reads.values.set(parameterName, value);
}

export function recordInheritedParameterRead(
  childSecrets: RecordedSecretValues,
  parentSecrets: RecordedSecretValues,
  parameterName: string
): void {
  parameterReadsFor(childSecrets, parentSecrets)?.names.add(parameterName);
}

/**
 * Diff and persist sides must both answer through this, or the next diff reports a change no
 * deploy can clear.
 */
export function redactInheritedParameterValue(
  parentSecrets: RecordedSecretValues,
  parameterName: string,
  value: unknown
): unknown {
  return (
    inheritedParameterExpression(parentSecrets, parameterName, value) ??
    redactForState(value, { provenance: 'value-scan', secrets: parentSecrets })
  );
}

/**
 * Persist side only: the diff side must bind the unmasked answer so embedding reads still compare
 * equal.
 */
export function persistedInheritedParameterValue(
  parentSecrets: RecordedSecretValues,
  parameterName: string,
  value: unknown
): unknown {
  if (attributionRefusedParameters.get(parentSecrets)?.get(parameterName) !== 'sub-floor') {
    return redactInheritedParameterValue(parentSecrets, parameterName, value);
  }
  const certified = inheritedParameterExpression(parentSecrets, parameterName, value);
  if (certified !== undefined) return certified;
  const scanned = redactForState(value, { provenance: 'value-scan', secrets: parentSecrets });
  const masked = (text: unknown): unknown =>
    typeof text === 'string' && literalTextHoldsSubFloorSecret(text, parentSecrets)
      ? SECRET_MASK
      : text;
  return Array.isArray(scanned) ? scanned.map(masked) : masked(scanned);
}

export function keepsInheritedSubFloorText(
  answer: unknown,
  secrets: RecordedSecretValues
): boolean {
  const holds = (text: unknown): boolean =>
    typeof text !== 'string' || literalTextHoldsSubFloorSecret(text, secrets);
  return Array.isArray(answer) ? answer.some(holds) : holds(answer);
}

/**
 * Fn::Split reads stay masked whole: the diff side splits token spellings on `:`, so token-placed
 * pieces never compare equal.
 */
export function scannedSubFloorRead(
  bag: unknown,
  source: unknown,
  secrets: RecordedSecretValues
): unknown {
  if (readsThroughSplit(source, 0)) return SECRET_MASK;
  const scanned = redactForState(bag, { provenance: 'value-scan', secrets });
  const masked = (text: unknown): unknown =>
    keepsInheritedSubFloorText(text, secrets) ? SECRET_MASK : text;
  return Array.isArray(scanned) ? scanned.map(masked) : masked(scanned);
}

/**
 * Fail closed: fall back to the child-bag scan if the parent scan could leave or split a
 * child-only plaintext.
 */
export function positionByInheritedParameter(
  bag: unknown,
  source: Record<string, unknown>,
  secrets: RecordedSecretValues
): unknown {
  const keys = Object.keys(source);
  if (keys.length !== 1 || keys[0] !== 'Ref') return undefined;
  const name = source['Ref'];
  if (typeof name !== 'string') return undefined;
  const reads = inheritedParameterReads.get(secrets);
  if (reads === undefined || typeof reads === 'symbol' || !reads.names.has(name)) {
    return undefined;
  }
  if (typeof bag !== 'string' && !Array.isArray(bag)) return undefined;
  if (carriesChildOnlyPlaintext(bag, secrets, reads.parent)) return undefined;
  const answer = persistedInheritedParameterValue(reads.parent, name, bag);
  // Deep equality: the value walk rebuilds arrays, so `!==` refuses every list.
  if (!deepEqualJsonValue(redactForState(answer, { provenance: 'value-scan', secrets }), answer))
    return undefined;
  return answer;
}

/** Mask-only pairs are skipped: a short one would mask every read spelling it. */
function inheritSubFloorPlaintexts(
  childSecrets: RecordedSecretValues,
  parentSecrets: RecordedSecretValues
): void {
  const carried = new Set(inheritedSubFloorPlaintexts.get(childSecrets));
  for (const plaintext of inheritedSubFloorPlaintexts.get(parentSecrets) ?? [])
    carried.add(plaintext);
  for (const [plaintext, expression] of parentSecrets) {
    if (plaintext === '' || plaintext.length >= MIN_NEEDLE_LENGTH) continue;
    if (!isMaskLeaf(expression)) carried.add(plaintext);
  }
  if (carried.size > 0) inheritedSubFloorPlaintexts.set(childSecrets, carried);
}

export function carriesInheritedRedaction(secrets: RecordedSecretValues | undefined): boolean {
  if (secrets === undefined) return false;
  return hasMaskableValues(secrets) || carriesSubFloorEvidence(secrets);
}

function readsThroughSplit(node: unknown, depth: number): boolean {
  if (depth > 64) return true;
  if (Array.isArray(node)) return node.some((item) => readsThroughSplit(item, depth + 1));
  if (node === null || typeof node !== 'object') return false;
  return Object.entries(node).some(
    ([key, inner]) => key === 'Fn::Split' || readsThroughSplit(inner, depth + 1)
  );
}
