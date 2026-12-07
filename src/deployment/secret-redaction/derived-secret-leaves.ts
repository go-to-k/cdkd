import {
  addDerivedSecretText,
  derivedSecretTextOf,
  hasSecretStamps,
  secretReferencesConsumedBy,
} from './consumed-references.js';
import { dynamicReferenceSpans, dynamicReferenceTokens } from './redact-path/reference-tokens.js';
import { SECRET_MASK, resolvedPlaintextOf, type RecordedSecretValues } from './pairs.js';
import { MIN_NEEDLE_LENGTH, isSingleDynamicReferenceToken } from './rules.js';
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
  // from a secret is refused before the read
  // (`intrinsic-resolver/cross-stack/derived-name.ts`).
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
  // No secret consumed by this pass (every ordinary deploy): no walk at all.
  if (!hasSecretStamps(secrets)) return false;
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
 * (an AZ name, a CIDR block, a mapping value): their result never carries the
 * secret's text, whatever input chose it.
 */
const SECRET_TEXT_INTRINSICS: ReadonlySet<string> = new Set(['Fn::Split', 'Fn::Base64']);

/** The intrinsics whose RESULT is drawn from a public domain (see above). */
const PUBLIC_DOMAIN_INTRINSICS: ReadonlySet<string> = new Set([
  'Fn::GetAZs',
  'Fn::Cidr',
  'Fn::FindInMap',
  'Fn::Equals',
  'Fn::And',
  'Fn::Or',
  'Fn::Not',
]);

/**
 * Does the RESULT of `node` carry text a `Fn::Split` / `Fn::Base64` cut or
 * encoded out of a secret (a stamped dynamic reference, or a `NoEcho`
 * parameter `readsNoEcho` names)? A public-domain call stops the walk: its
 * result is an AZ, a block or a mapping value whatever chose it, except a
 * `Fn::FindInMap` `DefaultValue`, which it returns as given.
 */
function resultCarriesSecretText(
  node: unknown,
  secrets: RecordedSecretValues,
  readsNoEcho: (node: object) => boolean
): boolean {
  if (node === null || typeof node !== 'object') return false;
  if (Array.isArray(node))
    return node.some((n) => resultCarriesSecretText(n, secrets, readsNoEcho));
  const key = intrinsicKeyOf(node);
  const record = node as Record<string, unknown>;
  if (key !== undefined && SECRET_TEXT_INTRINSICS.has(key)) {
    if (secretReferencesConsumedBy(secrets, node).size > 0 || readsNoEcho(node)) return true;
  }
  if (key === 'Fn::FindInMap') {
    const args = record[key];
    const options = Array.isArray(args) ? args[3] : undefined;
    return (
      options !== null &&
      typeof options === 'object' &&
      resultCarriesSecretText(
        (options as Record<string, unknown>)['DefaultValue'],
        secrets,
        readsNoEcho
      )
    );
  }
  if (key !== undefined && PUBLIC_DOMAIN_INTRINSICS.has(key)) return false;
  return Object.values(record).some((n) => resultCarriesSecretText(n, secrets, readsNoEcho));
}

/**
 * After the resolver resolved the OUTERMOST intrinsic call `node` of a value
 * (the call a template position holds) to `result`: when that result carries
 * text a `Fn::Split` / `Fn::Base64` derived from a secret, each string leaf of
 * it that holds the secret's text is recorded into the pass's PERSIST-ONLY
 * derived text (`addDerivedSecretText`). The position arm masks the leaf the
 * template places; the state walk's last pass ({@link flattenDerivedSecretText})
 * masks a leaf EQUAL to that text wherever else it lands: a provider's
 * `attributes` (an SSM parameter's `Value` echo, found by the integ arm), a
 * readback the walk cannot position.
 *
 * Why only the outermost result, whole, and only by equality (review round 1
 * of go-to-k/cdkd#7844): an intermediate piece (`username`, `admin`, a JSON
 * key split off `{"username":"admin",...}` on `"`) is no value any template
 * position holds, so registering it masked every public leaf that merely
 * contained the word. A value that only EMBEDS the echoed text (an ARN around
 * a named piece) is not matched: the echo this closes is of the value sent.
 * A leaf under the needle floor is left to the position arm.
 */
