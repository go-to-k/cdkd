import { AsyncLocalStorage } from 'node:async_hooks';
import type { RecordedSecretValues } from './pairs.js';

/** Holds tokens only, never values. */
const stamps = new WeakMap<RecordedSecretValues, WeakMap<object, Set<string>>>();
/**
 * The inner Map is deliberately not weak (unlike stamps): a fold must iterate it to carry it into
 * an accumulator.
 */
const secretStamps = new WeakMap<RecordedSecretValues, Map<object, Set<string>>>();
const path = new AsyncLocalStorage<ReadonlyArray<object>>();
const suspended = new AsyncLocalStorage<true>();

export function withoutConsumptionStamps<T>(fn: () => T): T {
  return suspended.run(true, fn);
}

export function withConsumptionScope<T>(node: object, fn: () => Promise<T>): Promise<T> {
  return path.run([...(path.getStore() ?? []), node], fn);
}

export function consumptionDepth(): number {
  return path.getStore()?.length ?? 0;
}

export function hasSecretStamps(secrets: RecordedSecretValues): boolean {
  return (secretStamps.get(secrets)?.size ?? 0) > 0;
}

export function consumptionScopeOpenFor(node: object): boolean {
  const nodes = path.getStore();
  return nodes !== undefined && nodes[nodes.length - 1] === node;
}

function stamp(
  table: WeakMap<object, Set<string>> | Map<object, Set<string>>,
  nodes: ReadonlyArray<object>,
  token: string
): void {
  for (const node of nodes) {
    let set = table.get(node);
    if (set === undefined) {
      set = new Set();
      table.set(node, set);
    }
    set.add(token);
  }
}

export function noteReferenceConsumed(
  secrets: RecordedSecretValues,
  token: string,
  secret: boolean
): void {
  if (suspended.getStore() === true) return;
  const nodes = path.getStore();
  if (nodes === undefined || nodes.length === 0) return;
  let table = stamps.get(secrets);
  if (table === undefined) {
    table = new WeakMap();
    stamps.set(secrets, table);
  }
  stamp(table, nodes, token);
  if (secret) stamp(secretTableOf(secrets), nodes, token);
}

/** The outermost intrinsics that wrote a secret in another spelling, which no needle need find. */
const escapedIn = new WeakMap<RecordedSecretValues, Set<object>>();

function escapedSetOf(secrets: RecordedSecretValues): Set<object> {
  let set = escapedIn.get(secrets);
  if (set === undefined) {
    set = new Set();
    escapedIn.set(secrets, set);
  }
  return set;
}

export function noteSecretEscaped(secrets: RecordedSecretValues): void {
  const outermost = path.getStore()?.[0];
  if (outermost !== undefined) escapedSetOf(secrets).add(outermost);
}

export function escapesSecret(secrets: RecordedSecretValues, node: object): boolean {
  return escapedIn.get(secrets)?.has(node) === true;
}

function secretTableOf(secrets: RecordedSecretValues): Map<object, Set<string>> {
  let table = secretStamps.get(secrets);
  if (table === undefined) {
    table = new Map();
    secretStamps.set(secrets, table);
  }
  return table;
}

/**
 * Persist-only: never add these to the secrets map, where log maskers and detectors would see
 * them.
 */
const derivedText = new WeakMap<RecordedSecretValues, Set<string>>();

export function derivedSecretTextOf(secrets: RecordedSecretValues): ReadonlySet<string> {
  return derivedText.get(secrets) ?? new Set();
}

function derivedTextSetOf(secrets: RecordedSecretValues): Set<string> {
  let set = derivedText.get(secrets);
  if (set === undefined) {
    set = new Set();
    derivedText.set(secrets, set);
  }
  return set;
}

export function addDerivedSecretText(secrets: RecordedSecretValues, text: string): void {
  derivedTextSetOf(secrets).add(text);
}

export function carrySecretConsumption(from: RecordedSecretValues, to: RecordedSecretValues): void {
  for (const text of derivedText.get(from) ?? []) addDerivedSecretText(to, text);
  for (const node of escapedIn.get(from) ?? []) escapedSetOf(to).add(node);
  const source = secretStamps.get(from);
  if (source === undefined || source.size === 0) return;
  const target = secretTableOf(to);
  for (const [node, tokens] of source) {
    const set = target.get(node);
    if (set === undefined) target.set(node, new Set(tokens));
    else for (const token of tokens) set.add(token);
  }
}

export function shareSecretConsumption(
  scope: RecordedSecretValues,
  pass: RecordedSecretValues
): void {
  secretStamps.set(scope, secretTableOf(pass));
  derivedText.set(scope, derivedTextSetOf(pass));
  escapedIn.set(scope, escapedSetOf(pass));
}

/** A bag that others were folded into holds only their secret stamps. */
export function referencesConsumedBy(
  secrets: RecordedSecretValues,
  node: object
): ReadonlySet<string> {
  return new Set([
    ...(stamps.get(secrets)?.get(node) ?? []),
    ...secretReferencesConsumedBy(secrets, node),
  ]);
}

export function secretReferencesConsumedBy(
  secrets: RecordedSecretValues,
  node: object
): ReadonlySet<string> {
  return secretStamps.get(secrets)?.get(node) ?? new Set();
}
