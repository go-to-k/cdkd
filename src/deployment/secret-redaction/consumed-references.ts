import { AsyncLocalStorage } from 'node:async_hooks';
import type { RecordedSecretValues } from './pairs.js';

/**
 * Which `{{resolve:...}}` references each template OBJECT's resolution
 * CONSUMED, per pass bag (go-to-k/cdkd#7050): the generic taint the persist
 * walk masks by.
 *
 * Written by the resolver at its two central seams, so no construct can opt
 * out. `resolveValue` runs each intrinsic object it dispatches inside
 * {@link withConsumptionScope}, and every replacement of a reference
 * (`log-twin-pass.ts`, all three replacement sites) adds its token to every
 * object on the async call path at that moment, so a construct added later,
 * or one no arm reads (`Fn::Select`, `Fn::Split`, `Fn::Base64`, `Fn::If`, a
 * nested `Fn::Join`), is stamped like the rest. The path is the async
 * context's, so a concurrent sibling's replacement never stamps it.
 *
 * Holds tokens only, never a value. The table is weak in both keys.
 *
 * go-to-k/cdkd#7844: each stamp also carries the VERDICT the replacement
 * took, so the persist walk asks "did this leaf's resolution consume a
 * SECRET?" by provenance ({@link secretReferencesConsumedBy}), never by
 * searching the leaf for the secret's text: an `Fn::Split` piece, a
 * `Fn::Base64` encoding or anything a future intrinsic derives spells no
 * needle.
 */
const stamps = new WeakMap<RecordedSecretValues, WeakMap<object, Set<string>>>();
/**
 * The SECRET half, a recording kind (`secret-consumption`,
 * `recording.ts`): a map, not a weak one, so a fold can carry it into an
 * accumulator (the deploy's outputs bag) and a live scope can share it. It
 * holds the pass's own template nodes, and lives as long as the pass bag.
 */
const secretStamps = new WeakMap<RecordedSecretValues, Map<object, Set<string>>>();
const path = new AsyncLocalStorage<ReadonlyArray<object>>();
const suspended = new AsyncLocalStorage<true>();

/**
 * Run `fn` without stamping: a value RE-RESOLVED out of a persisted record
 * (go-to-k/cdkd#4800) carries the producer's own redacted spelling, so its
 * reader's leaf is positioned by that provenance, not tainted by it.
 */
export function withoutConsumptionStamps<T>(fn: () => T): T {
  return suspended.run(true, fn);
}

/** Run `fn` with `node` on the consumption path. */
export function withConsumptionScope<T>(node: object, fn: () => Promise<T>): Promise<T> {
  return path.run([...(path.getStore() ?? []), node], fn);
}

/**
 * How many intrinsic calls are on the path (go-to-k/cdkd#7844): `1` inside the
 * OUTERMOST call of a value, the one whose result a template position holds.
 */
export function consumptionDepth(): number {
  return path.getStore()?.length ?? 0;
}

/** Did the pass owning `secrets` consume any SECRET reference at all? */
export function hasSecretStamps(secrets: RecordedSecretValues): boolean {
  return (secretStamps.get(secrets)?.size ?? 0) > 0;
}

/** Is `node` the innermost object on the path (its scope already open)? */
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

/**
 * Note that the pass owning `secrets` replaced `token` for every object on the
 * path, with the replacement's `secret` verdict (a caller that cannot prove
 * the value public passes `true`).
 */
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

function secretTableOf(secrets: RecordedSecretValues): Map<object, Set<string>> {
  let table = secretStamps.get(secrets);
  if (table === undefined) {
    table = new Map();
    secretStamps.set(secrets, table);
  }
  return table;
}

/**
 * go-to-k/cdkd#7844: the TEXT a `Fn::Split` / `Fn::Base64` derived from a
 * secret (`recordDerivedSecretText`), per pass bag. PERSIST-ONLY: read by the
 * state walk's last pass (`flattenDerivedSecretText`), which masks a leaf
 * holding one wherever the position arm cannot place it (a provider's
 * `attributes` echo). Never a map entry, so no log masker or detector sees it
 * (the log side is #7839's log-only needles). Part of the same recording kind.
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

/** Fold `from`'s secret stamps into `to` (`recording.ts`, `secret-consumption`). */
export function carrySecretConsumption(from: RecordedSecretValues, to: RecordedSecretValues): void {
  for (const text of derivedText.get(from) ?? []) addDerivedSecretText(to, text);
  const source = secretStamps.get(from);
  if (source === undefined || source.size === 0) return;
  const target = secretTableOf(to);
  for (const [node, tokens] of source) {
    const set = target.get(node);
    if (set === undefined) target.set(node, new Set(tokens));
    else for (const token of tokens) set.add(token);
  }
}

/** A live scope records its secret stamps into its pass's table. */
export function shareSecretConsumption(
  scope: RecordedSecretValues,
  pass: RecordedSecretValues
): void {
  secretStamps.set(scope, secretTableOf(pass));
  derivedText.set(scope, derivedTextSetOf(pass));
}

/** The tokens the pass owning `secrets` replaced while resolving `node`. */
export function referencesConsumedBy(
  secrets: RecordedSecretValues,
  node: object
): ReadonlySet<string> {
  return stamps.get(secrets)?.get(node) ?? new Set();
}

/**
 * The SECRET tokens (go-to-k/cdkd#7844) the pass owning `secrets` replaced
 * while resolving `node`: a non-empty answer means every leaf `node` resolved
 * to derives, by provenance, from a secret, whatever the intrinsics between
 * them did to its text.
 */
export function secretReferencesConsumedBy(
  secrets: RecordedSecretValues,
  node: object
): ReadonlySet<string> {
  return secretStamps.get(secrets)?.get(node) ?? new Set();
}
