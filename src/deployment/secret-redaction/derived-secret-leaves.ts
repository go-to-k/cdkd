import {
  addDerivedSecretText,
  derivedSecretTextOf,
  secretReferencesConsumedBy,
} from './consumed-references.js';
import { dynamicReferenceSpans, dynamicReferenceTokens } from './redact-path/reference-tokens.js';
import { SECRET_MASK, resolvedPlaintextOf, type RecordedSecretValues } from './pairs.js';
import { MIN_NEEDLE_LENGTH } from './rules.js';
import { readsNoEchoSource } from './noecho-leaves.js';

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

/**
 * The `transforms` intrinsics whose result is made OF the secret's own text
 * (a piece, an encoding). The others draw their result from a public domain
 * (an AZ name, a CIDR block, a mapping value): registering that as a needle
 * would mask the same public value at every other position of the resource.
 */
const SECRET_TEXT_INTRINSICS: ReadonlySet<string> = new Set(['Fn::Split', 'Fn::Base64']);

/**
 * After the resolver resolved the intrinsic call `node` to `result`: when
 * `node` itself DERIVED text from a secret (a `transforms` call that consumed
 * one), every string leaf of `result` is recorded into
 * the pass's PERSIST-ONLY derived text (`addDerivedSecretText`). The
 * position arm above masks the leaf the template places; the state walk's
 * last pass ({@link flattenDerivedSecretText}) masks a leaf holding that text
 * wherever else it lands: a provider's `attributes` (an SSM parameter's
 * `Value` echo), a readback the walk cannot position. A text under the needle
 * floor is left to the position arm. The integ arm of go-to-k/cdkd#7844 found the attribute echo.
 */
export function recordDerivedSecretText(
  node: object,
  result: unknown,
  secrets: RecordedSecretValues,
  noEchoParameters: () => ReadonlyMap<string, readonly string[]> = () => new Map()
): void {
  const key = intrinsicKeyOf(node);
  if (key === undefined || !Object.hasOwn(SECRET_OPERAND_ROLES, key)) return;
  if (!SECRET_TEXT_INTRINSICS.has(key)) return;
  const consumed = secretReferencesConsumedBy(secrets, node);
  // A `NoEcho` parameter's value is a secret source too: its piece echoed in
  // an attribute is masked the same way (the position arm is `noEchoLeaves`).
  const noEcho = noEchoParameters();
  const readNoEcho =
    noEcho.size > 0 && readsNoEchoSource(node, { parameters: new Set(noEcho.keys()) })
      ? [...noEcho.values()].flat()
      : [];
  if (consumed.size === 0 && readNoEcho.length === 0) return;
  // A `Fn::Split` piece is a needle only where it carries the secret's text
  // (a run of it at the needle floor, or the whole of a shorter one): the
  // other pieces hold text the template or another input supplied. An
  // unknown plaintext (a conflicting pair) counts every piece.
  const plaintexts = [
    ...[...consumed].map((token) => resolvedPlaintextOf(secrets, token)),
    ...readNoEcho,
  ];
  const carriesSecretText = (piece: string): boolean =>
    key === 'Fn::Base64' ||
    plaintexts.some(
      (plaintext) =>
        plaintext === undefined || plaintext.includes(piece) || sharesFloorRun(piece, plaintext)
    );
  // Text the template itself spells inside `node` is public: a piece of it
  // (`host.example` split off `host.example-<secret>`) is no needle, or every
  // leaf holding that text would be masked and its property refused a
  // fingerprint.
  const literals = templateLiteralsOf(node);
  const walk = (value: unknown): void => {
    if (typeof value === 'string') {
      if (
        value.length >= MIN_NEEDLE_LENGTH &&
        dynamicReferenceTokens(value).length === 0 &&
        !literals.some((literal) => literal.includes(value)) &&
        carriesSecretText(value)
      ) {
        addDerivedSecretText(secrets, value);
      }
    } else if (Array.isArray(value)) value.forEach(walk);
    else if (value !== null && typeof value === 'object') Object.values(value).forEach(walk);
  };
  walk(result);
}

/** Every template string in `node`, with its `{{resolve:...}}` tokens cut out. */
function templateLiteralsOf(node: unknown): string[] {
  const out: string[] = [];
  const walk = (value: unknown): void => {
    if (typeof value === 'string') {
      let cursor = 0;
      for (const span of dynamicReferenceSpans(value)) {
        out.push(value.slice(cursor, span.start));
        cursor = span.end;
      }
      out.push(value.slice(cursor));
    } else if (Array.isArray(value)) value.forEach(walk);
    else if (value !== null && typeof value === 'object') Object.values(value).forEach(walk);
  };
  walk(node);
  return out.filter((text) => text !== '');
}

/** Does `text` hold a `MIN_NEEDLE_LENGTH`-character run of `secret`? */
function sharesFloorRun(text: string, secret: string): boolean {
  for (let i = 0; i + MIN_NEEDLE_LENGTH <= secret.length; i++) {
    if (text.includes(secret.slice(i, i + MIN_NEEDLE_LENGTH))) return true;
  }
  return false;
}

/**
 * The state walk's last pass (go-to-k/cdkd#7844): a string leaf holding text
 * a `Fn::Split` / `Fn::Base64` of this pass derived from a secret, outside any
 * `{{resolve:...}}` token, is persisted as the mask, whole.
 */
export function flattenDerivedSecretText<T>(value: T, secrets: RecordedSecretValues): T {
  const texts = [...derivedSecretTextOf(secrets)];
  if (texts.length === 0) return value;
  const holds = (leaf: string): boolean => {
    if (leaf === SECRET_MASK) return false;
    const outside: string[] = [];
    let cursor = 0;
    for (const span of dynamicReferenceSpans(leaf)) {
      outside.push(leaf.slice(cursor, span.start));
      cursor = span.end;
    }
    outside.push(leaf.slice(cursor));
    return texts.some((text) => outside.some((part) => part.includes(text)));
  };
  const walk = (node: unknown): unknown => {
    if (typeof node === 'string') return holds(node) ? SECRET_MASK : node;
    if (node === null || typeof node !== 'object') return node;
    if (Array.isArray(node)) {
      const out = node.map(walk);
      return out.some((item, i) => item !== node[i]) ? out : node;
    }
    if (!isPlainRecord(node)) return node;
    let out: Record<string, unknown> | undefined;
    for (const [key, child] of Object.entries(node)) {
      const next = walk(child);
      if (next === child) continue;
      out ??= Object.assign(Object.create(null) as Record<string, unknown>, node);
      out[key] = next;
    }
    return out ?? node;
  };
  return walk(value) as T;
}

function isPlainRecord(value: object): value is Record<string, unknown> {
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}
