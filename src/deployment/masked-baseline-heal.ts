import { isDeepStrictEqual } from 'node:util';
import { valueAtCoordinate, type NoEchoCoordinate } from './secret-redaction/noecho-leaves.js';
import { listPairing, secretReferenceTest } from './secret-redaction/off-template-echo/pairing.js';
import { escaped } from './secret-redaction/list-content-pairing.js';
import { SECRET_MASK } from './secret-redaction/pairs.js';
import { mentionsDynamicReference } from './secret-redaction/recorded-secrecy.js';
import { RENDERED_DEFINITION_KEYS } from './secret-redaction/redact-path/definition.js';
import { wholeStringLeavesOf } from './secret-redaction.js';

type Bag = Record<string, unknown>;

export interface HealInput {
  readonly readback: Bag;
  /** The baseline to repair, in the order of `readback`. */
  readonly previous: Bag;
  /** `readback` redacted with every secret of the record known. */
  readonly certified: Bag;
  readonly properties: Bag;
  /** The texts that may replace a mask at a declared reference. */
  readonly admissible: ReadonlySet<string>;
  readonly plaintexts: readonly string[];
  /** A recorded text with what each of its references resolves to now. */
  readonly resolvedText: (text: string) => string;
  /** Whether AWS holds, at each declared reference, what it resolves to now. */
  readonly isEachSecretCurrent: boolean;
  /** Properties where state names a mask at a place the template does not declare. */
  readonly namedKeys: ReadonlySet<string>;
}

/**
 * What may stand in the baseline for each value AWS returned: `***` at every place that may show a
 * secret. `undeclared` collects the coordinates where AWS differs from what the template spells.
 */
export function healedReadback(input: HealInput): {
  bag: Bag;
  undeclared: readonly (string | number)[][];
} {
  const { readback, certified, properties, admissible, plaintexts } = input;
  const undeclared: (string | number)[][] = [];
  const isSecretReference = secretReferenceTest();
  const showsSecret = (text: string): boolean =>
    plaintexts.some((secret) => text.includes(secret) || text.includes(escaped(secret)));
  const mayAdoptBelow = (path: NoEchoCoordinate): boolean =>
    input.isEachSecretCurrent && !input.namedKeys.has(String(path[0]));
  const mayAdopt = (live: unknown, path: NoEchoCoordinate): boolean =>
    mayAdoptBelow(path) &&
    !showsSecret(String(live)) &&
    !isDocument(String(live)) &&
    valueAtCoordinate(certified, path) === live;
  // A position alone does not say that AWS holds the current value there.
  const referenceAt = (live: unknown, path: NoEchoCoordinate): string | undefined => {
    const own = valueAtCoordinate(certified, path);
    return typeof own === 'string' && admissible.has(own) && input.resolvedText(own) === live
      ? own
      : undefined;
  };
  // A key can be a secret too, unless state shows it already.
  const mayShowKey = (key: string, path: NoEchoCoordinate): boolean =>
    valueAtCoordinate(input.previous, path) !== undefined ||
    (mayAdoptBelow(path) && !showsSecret(key));

  const walk = (
    live: unknown,
    declared: unknown,
    path: (string | number)[],
    spelled: ReadonlySet<string>
  ): unknown => {
    if (live === null || isEmpty(live)) {
      if (declared !== undefined) {
        return live === declared || isDeepStrictEqual(live, declared) ? live : SECRET_MASK;
      }
      if (!mayAdoptBelow(path)) return SECRET_MASK;
      undeclared.push(path);
      return live;
    }
    if (typeof live !== 'object') {
      if (typeof declared === 'string' && mentionsDynamicReference(declared)) {
        return referenceAt(live, path) ?? SECRET_MASK;
      }
      if (declared !== undefined) return live === declared ? live : SECRET_MASK;
      if (typeof live === 'string' && spelled.has(live)) return live;
      if (!mayAdopt(live, path)) return SECRET_MASK;
      undeclared.push(path);
      return live;
    }
    if (Array.isArray(live)) {
      const list = Array.isArray(declared) ? declared : undefined;
      const pairing = list && listPairing(live, list, isSecretReference);
      if (declared !== undefined && pairing === undefined) {
        return onlyReferences(live, path);
      }
      return live.map((item, i) => {
        const own = list?.[list.findIndex((_, at) => pairing!(at) === i)];
        return walk(item, own, [...path, i], own === undefined ? spelled : literalsOf(own));
      });
    }
    const bag = isBag(declared) ? declared : undefined;
    if (declared !== undefined && bag === undefined) return SECRET_MASK;
    const isDeclared = (key: string): boolean => bag !== undefined && Object.hasOwn(bag, key);
    if (Object.keys(live).some((key) => !isDeclared(key) && !mayShowKey(key, [...path, key]))) {
      return SECRET_MASK;
    }
    if (bag && Object.keys(bag).some((key) => !Object.hasOwn(live, key))) undeclared.push(path);
    return Object.fromEntries(
      Object.entries(live).map(([key, child]) => [
        key,
        walk(child, isDeclared(key) ? bag![key] : undefined, [...path, key], spelled),
      ])
    );
  };
  const onlyReferences = (value: unknown, path: (string | number)[]): unknown => {
    if (isEmpty(value)) return SECRET_MASK;
    if (Array.isArray(value)) return value.map((item, i) => onlyReferences(item, [...path, i]));
    if (isBag(value)) {
      if (Object.keys(value).some((key) => !mayShowKey(key, [...path, key]))) return SECRET_MASK;
      return Object.fromEntries(
        Object.entries(value).map(([key, child]) => [key, onlyReferences(child, [...path, key])])
      );
    }
    return referenceAt(value, path) ?? SECRET_MASK;
  };
  const bag = Object.fromEntries(
    Object.entries(readback).map(([key, value]) => [
      key,
      RENDERED_DEFINITION_KEYS.has(key)
        ? onlyReferences(value, [key])
        : walk(
            value,
            Object.hasOwn(properties, key) ? properties[key] : undefined,
            [key],
            new Set()
          ),
    ])
  );
  return { bag, undeclared };
}

const isEmpty = (value: unknown): boolean =>
  value === null ||
  value === undefined ||
  value === '' ||
  (typeof value === 'object' && Object.keys(value).length === 0);

function isBag(value: unknown): value is Bag {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const literalsOf = (declared: unknown): ReadonlySet<string> =>
  new Set([...wholeStringLeavesOf(declared)].filter((text) => !mentionsDynamicReference(text)));

function isDocument(text: string): boolean {
  return /^\s*[[{]/.test(text);
}
