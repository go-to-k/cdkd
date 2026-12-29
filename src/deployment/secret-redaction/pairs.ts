import { carryMaskOnlyMarks } from './mask-only.js';
import { singleSpanFrame } from './positions.js';
import { mergeReferenceProvenance } from './reference-provenance.js';
import { boundParameterText } from '../../utils/parameter-types.js';

export type RecordedSecretValues = Map<string, string>;

export const SECRET_MASK = '***';

/**
 * Keyed by map INSTANCE: copies and derived maps deliberately start without pairs, as they
 * resolved nothing.
 */
const resolvedPairsOf = new WeakMap<RecordedSecretValues, Map<string, string | symbol>>();

export const CONFLICTING_PLAINTEXT = Symbol('conflicting plaintext');

function pairsFor(secrets: RecordedSecretValues): Map<string, string | symbol> {
  let pairs = resolvedPairsOf.get(secrets);
  if (pairs === undefined) {
    pairs = new Map();
    resolvedPairsOf.set(secrets, pairs);
  }
  return pairs;
}

export function recordResolvedPair(
  secrets: RecordedSecretValues,
  expression: string,
  plaintext: string
): void {
  const pairs = pairsFor(secrets);
  const previous = pairs.get(expression);
  if (previous === undefined) pairs.set(expression, plaintext);
  else if (previous !== plaintext) pairs.set(expression, CONFLICTING_PLAINTEXT);
}

export function mergeResolvedPairs(from: RecordedSecretValues, to: RecordedSecretValues): void {
  carryMaskOnlyMarks(from, to);
  mergeReferenceProvenance(from, to);
  mergePairTables(from, to);
}

export function mergePairTables(from: RecordedSecretValues, to: RecordedSecretValues): void {
  for (const [plaintext, expression] of trimmedAliasesOf.get(from) ?? []) {
    recordTrimmedAlias(to, plaintext, expression);
  }
  carryPaddedPlaintexts(from, to);
  const pairs = resolvedPairsOf.get(from);
  if (pairs === undefined) return;
  for (const [expression, plaintext] of pairs) {
    if (typeof plaintext === 'string') recordResolvedPair(to, expression, plaintext);
    else pairsFor(to).set(expression, CONFLICTING_PLAINTEXT);
  }
}

/** Call before anything records into `view`. */
export function sharePairTable(view: RecordedSecretValues, pass: RecordedSecretValues): void {
  resolvedPairsOf.set(view, pairsFor(pass));
  let aliases = trimmedAliasesOf.get(pass);
  if (aliases === undefined) trimmedAliasesOf.set(pass, (aliases = new Map()));
  trimmedAliasesOf.set(view, aliases);
  let padded = paddedPlaintextsOf.get(pass);
  if (padded === undefined) paddedPlaintextsOf.set(pass, (padded = new Map()));
  paddedPlaintextsOf.set(view, padded);
}

export function resolvedPlaintextOf(
  secrets: RecordedSecretValues,
  expression: string
): string | undefined {
  const recorded = resolvedPairsOf.get(secrets)?.get(expression);
  return typeof recorded === 'string' ? recorded : undefined;
}

/** The trimmed texts a resolution records beside a padded plaintext: needles, not positions. */
const trimmedAliasesOf = new WeakMap<RecordedSecretValues, Map<string, string>>();

export function recordTrimmedAlias(
  secrets: RecordedSecretValues,
  plaintext: string,
  expression: string
): void {
  let aliases = trimmedAliasesOf.get(secrets);
  if (aliases === undefined) trimmedAliasesOf.set(secrets, (aliases = new Map()));
  aliases.set(plaintext, expression);
}

export function isTrimmedAlias(
  secrets: RecordedSecretValues,
  plaintext: string,
  expression: string
): boolean {
  if (trimmedAliasesOf.get(secrets)?.get(plaintext) === expression) return true;
  const resolved = resolvedPlaintextOf(secrets, expression);
  return (
    resolved !== undefined && resolved !== plaintext && boundParameterText(resolved) === plaintext
  );
}

/** Token to its untrimmed plaintexts. In memory only: never persist, log or use as a needle. */
const paddedPlaintextsOf = new WeakMap<RecordedSecretValues, Map<string, Set<string>>>();

export function recordPaddedPlaintext(
  secrets: RecordedSecretValues,
  token: string,
  plaintext: string
): void {
  let table = paddedPlaintextsOf.get(secrets);
  if (table === undefined) paddedPlaintextsOf.set(secrets, (table = new Map()));
  let texts = table.get(token);
  if (texts === undefined) table.set(token, (texts = new Set()));
  texts.add(plaintext);
}

