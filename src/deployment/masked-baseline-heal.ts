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
  /** `readback` redacted with every secret of the record known. */
  readonly certified: Bag;
  readonly properties: Bag;
  /** The texts that may replace a mask at a declared reference. */
  readonly admissible: ReadonlySet<string>;
  readonly plaintexts: readonly string[];
  /** Whether AWS holds, at each declared reference, what it resolves to now. */
  readonly isEachSecretCurrent: boolean;
  /** Properties where state names a mask at a place the template does not declare. */
  readonly namedKeys: ReadonlySet<string>;
}

/**
 * What may stand in the baseline for each value AWS returned: `***` at every place that may show a
 * secret. `undeclared` collects the coordinates of texts the template does not spell.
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
  const mayAdopt = (text: string, path: NoEchoCoordinate): boolean =>
    input.isEachSecretCurrent &&
    !input.namedKeys.has(String(path[0])) &&
    !showsSecret(text) &&
    !isDocument(text) &&
    valueAtCoordinate(certified, path) === text;

  const walk = (
    live: unknown,
    declared: unknown,
    path: (string | number)[],
    spelled: ReadonlySet<string>
  ): unknown => {
    if (live === null || live === undefined || live === '') return live;
    if (typeof live !== 'object') {
      const text = String(live as string | number | boolean);
      if (typeof declared === 'string' && mentionsDynamicReference(declared)) {
        const own = valueAtCoordinate(certified, path);
        return typeof own === 'string' && admissible.has(own) ? own : SECRET_MASK;
      }
      if (declared !== undefined) return live === declared ? live : SECRET_MASK;
      if (spelled.has(text)) return live;
      if (!mayAdopt(text, path) && (typeof live === 'string' || showsSecret(text))) {
        return SECRET_MASK;
      }
      undeclared.push(path);
      return live;
    }
    if (Array.isArray(live)) {
      const list = Array.isArray(declared) ? declared : undefined;
      const pairing = list && listPairing(live, list, isSecretReference);
      if (declared !== undefined && pairing === undefined) {
        return live.map((_, i) => onlyReferences(valueAtCoordinate(certified, [...path, i])));
      }
      return live.map((item, i) => {
        const own = list?.[list.findIndex((_, at) => pairing!(at) === i)];
        return walk(item, own, [...path, i], own === undefined ? spelled : literalsOf(own));
      });
    }
    const bag = isBag(declared) ? declared : undefined;
    if (declared !== undefined && bag === undefined) return SECRET_MASK;
    return Object.fromEntries(
      Object.entries(live).map(([key, child]) => [
        key,
        walk(child, bag && Object.hasOwn(bag, key) ? bag[key] : undefined, [...path, key], spelled),
      ])
    );
  };
  const onlyReferences = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(onlyReferences);
    if (isBag(value)) {
      return Object.fromEntries(
        Object.entries(value).map(([key, child]) => [key, onlyReferences(child)])
      );
    }
    return typeof value === 'string' && admissible.has(value) ? value : SECRET_MASK;
  };
  const bag = Object.fromEntries(
    Object.entries(readback).map(([key, value]) => [
      key,
      RENDERED_DEFINITION_KEYS.has(key)
        ? onlyReferences(certified[key])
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

function isBag(value: unknown): value is Bag {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const literalsOf = (declared: unknown): ReadonlySet<string> =>
  new Set([...wholeStringLeavesOf(declared)].filter((text) => !mentionsDynamicReference(text)));

function isDocument(text: string): boolean {
  return /^\s*[[{]/.test(text);
}
