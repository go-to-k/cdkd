import { secretReferencesConsumedBy } from './consumed-references.js';
import type { RecordedSecretValues } from './pairs.js';

/**
 * go-to-k/cdkd#7844: which persisted leaves hold text DERIVED from a secret,
 * decided by PROVENANCE, never by matching the secret's value.
 *
 * Redaction before persisting matched a resolved secret by value: a leaf
 * equal to (or embedding) a recorded plaintext was rewritten. An intrinsic
 * that TRANSFORMS the value (`Fn::Split` and the `Fn::Select` of a piece,
 * `Fn::Base64`, a `Fn::Join` / `Fn::Sub` over a piece, any future one)
 * produces text no needle spells, so the piece was persisted in the clear.
 *
 * The resolver stamps every intrinsic CALL it dispatches with the SECRET
 * references its resolution consumed (`consumed-references.ts`). A call whose
 * role below is `transforms` and that consumed one produced text that cannot
 * be re-derived from a `{{resolve:...}}` token, so the whole leaf holding it
 * is persisted as the mask (`maskWholeValue`): the masked-property
 * fingerprints keep an unchanged template from reading as a change, and a
 * rollback or `drift --revert` treats it as unknown, as for the
 * `Fn::Base64` and `NoEcho` masks. A `carries` call passes a consumed value
 * through WHOLE (a join part, a `Fn::Sub` variable, a selected branch or
 * element), so the token-placing arms may still persist it as its token;
 * where they cannot place it the leaf masks too (`substitution-spans.ts`).
 */
export type SecretOperandRole = 'carries' | 'transforms';

/**
 * The role of every intrinsic `IntrinsicFunctionResolver.resolveValue`
 * dispatches on; `derived-secret-state-pbt.test.ts` fails on a dispatched
 * key this table lacks. A key the resolver does not dispatch (an
 * `Fn::Transform` it leaves raw) is no call here: the walk descends it.
 */
export const SECRET_OPERAND_ROLES: Readonly<Record<string, SecretOperandRole>> = {
  // The value read is the operand's own, unchanged.
  Ref: 'carries',
  'Fn::GetAtt': 'carries',
  'Fn::Join': 'carries',
  'Fn::Sub': 'carries',
  'Fn::If': 'carries',
  'Fn::Select': 'carries',
  // The value SERVED is the producer's own, which the cross-stack arms
  // position (a re-resolved producer token stamps the read). A NAME derived
  // from a secret is refused before the read (`cross-stack-name-secret.ts`).
  'Fn::ImportValue': 'carries',
  'Fn::GetStackOutput': 'carries',
  // A piece, an encoding, a lookup or list keyed by the value: new text.
  'Fn::Split': 'transforms',
  'Fn::Base64': 'transforms',
  'Fn::FindInMap': 'transforms',
  'Fn::GetAZs': 'transforms',
  'Fn::Cidr': 'transforms',
  // Booleans computed from a secret.
  'Fn::Equals': 'transforms',
  'Fn::And': 'transforms',
  'Fn::Or': 'transforms',
  'Fn::Not': 'transforms',
  // A named condition's verdict, evaluated before any property: a `Condition`
  // node that consumed a secret is a PROPERTY of that name (an
  // `AWS::Events::EventBusPolicy` member), resolved as plain text.
  Condition: 'carries',
};

/**
 * The intrinsic `value` is a CALL of, as the resolver dispatches it: one key,
 * and a `Ref` / `Condition` only with a string operand (a property NAMED
 * `Condition`, an `AWS::Events::EventBusPolicy` member, is a plain object the
 * walk descends).
 */
function intrinsicKeyOf(value: object): string | undefined {
  const keys = Object.keys(value);
  if (keys.length !== 1) return undefined;
  const key = keys[0]!;
  if (key === 'Ref' || key === 'Condition') {
    return typeof (value as Record<string, unknown>)[key] === 'string' ? key : undefined;
  }
  return key.startsWith('Fn::') ? key : undefined;
}

/**
 * Does the intrinsic call `source` (or any intrinsic call beneath it) derive
 * NEW text from a secret the pass owning `secrets` consumed? Read from the
 * resolver's stamps only, so a pass that did not resolve `source` (a
 * readback, a previous record) answers `false` and leaves the leaf to the
 * other arms.
 */
export function derivesTransformedSecret(source: unknown, secrets: RecordedSecretValues): boolean {
  // Only an intrinsic CALL is a leaf: a plain object is descended by the
  // walk, key by key.
  if (source === null || typeof source !== 'object' || Array.isArray(source)) return false;
  if (intrinsicKeyOf(source) === undefined) return false;
  const seen = new Set<object>();
  const walk = (node: unknown): boolean => {
    if (node === null || typeof node !== 'object' || seen.has(node)) return false;
    seen.add(node);
    if (Array.isArray(node)) return node.some(walk);
    const key = intrinsicKeyOf(node);
    if (
      key !== undefined &&
      Object.hasOwn(SECRET_OPERAND_ROLES, key) &&
      SECRET_OPERAND_ROLES[key] === 'transforms' &&
      secretReferencesConsumedBy(secrets, node).size > 0
    ) {
      return true;
    }
    return Object.values(node).some(walk);
  };
  return walk(source);
}
