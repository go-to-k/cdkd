import { type RecordedSecretValues, SECRET_MASK } from './pairs.js';
import { sideSetOf, wholeStringLeavesOf, type WalkedContainers } from './mask-only.js';
import { MIN_NEEDLE_LENGTH, maskMatchSpans, maskShortValues, printingNeedles } from './rules.js';
import { type SecretMasker } from './mask-errors.js';
import { boundParameterText } from '../../utils/parameter-types.js';

/**
 * Print-only needles: nothing that persists or sends may read them (sole exception: the
 * export-name refusal, which only withholds a key).
 */
export const logOnlyValuesOf = new WeakMap<RecordedSecretValues, Set<string>>();

export function recordLogOnlyValue(secrets: RecordedSecretValues, plaintext: string): void {
  if (plaintext === '') return;
  const values = sideSetOf(logOnlyValuesOf, secrets);
  values.add(plaintext);
  // A parameter binding the value (in a nested child too) holds it trimmed.
  const bound = boundParameterText(plaintext);
  if (bound !== '') values.add(bound);
}

/**
 * Values only the maskers of printed text read. A decision (scalar conversion, an export name, a
 * row tag) must never see them: a custom resource may answer a public `443`.
 */
const printOnlyValuesOf = new WeakMap<RecordedSecretValues, Set<string>>();

export function recordPrintOnlyValue(secrets: RecordedSecretValues, plaintext: string): void {
  if (plaintext !== '') sideSetOf(printOnlyValuesOf, secrets).add(plaintext);
}

/** Every value of the bag's side sets, for a masker of printed text only. */
export function printedSideValuesOf(secrets: RecordedSecretValues): string[] {
  return [...(logOnlyValuesOf.get(secrets) ?? []), ...(printOnlyValuesOf.get(secrets) ?? [])];
}

/** Copying a bag's map drops its side sets: carry them before masking with a copy. */
export function carryLogOnlyValues(from: RecordedSecretValues, to: RecordedSecretValues): void {
  for (const value of printOnlyValuesOf.get(from) ?? []) recordPrintOnlyValue(to, value);
  const values = logOnlyValuesOf.get(from);
  if (values === undefined || values.size === 0) return;
  const into = sideSetOf(logOnlyValuesOf, to);
  for (const value of values) into.add(value);
}

export function carryLogOnlyValuesCarriedBy(
  from: RecordedSecretValues,
  to: RecordedSecretValues,
  value: unknown
): void {
  const values = logOnlyValuesOf.get(from);
  const printOnly = printOnlyValuesOf.get(from);
  if (!values?.size && !printOnly?.size) return;
  const leaves = [...printedLeavesOf(value)];
  if (leaves.length === 0) return;
  const carried = (needle: string): boolean =>
    leaves.some(
      (leaf) => leaf === needle || (needle.length >= MIN_NEEDLE_LENGTH && leaf.includes(needle))
    );
  // Snapshots: `to` can share these sets.
  for (const needle of [...(printOnly ?? [])])
    if (carried(needle)) recordPrintOnlyValue(to, needle);
  if (values === undefined) return;
  for (const needle of [...values]) if (carried(needle)) recordLogOnlyValue(to, needle);
  carryListElementFragments(values, to, value);
}

function carryListElementFragments(
  needles: ReadonlySet<string>,
  to: RecordedSecretValues,
  value: unknown
): void {
  if (!Array.isArray(value) || value.length === 0) return;
  if (
    !value.every((e) => typeof e === 'string' || typeof e === 'number' || typeof e === 'boolean')
  ) {
    return;
  }
  const numeric = value.every((element) => typeof element === 'number');
  const joined = value.map((element) => String(element)).join(',');
  // Snapshot: `to` can share this set.
  for (const needle of [...needles]) {
    // `Number()` every piece as List<Number> coercion does; skip a needle only if all pieces are
    // words or empty, else an element prints.
    const pieces = needle.split(',').map((piece) => piece.trim());
    if (numeric && pieces.every((piece) => piece === '' || Number.isNaN(Number(piece)))) continue;
    const normalized = pieces.map((piece) => (numeric ? String(Number(piece)) : piece)).join(',');
    const fragments = fragmentsOfNeedleIn(joined, ',', normalized);
    if (fragments.size === 0) continue;
    recordLogOnlyValue(to, needle);
    for (const fragment of fragments) recordLogOnlyValue(to, fragment);
  }
}

