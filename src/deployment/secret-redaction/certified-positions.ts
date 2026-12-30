import { type RecordedSecretValues, CONFLICTING_PLAINTEXT, isTrimmedAlias } from './pairs.js';
import {
  type CrossStackAssociation,
  crossStackSourceKey,
  crossStackAssociations,
} from './cross-stack.js';
import { redactForState } from './context.js';

/**
 * Not injective: an expression with two plaintexts maps to a sentinel so it is refused, never
 * last-write-wins.
 */
export function plaintextIndexOf(secrets: RecordedSecretValues): Map<string, string | symbol> {
  const plaintextOf = new Map<string, string | symbol>();
  for (const [plaintext, expression] of secrets) {
    if (isTrimmedAlias(secrets, plaintext, expression)) continue;
    plaintextOf.set(expression, plaintextOf.has(expression) ? CONFLICTING_PLAINTEXT : plaintext);
  }
  return plaintextOf;
}

export function certifiedExpressionForLeaf(
  secrets: RecordedSecretValues,
  association: CrossStackAssociation,
  leaf: unknown
): string | undefined {
  if (typeof leaf !== 'string' || leaf === '') return undefined;
  if (!secrets.has(leaf)) return undefined;
  if (association.plaintext !== leaf) return undefined;
  if (isTrimmedAlias(secrets, leaf, association.expression)) return association.expression;
  const recordedPlaintext = plaintextIndexOf(secrets).get(association.expression);
  if (recordedPlaintext !== undefined && recordedPlaintext !== leaf) return undefined;
  return association.expression;
}

/**
 * Certify list elements by value, never by index; keep length and order. Persist and diff must
 * share this.
 */
export function certifiedListForLeaf(
  secrets: RecordedSecretValues,
  association: CrossStackAssociation,
  bag: readonly unknown[]
): unknown[] | undefined {
  const certified = bag.map((element) => certifiedExpressionForLeaf(secrets, association, element));
  if (certified.every((expression) => expression === undefined)) return undefined;
  return bag.map(
    (element, i) => certified[i] ?? redactForState(element, { provenance: 'value-scan', secrets })
  );
}

export function associationForSource(
  source: Record<string, unknown>,
  secrets: RecordedSecretValues
): CrossStackAssociation | undefined {
  const key = crossStackSourceKey(source);
  if (key === undefined) return undefined;
  const associations = crossStackAssociations.get(secrets);
  if (associations === undefined) return undefined;
  const association = associations.get(key);
  if (association === undefined || typeof association === 'symbol') return undefined;
  return association;
}

export function positionByCrossStackSource(
  bag: string,
  source: Record<string, unknown>,
  secrets: RecordedSecretValues
): string | undefined {
  const association = associationForSource(source, secrets);
  if (association === undefined) return undefined;
  return certifiedExpressionForLeaf(secrets, association, bag);
}
