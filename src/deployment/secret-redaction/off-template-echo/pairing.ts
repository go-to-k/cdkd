import { isScalar } from '../scalar-text.js';
import { identityKeyFor } from '../identity-keys.js';
import { pairListByContent, type Pairs } from '../list-content-pairing.js';
import type { NoEchoCoordinate } from '../noecho-leaves.js';
import { mentionsMask, opensDynamicReferenceTo } from '../recorded-secrecy.js';
import { dynamicReferenceTokens } from '../redact-path/reference-tokens.js';
import { isPlainObject } from '../rules.js';

export type SecretReferenceTest = (token: string) => boolean;

/**
 * The pairs of one pass, which makes its own test: the callers ask again for each masked leaf. No
 * pass may change a list in place.
 */
const pairsOfPass = new WeakMap<SecretReferenceTest, Pairs>();

/**
 * A plain `ssm` token surviving in persisted properties names a SecureString, so it is secret
 * unless proven public.
 */
export function secretReferenceTest(provenPublic?: ProvenPublicValue): SecretReferenceTest {
  return (token) =>
    opensDynamicReferenceTo(token, 'ssm-secure') ||
    opensDynamicReferenceTo(token, 'secretsmanager') ||
    (opensDynamicReferenceTo(token, 'ssm') && provenPublic?.(token) === undefined);
}

export type ProvenPublicValue = (token: string) => string | undefined;

export function plaintextFor(recorded: string, readback: unknown): string | undefined {
  if (typeof readback !== 'string' || readback === recorded || mentionsMask(readback)) {
    return undefined;
  }
  const tokens = dynamicReferenceTokens(recorded);
  if (tokens.length === 1) {
    const at = recorded.indexOf(tokens[0]!);
    const prefix = recorded.slice(0, at);
    const suffix = recorded.slice(at + tokens[0]!.length);
    if (
      readback.length >= prefix.length + suffix.length &&
      readback.startsWith(prefix) &&
      readback.endsWith(suffix)
    ) {
      return readback.slice(prefix.length, readback.length - suffix.length);
    }
    return undefined;
  }
  return tokens.length > 1 ? readback : undefined;
}

export function secretReferenceLeaves(
  bag: unknown,
  isSecretReference: SecretReferenceTest
): Array<{ coordinate: (string | number)[]; text: string }> {
  const out: Array<{ coordinate: (string | number)[]; text: string }> = [];
  const walk = (node: unknown, path: (string | number)[]): void => {
    if (typeof node === 'string') {
      if (dynamicReferenceTokens(node).some((token) => isSecretReference(token))) {
        out.push({ coordinate: path, text: node });
      }
      return;
    }
    if (Array.isArray(node)) {
      node.forEach((item, i) => walk(item, [...path, i]));
      return;
    }
    if (isPlainObject(node)) {
      for (const [key, value] of Object.entries(node)) walk(value, [...path, key]);
    }
  };
  walk(bag, []);
  return out;
}

export function corroborates(
  live: unknown,
  recorded: unknown,
  isSecretReference: SecretReferenceTest
): boolean {
  if (typeof recorded === 'string') {
    if (mentionsMask(recorded)) return true;
    if (dynamicReferenceTokens(recorded).some((token) => isSecretReference(token))) {
      return isScalar(live);
    }
    return live === recorded;
  }
  if (Array.isArray(recorded)) {
    return (
      Array.isArray(live) &&
      live.length === recorded.length &&
      recorded.every((item, i) => corroborates(live[i], item, isSecretReference))
    );
  }
  if (isPlainObject(recorded)) {
    return (
      isPlainObject(live) &&
      Object.entries(recorded).every(
        ([key, value]) =>
          Object.hasOwn(live, key) && corroborates(live[key], value, isSecretReference)
      )
    );
  }
  return live === recorded;
}

/**
 * Positional pairing needs every element to corroborate, else a reorder hands over another item's
 * public value.
 */