export function recordLogOnlySplitFragments(
  from: ReadonlyArray<RecordedSecretValues | undefined>,
  to: RecordedSecretValues,
  text: string,
  delimiter: string,
  printed?: readonly string[]
): void {
  if (delimiter === '') return;
  const splits: Array<readonly string[]> = [text.split(delimiter)];
  if (
    printed !== undefined &&
    (printed.length !== splits[0]!.length || printed.some((piece, i) => piece !== splits[0]![i]))
  ) {
    splits.push(printed);
  }
  for (const bag of from) {
    if (bag === undefined) continue;
    // Snapshot: `to` is usually in `from`, and new fragments must not be re-scanned.
    for (const needle of [...(logOnlyValuesOf.get(bag) ?? [])]) {
      for (const pieces of splits) {
        for (const fragment of fragmentsOfNeedleIn(text, delimiter, needle, pieces)) {
          if (fragment !== needle) recordLogOnlyValue(to, fragment);
        }
      }
    }
  }
}

export function recordPersistedSecretSplitFragments(
  bag: RecordedSecretValues,
  text: string,
  delimiter: string,
  printed?: readonly string[]
): void {
  if (delimiter === '' || bag.size === 0) return;
  const plain = text.split(delimiter);
  const splits: Array<readonly string[]> = [plain];
  if (
    printed !== undefined &&
    (printed.length !== plain.length || printed.some((piece, i) => piece !== plain[i]))
  ) {
    splits.push(printed);
  }
  for (const needle of [...bag.keys()]) {
    for (const pieces of splits) {
      for (const fragment of fragmentsOfNeedleIn(text, delimiter, needle, pieces)) {
        if (fragment !== needle && fragment.length >= MIN_NEEDLE_LENGTH) {
          recordLogOnlyValue(bag, fragment);
        }
      }
    }
  }
}

function fragmentsOfNeedleIn(
  text: string,
  delimiter: string,
  needle: string,
  pieces: readonly string[] = text.split(delimiter)
): Set<string> {
  const fragments = new Set<string>();
  if (needle === '') return fragments;
  const starts: number[] = [];
  if (text === needle) starts.push(0);
  else if (needle.length >= MIN_NEEDLE_LENGTH) {
    for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + 1)) {
      starts.push(at);
    }
  }
  if (starts.length === 0) return fragments;
  const spans: Array<[number, number]> = [];
  let offset = 0;
  for (const piece of pieces) {
    spans.push([offset, offset + piece.length]);
    offset += piece.length + delimiter.length;
  }
  for (const start of starts) {
    const end = start + needle.length;
    for (const [pieceStart, pieceEnd] of spans) {
      const from = Math.max(pieceStart, start);
      const to = Math.min(pieceEnd, end);
      if (from < to) fragments.add(text.slice(from, to));
    }
  }
  return fragments;
}

function printedLeavesOf(value: unknown): Set<string> {
  const leaves = wholeStringLeavesOf(value);
  const seen: WalkedContainers = new Set();
  const walk = (node: unknown): void => {
    if (typeof node === 'number' || typeof node === 'boolean') {
      leaves.add(String(node));
      return;
    }
    if (node === null || typeof node !== 'object') return;
    if (seen.has(node)) return;
    seen.add(node);
    for (const child of Array.isArray(node) ? node : Object.values(node)) walk(child);
  };
  walk(value);
  return leaves;
}

/** Call when the view is created, before anything records: the side set is keyed by bag instance. */
export function shareLogOnlyValues(view: RecordedSecretValues, target: RecordedSecretValues): void {
  logOnlyValuesOf.set(view, sideSetOf(logOnlyValuesOf, target));
  printOnlyValuesOf.set(view, sideSetOf(printOnlyValuesOf, target));
}

/**
 * Pass `splitDelimiters` only for print-only bags: never the resolver's pass bag or a corpus
 * handed to a nested child.
 */
export function recordLogOnlyParameterValue(
  secrets: RecordedSecretValues,
  value: unknown,
  splitDelimiters?: ReadonlySet<string>
): void {
  const record = (leaf: unknown): void => {
    const spelled =
      typeof leaf === 'string'
        ? leaf
        : typeof leaf === 'number' || typeof leaf === 'boolean'
          ? String(leaf)
          : undefined;
    if (spelled === undefined) return;
    recordLogOnlyValue(secrets, spelled);
    for (const delimiter of splitDelimiters ?? []) {
      if (delimiter === '' || !spelled.includes(delimiter)) continue;
      for (const piece of spelled.split(delimiter)) recordLogOnlyValue(secrets, piece);
    }
  };
  if (Array.isArray(value)) {
    for (const element of value) record(element);
    record(value.map((element: unknown) => String(element)).join(','));
    return;
  }
  record(value);
}