export function paddedPlaintextsIn(
  secrets: RecordedSecretValues | undefined
): ReadonlyMap<string, ReadonlySet<string>> | undefined {
  const table = secrets === undefined ? undefined : paddedPlaintextsOf.get(secrets);
  return table === undefined || table.size === 0 ? undefined : table;
}

export function carryPaddedPlaintexts(
  from: RecordedSecretValues,
  to: RecordedSecretValues,
  tokens?: Iterable<string>
): void {
  const table = paddedPlaintextsIn(from);
  if (table === undefined || from === to) return;
  for (const token of tokens ?? [...table.keys()]) {
    for (const plaintext of table.get(token) ?? []) recordPaddedPlaintext(to, token, plaintext);
  }
}

export function resolvedExpressionsOf(secrets: RecordedSecretValues): string[] {
  return [...(resolvedPairsOf.get(secrets)?.keys() ?? [])];
}

export interface DynamicReferenceSubstitution {
  readonly token: string;
  readonly value: string;
  readonly secret: boolean;
}

/**
 * `parameterSpans` are non-empty, non-overlapping and ascending; absent when the resolver cannot
 * vouch for the offsets.
 */
export interface IntrinsicLeafResolution {
  readonly input: string;
  readonly output: string;
  readonly substitutions: readonly DynamicReferenceSubstitution[];
  readonly complete: boolean;
  readonly parameterSpans?: readonly ParameterSpan[];
}

/** `key` is the crossStackSourceKey of the RAW intrinsic, matching the association store's key. */
export interface ParameterSpan {
  readonly start: number;
  readonly length: number;
  readonly key: string;
}

const CONFLICTING_LEAF_RESOLUTION = Symbol('conflicting leaf resolution');

const intrinsicLeafResolutionsOf = new WeakMap<
  RecordedSecretValues,
  WeakMap<object, IntrinsicLeafResolution | typeof CONFLICTING_LEAF_RESOLUTION>
>();

const leafResolutionSourcesOf = new WeakMap<RecordedSecretValues, Set<RecordedSecretValues>>();

/** Linked, not copied: leaves are keyed weakly, so `from` cannot be listed. */
export function carryLeafResolutions(from: RecordedSecretValues, to: RecordedSecretValues): void {
  let sources = leafResolutionSourcesOf.get(to);
  if (sources === undefined) leafResolutionSourcesOf.set(to, (sources = new Set()));
  sources.add(from);
}

/** The bags whose record of a template node stands for `secrets`, its own first. */
export function leafResolutionBags(secrets: RecordedSecretValues): RecordedSecretValues[] {
  return [secrets, ...(leafResolutionSourcesOf.get(secrets) ?? [])];
}

function recordedLeafOf(
  secrets: RecordedSecretValues,
  source: object
): IntrinsicLeafResolution | undefined {
  let found: IntrinsicLeafResolution | undefined;
  for (const bag of leafResolutionBags(secrets)) {
    const leaf = intrinsicLeafResolutionsOf.get(bag)?.get(source);
    if (leaf === undefined) continue;
    if (leaf === CONFLICTING_LEAF_RESOLUTION) return undefined;
    if (found !== undefined && !sameLeafResolution(found, leaf)) return undefined;
    found = leaf;
  }
  return found;
}

export function recordIntrinsicLeafResolution(
  secrets: RecordedSecretValues,
  source: object,
  resolution: IntrinsicLeafResolution
): void {
  let leaves = intrinsicLeafResolutionsOf.get(secrets);
  if (leaves === undefined) {
    leaves = new WeakMap();
    intrinsicLeafResolutionsOf.set(secrets, leaves);
  }
  const copy: IntrinsicLeafResolution = {
    input: resolution.input,
    output: resolution.output,
    substitutions: resolution.substitutions.map(({ token, value, secret }) => ({
      token,
      value,
      secret,
    })),
    complete: resolution.complete,
    ...(resolution.parameterSpans === undefined
      ? {}
      : {
          parameterSpans: resolution.parameterSpans.map(({ start, length, key }) => ({
            start,
            length,
            key,
          })),
        }),
  };
  const previous = leaves.get(source);
  if (previous === undefined) leaves.set(source, copy);
  else if (previous === CONFLICTING_LEAF_RESOLUTION || !sameLeafResolution(previous, copy)) {
    leaves.set(source, CONFLICTING_LEAF_RESOLUTION);
  }
}

