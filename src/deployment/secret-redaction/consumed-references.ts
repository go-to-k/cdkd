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
  return (secretStamps.get(secrets)?.size ?? 0) > 0 || (echoes.get(secrets)?.size ?? 0) > 0;
}

/** Whether a read took a masked value under its own name. Composed text leaves a pair instead. */
export function hasRepeatedMaskStamp(secrets: RecordedSecretValues): boolean {
  return [...(echoes.get(secrets)?.values() ?? [])].some((read) => read.masked && !read.composed);
}

/** Evaluate `fn` as its own outermost expression: its stamps reach no enclosing call. */
export function withDetachedConsumption<T>(fn: () => Promise<T>): Promise<T> {
  return path.run([], fn);
}

interface EchoRead {
  /** True on the call that read the attribute, false on the calls around it. */
  direct: boolean;
  /** Text derived from a secret; a read of whole references adds none. */
  readonly derived: Set<string>;
  /** The secrets a read of whole references served. */
  readonly whole: Set<string>;
  masked: boolean;
  /** False where the `NoEcho` rules alone find the value and repair its records. */
  repeats: boolean;
  /** Under another name than the property the producer took it from: no fingerprint follows it. */
  composed: boolean;
}

/** Calls that read an attribute repeating a secret its producer received. */
const echoes = new WeakMap<RecordedSecretValues, Map<object, EchoRead>>();

function echoTableOf(secrets: RecordedSecretValues): Map<object, EchoRead> {
  let table = echoes.get(secrets);
  if (table === undefined) {
    table = new Map();
    echoes.set(secrets, table);
  }
  return table;
}

function addEcho(table: Map<object, EchoRead>, node: object, read: EchoRead): void {
  const known = table.get(node);
  if (known === undefined) {
    table.set(node, { ...read, derived: new Set(read.derived), whole: new Set(read.whole) });
    return;
  }
  known.direct ||= read.direct;
  known.masked ||= read.masked;
  known.repeats ||= read.repeats;
  known.composed ||= read.composed;
  for (const text of read.derived) known.derived.add(text);
  for (const text of read.whole) known.whole.add(text);
}

/** `derived` undefined: the attribute holds only whole references, which the pairs place. */
export function noteSecretEcho(
  secrets: RecordedSecretValues,
  derived: readonly string[] | undefined,
  whole: readonly string[] = [],
  { repeats = true, composed = false }: { repeats?: boolean; composed?: boolean } = {}
): void {
  const nodes = path.getStore() ?? [];
  nodes.forEach((node, i) => {
    addEcho(echoTableOf(secrets), node, {
      direct: i === nodes.length - 1,
      derived: new Set(derived ?? []),
      whole: new Set(whole),
      masked: derived !== undefined,
      repeats,
      composed,
    });
  });
}

export function secretEchoOf(secrets: RecordedSecretValues, node: object): EchoRead | undefined {
  return echoes.get(secrets)?.get(node);
}

/** `Fn::Select` calls that took public text beside a secret; true where a reference holds it. */
const publicPieceCalls = new WeakMap<RecordedSecretValues, Map<object, boolean>>();

function publicPieceCallsOf(secrets: RecordedSecretValues): Map<object, boolean> {
  let calls = publicPieceCalls.get(secrets);
  if (calls === undefined) {
    calls = new Map();
    publicPieceCalls.set(secrets, calls);
  }
  return calls;
}

/** For the call being resolved. A later resolution that takes something else withdraws it. */
export function notePublicPiece(
  secrets: RecordedSecretValues,
  taken: boolean,
  besideReference: boolean
): void {
  const node = path.getStore()?.at(-1);
  if (node === undefined) return;
  if (taken) publicPieceCallsOf(secrets).set(node, besideReference);
  else publicPieceCalls.get(secrets)?.delete(node);
}

/** Public text beside the value of an attribute, recorded as it is. */
export function isPublicPiece(secrets: RecordedSecretValues, node: object): boolean {
  return publicPieceCalls.get(secrets)?.get(node) === false;
}

/** Also beside a reference, which a plan cannot cut, so the record keeps the mask there. */
export function holdsNoSecretText(secrets: RecordedSecretValues, node: object): boolean {
  return publicPieceCalls.get(secrets)?.has(node) === true;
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
  for (const [node, read] of echoes.get(from) ?? []) addEcho(echoTableOf(to), node, read);
  for (const [node, beside] of publicPieceCalls.get(from) ?? []) {
    publicPieceCallsOf(to).set(node, beside);
  }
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
  echoes.set(scope, echoTableOf(pass));
  publicPieceCalls.set(scope, publicPieceCallsOf(pass));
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