export function recordDerivedSecretText(
  node: object,
  result: unknown,
  secrets: RecordedSecretValues,
  outermost: boolean,
  noEchoParameters: () => ReadonlyMap<string, readonly string[]> = () => new Map()
): void {
  if (!outermost) return;
  const stamped = hasSecretStamps(secrets);
  const noEcho = noEchoParameters();
  if (!stamped && noEcho.size === 0) return;
  const noEchoNames = new Set(noEcho.keys());
  const readsNoEcho = (n: object): boolean =>
    noEchoNames.size > 0 && readsNoEchoSource(n, { parameters: noEchoNames });
  if (!resultCarriesSecretText(node, secrets, readsNoEcho)) return;
  // A leaf is a needle only where it carries the secret's text (a run of it
  // at the needle floor, or the whole of a shorter one): a list's other
  // elements hold text the template or another input supplied. An unknown
  // plaintext (a conflicting pair) counts every leaf.
  const plaintexts: Array<string | undefined> = [];
  const walkStamps = (n: unknown): void => {
    if (n === null || typeof n !== 'object') return;
    if (Array.isArray(n)) return n.forEach(walkStamps);
    for (const token of secretReferencesConsumedBy(secrets, n)) {
      plaintexts.push(resolvedPlaintextOf(secrets, token));
    }
  };
  walkStamps(node);
  if (readsNoEcho(node)) plaintexts.push(...[...noEcho.values()].flat());
  const encodes = containsIntrinsic(node, 'Fn::Base64');
  const carriesSecretText = (leaf: string): boolean =>
    encodes ||
    plaintexts.some(
      (plaintext) =>
        plaintext === undefined || plaintext.includes(leaf) || sharesFloorRun(leaf, plaintext)
    );
  // Text the template itself spells inside `node` is public: a leaf inside
  // it (`host.example` split off `host.example-<secret>`) is no needle.
  const literals = templateLiteralsOf(node);
  const walk = (value: unknown): void => {
    if (typeof value === 'string') {
      if (
        value.length >= MIN_NEEDLE_LENGTH &&
        dynamicReferenceTokens(value).length === 0 &&
        !literals.some((literal) => literal.includes(value)) &&
        // The secret itself, unsplit: the value arms place it as its token.
        !plaintexts.includes(value) &&
        carriesSecretText(value)
      ) {
        addDerivedSecretText(secrets, value);
      }
    } else if (Array.isArray(value)) value.forEach(walk);
    else if (value !== null && typeof value === 'object') Object.values(value).forEach(walk);
  };
  walk(result);
}

/** Is there a `key` call anywhere in `node`? */
function containsIntrinsic(node: unknown, key: string): boolean {
  if (node === null || typeof node !== 'object') return false;
  if (Array.isArray(node)) return node.some((n) => containsIntrinsic(n, key));
  if (intrinsicKeyOf(node) === key) return true;
  return Object.values(node).some((n) => containsIntrinsic(n, key));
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
 * The state walk's last pass (go-to-k/cdkd#7844): a string leaf EQUAL to a
 * value this pass derived from a secret ({@link recordDerivedSecretText}) is
 * persisted as the mask. Equality, never containment: see there.
 */
export function flattenDerivedSecretText<T>(value: T, secrets: RecordedSecretValues): T {
  const texts = derivedSecretTextOf(secrets);
  if (texts.size === 0) return value;
  // The value arms ran first, so a whole secret inside the echo may already
  // be its token: compared with each token rendered back as its plaintext.
  const plaintextOf = new Map<string, string>();
  for (const [plaintext, expression] of secrets) {
    if (expression !== SECRET_MASK) plaintextOf.set(expression, plaintext);
  }
  const rendered = (leaf: string): string => {
    let out = '';
    let cursor = 0;
    for (const span of dynamicReferenceSpans(leaf)) {
      const token = leaf.slice(span.start, span.end);
      out += leaf.slice(cursor, span.start) + (plaintextOf.get(token) ?? token);
      cursor = span.end;
    }
    return out + leaf.slice(cursor);
  };
  const holds = (leaf: string): boolean =>
    leaf !== SECRET_MASK &&
    !isSingleDynamicReferenceToken(leaf) &&
    (texts.has(leaf) || texts.has(rendered(leaf)));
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

/**
 * The `derivedSecretLeaves` of a record written from `template` this pass
 * (go-to-k/cdkd#7844): each coordinate of `resolved` whose template node is a
 * call {@link derivesTransformedSecret} answers for. Plain objects descend by
 * key; a literal list by index where its length matches the resolved one,
 * else the whole list is the coordinate when any element derives.
 */
export function derivedSecretCoordinatesOf(
  template: unknown,
  resolved: unknown,
  secrets: RecordedSecretValues
): (string | number)[][] {
  const out: (string | number)[][] = [];
  if (!hasSecretStamps(secrets)) return out;
  const walk = (node: unknown, bag: unknown, path: (string | number)[]): void => {
    if (node === null || typeof node !== 'object' || bag === undefined) return;
    if (Array.isArray(node)) {
      if (Array.isArray(bag) && bag.length === node.length) {
        node.forEach((element, i) => walk(element, bag[i], [...path, i]));
      } else if (node.some((element) => derivesTransformedSecret(element, secrets))) {
        out.push(path);
      }
      return;
    }
    if (intrinsicKeyOf(node) !== undefined) {
      if (derivesTransformedSecret(node, secrets)) out.push(path);
      return;
    }
    if (bag === null || typeof bag !== 'object' || Array.isArray(bag)) return;
    for (const [key, child] of Object.entries(node)) {
      if (Object.hasOwn(bag, key))
        walk(child, (bag as Record<string, unknown>)[key], [...path, key]);
    }
  };
  walk(template, resolved, []);
  return out.filter((coordinate) => coordinate.length > 0);
}

/** A record's `derivedSecretLeaves`, a malformed field read as absent. */
export function derivedSecretLeavesOf(record: {
  derivedSecretLeaves?: unknown;
}): (string | number)[][] | undefined {
  const field = record.derivedSecretLeaves;
  if (!Array.isArray(field)) return undefined;
  const ok = field.every(
    (coordinate) =>
      Array.isArray(coordinate) &&
      coordinate.every((segment) => typeof segment === 'string' || typeof segment === 'number')
  );
  return ok ? (field as (string | number)[][]) : undefined;
}