export function listPairing(
  live: readonly unknown[],
  recorded: readonly unknown[],
  isSecretReference: SecretReferenceTest,
  listKeys?: readonly string[]
): ((recordedIndex: number) => number | undefined) | undefined {
  const key = identityKeyFor(live, recorded, listKeys);
  if (key !== undefined) {
    // NaN and object identities keep the linear `===` scan: a Map key would match NaN to itself,
    // which `===` never does.
    let firstIndex: Map<unknown, number> | undefined;
    return (index) => {
      const element = recorded[index];
      if (!isPlainObject(element)) return undefined;
      const wanted = element[key];
      if (typeof wanted === 'object' || Number.isNaN(wanted)) {
        const found = live.findIndex((item) => isPlainObject(item) && item[key] === wanted);
        return found < 0 ? undefined : found;
      }
      if (firstIndex === undefined) {
        firstIndex = new Map();
        live.forEach((item, i) => {
          if (isPlainObject(item) && !firstIndex!.has(item[key])) firstIndex!.set(item[key], i);
        });
      }
      return firstIndex.get(wanted);
    };
  }
  if (
    live.length === recorded.length &&
    recorded.every((item, i) => corroborates(live[i], item, isSecretReference))
  ) {
    return (index) => index;
  }
  let known = pairsOfPass.get(isSecretReference);
  if (known === undefined) pairsOfPass.set(isSecretReference, (known = new Map()));
  const order = pairListByContent(live, recorded, known);
  return order && ((index) => order[index]);
}

export function readbackValueAt(
  readback: unknown,
  properties: unknown,
  coordinate: NoEchoCoordinate,
  isSecretReference: SecretReferenceTest
): unknown {
  let live = readback;
  let recorded = properties;
  for (const segment of coordinate) {
    if (typeof segment === 'number') {
      if (!Array.isArray(live) || !Array.isArray(recorded)) return undefined;
      const index = listPairing(live, recorded, isSecretReference)?.(segment);
      if (index === undefined) return undefined;
      live = live[index];
      recorded = recorded[segment];
      continue;
    }
    if (!isPlainObject(live) || !Object.hasOwn(live, segment)) return undefined;
    live = live[segment];
    recorded = isPlainObject(recorded) ? recorded[segment] : undefined;
  }
  return live;
}

export function readbackPathOf(
  readback: unknown,
  properties: unknown,
  coordinate: NoEchoCoordinate,
  isSecretReference: SecretReferenceTest
): (string | number)[] | undefined {
  const path: (string | number)[] = [];
  let live = readback;
  let recorded = properties;
  for (const segment of coordinate) {
    if (typeof segment === 'number') {
      if (!Array.isArray(live) || !Array.isArray(recorded)) return undefined;
      const index = listPairing(live, recorded, isSecretReference)?.(segment);
      if (index === undefined) return undefined;
      path.push(index);
      live = live[index];
      recorded = recorded[segment];
      continue;
    }
    if (!isPlainObject(live) || !Object.hasOwn(live, segment)) return undefined;
    path.push(segment);
    live = live[segment];
    recorded = isPlainObject(recorded) ? recorded[segment] : undefined;
  }
  return path;
}

/**
 * Every place `coordinate` can mean, as its item may be one `source` lacks at any level. With
 * `complete`, `source` held every item, so only a list that cannot be paired leaves it open.
 */
export function possiblePathsOf(
  live: unknown,
  source: unknown,
  coordinate: NoEchoCoordinate,
  isSecretReference: SecretReferenceTest,
  complete = false
): (string | number)[][] {
  const [segment, ...rest] = coordinate;
  if (segment === undefined) return [[]];
  const below = (at: string | number, node: unknown, from: unknown): (string | number)[][] =>
    possiblePathsOf(node, from, rest, isSecretReference, complete).map((path) => [at, ...path]);
  if (typeof segment === 'string') {
    if (!isPlainObject(live) || !Object.hasOwn(live, segment)) return [[...coordinate]];
    return below(segment, live[segment], isPlainObject(source) ? source[segment] : undefined);
  }
  if (!Array.isArray(live)) return [];
  const recorded: readonly unknown[] = Array.isArray(source) ? source : [];
  const pairing = listPairing(live, recorded, isSecretReference);
  const own = pairing?.(segment);
  if (complete && pairing && own === undefined) return [];
  const declared = new Set(pairing && recorded.map((_, i) => pairing(i)));
  return live.flatMap((item, i) =>
    i === own
      ? below(i, item, recorded[segment])
      : declared.has(i) || (complete && pairing)
        ? []
        : below(i, item, undefined)
  );
}