export function literalSplitDelimitersOf(
  template: unknown,
  parameters: ReadonlySet<string>
): Set<string> {
  const delimiters = new Set<string>();
  if (parameters.size === 0) return delimiters;
  const reads = (node: unknown, seen: WalkedContainers): boolean => {
    if (typeof node === 'string') {
      for (const name of parameters) if (node.includes(`\${${name}}`)) return true;
      return false;
    }
    if (node === null || typeof node !== 'object' || seen.has(node)) return false;
    seen.add(node);
    if (!Array.isArray(node)) {
      const ref = (node as Record<string, unknown>)['Ref'];
      if (typeof ref === 'string' && parameters.has(ref)) return true;
    }
    for (const child of Array.isArray(node) ? node : Object.values(node)) {
      if (reads(child, seen)) return true;
    }
    return false;
  };
  const seen: WalkedContainers = new Set();
  const walk = (node: unknown): void => {
    if (node === null || typeof node !== 'object' || seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      for (const child of node) walk(child);
      return;
    }
    for (const [key, child] of Object.entries(node)) {
      if (
        key === 'Fn::Split' &&
        Array.isArray(child) &&
        typeof child[0] === 'string' &&
        reads(child[1], new Set())
      ) {
        delimiters.add(child[0]);
      }
      walk(child);
    }
  };
  walk(template);
  return delimiters;
}

/** Result may be a new map: never hand it to anything that persists or positions. */
export function printingCorpusOf(secrets: RecordedSecretValues): RecordedSecretValues {
  const logOnly = logOnlyValuesOf.get(secrets);
  if (logOnly === undefined || logOnly.size === 0) return secrets;
  const corpus: RecordedSecretValues = new Map(secrets);
  for (const needle of logOnly) if (!corpus.has(needle)) corpus.set(needle, SECRET_MASK);
  return corpus;
}

export function logOnlyValueCount(secrets: RecordedSecretValues): number {
  return logOnlyValuesOf.get(secrets)?.size ?? 0;
}

export function unionOfSecretBags(
  bags: ReadonlyArray<RecordedSecretValues | undefined>
): RecordedSecretValues {
  const union: RecordedSecretValues = new Map();
  for (const bag of bags) {
    if (bag === undefined) continue;
    for (const [plaintext, expression] of bag)
      if (!union.has(plaintext)) union.set(plaintext, expression);
    carryLogOnlyValues(bag, union);
  }
  return union;
}

/**
 * Mask all bags in one pass so overlapping needles leave no tail. Bags must only grow: the needle
 * cache is keyed on size.
 */
export function createUnionSecretMasker(
  bags: ReadonlyArray<RecordedSecretValues | undefined>,
  shortValues: 'where quoted' | 'whole text only' = 'where quoted'
): SecretMasker {
  const present = bags.filter((bag): bag is RecordedSecretValues => bag !== undefined);
  let stamp: string | undefined;
  let needles = new Set<string>();
  let scanned: string[] = [];
  return (text: string) => {
    const now = present.map((bag) => `${bag.size}:${printedSideValuesOf(bag).length}`).join(',');
    if (now !== stamp) {
      needles = new Set<string>();
      for (const bag of present) {
        for (const plaintext of bag.keys()) needles.add(plaintext);
        for (const plaintext of printedSideValuesOf(bag)) needles.add(plaintext);
      }
      scanned = printingNeedles(needles);
      stamp = now;
    }
    if (text !== '' && needles.has(text)) return SECRET_MASK;
    const masked = maskMatchSpans(text, scanned, SECRET_MASK);
    return shortValues === 'whole text only'
      ? masked
      : maskShortValues(masked, needles, 'quoted', SECRET_MASK);
  };
}

/** For text a custom resource handler wrote: it may name a short secret in a sentence. */
export function maskFreestandingShortSecrets(
  text: string,
  bags: ReadonlyArray<RecordedSecretValues | undefined>
): string {
  const values = bags.flatMap((bag) =>
    bag === undefined ? [] : [...bag.keys(), ...printedSideValuesOf(bag)]
  );
  return maskShortValues(text, values, 'alone', SECRET_MASK);
}

/**
 * Only for refusing to persist an optional value: a match of any length counts, log-only values
 * included, where the maskers skip a short needle inside a longer text.
 */
export function containsRecordedSecret(
  bags: ReadonlyArray<RecordedSecretValues | undefined>,
  text: string
): boolean {
  const holds = (plaintext: string): boolean => plaintext !== '' && text.includes(plaintext);
  return bags.some(
    (bag) =>
      bag !== undefined &&
      ([...bag.keys()].some(holds) || [...(logOnlyValuesOf.get(bag) ?? [])].some(holds))
  );
}

export function hasLogOnlyValues(secrets: RecordedSecretValues | undefined): boolean {
  return secrets !== undefined && printedSideValuesOf(secrets).length > 0;
}

/** Masking short-circuits must use this, not `size`; persistence sites keep using `size`. */
export function hasMaskableValues(secrets: RecordedSecretValues | undefined): boolean {
  if (secrets === undefined) return false;
  return secrets.size > 0 || hasLogOnlyValues(secrets);
}