export function intrinsicLeafResolutionOf(
  secrets: RecordedSecretValues,
  source: object
): IntrinsicLeafResolution | undefined {
  return recordedLeafOf(secrets, source);
}

export function recordIntrinsicLeafResolutionAs(
  secrets: RecordedSecretValues,
  source: object,
  branch: unknown
): void {
  let leaves = intrinsicLeafResolutionsOf.get(secrets);
  const resolution =
    typeof branch === 'object' && branch !== null ? leaves?.get(branch) : undefined;
  if (resolution === undefined || resolution === CONFLICTING_LEAF_RESOLUTION) {
    if (leaves === undefined) {
      leaves = new WeakMap();
      intrinsicLeafResolutionsOf.set(secrets, leaves);
    }
    leaves.set(source, CONFLICTING_LEAF_RESOLUTION);
    return;
  }
  recordIntrinsicLeafResolution(secrets, source, resolution);
}

function sameLeafResolution(a: IntrinsicLeafResolution, b: IntrinsicLeafResolution): boolean {
  return (
    a.input === b.input &&
    a.output === b.output &&
    a.complete === b.complete &&
    a.substitutions.length === b.substitutions.length &&
    a.substitutions.every(
      (s, i) =>
        s.token === b.substitutions[i]!.token &&
        s.value === b.substitutions[i]!.value &&
        s.secret === b.substitutions[i]!.secret
    ) &&
    sameParameterSpans(a.parameterSpans, b.parameterSpans)
  );
}

function sameParameterSpans(
  a: readonly ParameterSpan[] | undefined,
  b: readonly ParameterSpan[] | undefined
): boolean {
  if (a === undefined || b === undefined) return a === b;
  return (
    a.length === b.length &&
    a.every((s, i) => s.start === b[i]!.start && s.length === b[i]!.length && s.key === b[i]!.key)
  );
}

/**
 * Count, token and value tests catch secrets whose value is itself reference text;
 * `complete`/`output` guard unfaithful recorders.
 */
export function substitutedSpellingOf(
  secrets: RecordedSecretValues,
  source: object,
  resolvedValue: string
): string | undefined {
  const resolution = recordedLeafOf(secrets, source);
  if (resolution === undefined) return undefined;
  if (!resolution.complete || resolution.output !== resolvedValue) return undefined;
  if (resolution.substitutions.length !== 1) return undefined;
  const [substitution] = resolution.substitutions as [DynamicReferenceSubstitution];
  if (!substitution.secret) return undefined;
  const frame = singleSpanFrame(resolvedValue, resolution.input);
  if (frame === undefined) return undefined;
  if (frame.token !== substitution.token || frame.middle !== substitution.value) return undefined;
  // Refuse a recorded plaintext anywhere in `input`, else it is stored as expression text; only
  // the frame's value in its token is exempt.
  for (const plaintext of secrets.keys()) {
    if (plaintext === '') continue;
    const outsideToken = frame.prefix.includes(plaintext) || frame.suffix.includes(plaintext);
    if (plaintext === substitution.value ? outsideToken : resolution.input.includes(plaintext)) {
      return undefined;
    }
  }
  return resolution.input;
}

/**
 * Marks are per bag object: a resolved pair cannot show whether a bag is this pass's or the
 * previous generation.
 */
const sameGenerationBags = new WeakSet<object>();

/**
 * Never mark a bag of mixed provenance. The caller marks at the redaction call, after any
 * narrowing, never the resolver.
 */
export function markSameGenerationBag<T extends object>(bag: T): T {
  sameGenerationBags.add(bag);
  return bag;
}

export function isSameGenerationBag(bag: unknown): boolean {
  return sameGenerationBags.has(bag as object);
}

/**
 * Vouches for no leaf as a whole (a provider may carry previous values in), so reference
 * provenance must not read this mark.
 */
const leafCertifiedBags = new WeakSet<object>();

export function markLeafCertifiedBag<T extends object>(bag: T): T {
  leafCertifiedBags.add(bag);
  return bag;
}

export function isLeafCertifiedBag(bag: unknown): boolean {
  return leafCertifiedBags.has(bag as object);
}

export function redactionClaimOf(bag: unknown): 'same-generation' | 'unproven' {
  return isSameGenerationBag(bag) || isLeafCertifiedBag(bag) ? 'same-generation' : 'unproven';
}

export function carryRedactionMarks<T extends object>(from: unknown, to: T): T {
  if (isSameGenerationBag(from)) markSameGenerationBag(to);
  if (isLeafCertifiedBag(from)) markLeafCertifiedBag(to);
  return to;
}
