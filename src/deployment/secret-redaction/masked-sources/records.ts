import { holdsHiddenText } from '../recorded-secrecy.js';
import type {
  MaskedLeafSource,
  MaskedSource,
  ResourceState,
} from '../../../types/state/resource-state.js';
import { SECRET_MASK, type RecordedSecretValues } from '../pairs.js';
import { MIN_NEEDLE_LENGTH } from '../rules.js';
import { dynamicReferenceSpans } from '../redact-path/reference-tokens.js';
import {
  NESTED_OUTPUT_PREFIX,
  type MaskedReference,
  publicCuts,
  values,
  ranOutputHidesText,
  referenceKey,
  noteSecretSource,
  mentionsReference,
  sourceOfReferences,
  sourceOf,
  comparableSourceOf,
  publicSourceOf,
  isWithheld,
  knownText,
  isBuiltText,
  type Attributed,
} from '../masked-sources.js';

type Path = readonly (string | number)[];

function maskedPaths(stored: unknown, path: Path = []): Path[] {
  if (typeof stored === 'string') return stored.includes(SECRET_MASK) ? [path] : [];
  if (stored === null || typeof stored !== 'object') return [];
  if (Array.isArray(stored)) return stored.flatMap((item, at) => maskedPaths(item, [...path, at]));
  return Object.entries(stored).flatMap(([key, item]) => maskedPaths(item, [...path, key]));
}

/** Outputs held as text around a reference: the next deploy reads them as `***`. */
function mixedOutputPaths(attributes: Record<string, unknown> | undefined): Path[] {
  return Object.entries(attributes ?? {}).flatMap(([key, value]) =>
    key.startsWith(NESTED_OUTPUT_PREFIX) && isMixedText(value) ? [['attributes', key]] : []
  );
}

const isMixedText = (value: unknown): boolean =>
  typeof value === 'string' &&
  !value.includes(SECRET_MASK) &&
  value.includes('{{resolve:') &&
  dynamicReferenceSpans(value).some(({ start, end }) => end - start < value.length);

function valueAt(value: unknown, path: Path): unknown {
  let at = value;
  for (const segment of path) {
    if (at === null || typeof at !== 'object' || !Object.hasOwn(at, segment)) return undefined;
    at = (at as Record<string | number, unknown>)[segment];
  }
  return at;
}

const samePath = (a: Path, b: Path): boolean =>
  a.length === b.length && a.every((segment, at) => segment === b[at]);

const BAGS = ['attributes', 'properties'] as const;

/**
 * An older cdkd stored the value itself: where `stored` now holds the reference instead, the value
 * tells which version was sent.
 */
export function withVersionsOfReplacedText<T extends Attributed>(raw: Attributed, stored: T): T {
  const found: NonNullable<ResourceState['referenceProvenance']> = {};
  const visit = (was: unknown, now: unknown): void => {
    if (typeof now === 'string') {
      if (typeof was !== 'string' || was === now || was.includes('{{resolve:')) return;
      const spans = dynamicReferenceSpans(now);
      const tokens = new Set(spans.map(({ start, end }) => now.slice(start, end)));
      if (tokens.size !== 1) return;
      const [token] = tokens as Set<string>;
      if (stored.referenceProvenance?.[token!] !== undefined) return;
      for (const [key, text] of values) {
        const [ref, version, region] = JSON.parse(key) as [string, string, string | null];
        if (ref !== token || now.replaceAll(token, () => text) !== was) continue;
        found[ref] = { versions: [version], ...(region !== null && { region }) };
      }
    } else if (now !== null && typeof now === 'object') {
      for (const [key, item] of Object.entries(now)) visit(valueAt(was, [key]), item);
    }
  };
  visit(raw.properties, stored.properties);
  if (Object.keys(found).length === 0) return stored;
  return { ...stored, referenceProvenance: { ...stored.referenceProvenance, ...found } };
}

/**
 * A producer may return text of another version than the one it was sent, as a handler that keeps
 * the previous secret does. The text of a reference would name the wrong version, so it is masked.
 */
function withOtherVersionsMasked<T extends Attributed>(
  raw: Attributed,
  stored: T,
  secrets: RecordedSecretValues
): T {
  const versionOf = (ref: string): string | undefined => {
    const versions = stored.referenceProvenance?.[ref]?.versions;
    return versions?.length === 1 ? versions[0] : undefined;
  };
  const isOther = (leaf: string, sent: string): boolean => {
    const recorded = sourceOfReferences(leaf, stored, secrets);
    const text = recorded === undefined ? undefined : knownText(recorded);
    if (text !== undefined) return text !== sent;
    const source = sourceOf(sent, secrets);
    return referencesOf(source ?? '').some(({ ref, version }) => {
      const named = versionOf(ref);
      return named !== undefined && named !== version && leaf.includes(ref);
    });
  };
  const walk = (leaf: unknown, sent: unknown): unknown => {
    if (typeof leaf === 'string') {
      if (typeof sent !== 'string' || leaf === sent || !leaf.includes('{{resolve:')) return leaf;
      if (sent.includes('{{resolve:')) return leaf;
      return isOther(leaf, sent) ? SECRET_MASK : leaf;
    }
    if (leaf === null || typeof leaf !== 'object') return leaf;
    if (sent === null || typeof sent !== 'object') return leaf;
    const next = Object.entries(leaf).map(([key, item]): [string, unknown] => [
      key,
      walk(item, Object.hasOwn(sent, key) ? (sent as Record<string, unknown>)[key] : undefined),
    ]);
    if (next.every(([key, item]) => item === (leaf as Record<string, unknown>)[key])) return leaf;
    return Array.isArray(leaf) ? next.map(([, item]) => item) : Object.fromEntries(next);
  };
  const attributes = walk(stored.attributes, raw.attributes) as T['attributes'];
  return attributes === stored.attributes ? stored : { ...stored, attributes };
}

/**
 * `stored` with what rebuilds each value it masks. `raw` is the record before it was masked;
 * where that already held the mask, the source `earlier` recorded stands.
 */
export function withMaskedSources<T extends Attributed>(
  raw: Attributed,
  written: T,
  secrets: RecordedSecretValues,
  earlier: Attributed = raw
): T {
  // Most records: this runs for each one on each save.
  if (written.maskedSources === undefined && !BAGS.some((bag) => holdsHiddenText(written[bag]))) {
    return written;
  }
  const stored = withOtherVersionsMasked(raw, written, secrets);
  const next: MaskedLeafSource[] = [];
  const masked = BAGS.flatMap((bag) => maskedPaths(stored[bag], [bag]));
  for (const path of [...masked, ...mixedOutputPaths(stored.attributes)]) {
    const value = valueAt(raw, path);
    // An older cdkd put its mask in the text of an output, and left nothing that says so.
    if (
      mayHideInText(path, stored) &&
      isMaskedText(value) &&
      !isBuiltText(value) &&
      ranOutputHidesText(secrets, String(path[1])) !== false &&
      valueAt(earlier, path) === value &&
      ![raw, earlier].some((record) =>
        comparableSourcesOf(record).some((entry) => samePath(entry.path, path))
      )
    ) {
      continue;
    }
    const carried =
      typeof value === 'string' && (value.includes(SECRET_MASK) || isMixedText(value))
        ? [raw, earlier]
            .filter((record) => valueAt(record, path) === value)
            .flatMap((record) => comparableSourcesOf(record))
            .find((entry) => samePath(entry.path, path))?.source
        : undefined;
    // The mask of an earlier record is not the same text that this run cut from a value.
    if (!carried && value === SECRET_MASK && valueAt(earlier, path) === SECRET_MASK) continue;
    const referenced = mentionsReference(value)
      ? sourceOfReferences(value, valueAt(stored, path) === value ? stored : raw, secrets)
      : undefined;
    const known =
      carried ?? referenced ?? (typeof value === 'string' ? sourceOf(value, secrets) : undefined);
    const source =
      known ??
      (typeof value === 'string'
        ? (publicSourceOf(value, secrets) ?? comparableSourceOf(value, secrets))
        : undefined);
    if (source === undefined) continue;
    // Else a rebuilt text would hold the reference as it is spelled.
    if (!carried && !referenced && mentionsReference(value) && !isWithheld(source)) continue;
    if (!carried && isShortNoEchoText(stored, path, value)) {
      // The same few letters in a `NoEcho` value and in a secret say nothing about their origin.
      const cut = [source, publicCuts.get(value as string)].find(isCutOfBuiltText);
      if (cut !== undefined) next.push({ path: [...path], source: cut });
      continue;
    }
    if (typeof value === 'string' && known !== undefined && !carried && !referenced) {
      noteSecretSource(value, source);
    }
    next.push({ path: [...path], source });
  }
  if (next.length === 0 && stored.maskedSources === undefined) return stored;
  const { maskedSources: _before, ...rest } = stored;
  return (next.length === 0 ? rest : { ...rest, maskedSources: next }) as T;
}

/** Cuts of a longer text that was built with a secret, alone or beside literal text. */
const isCutOfBuiltText = (source: MaskedSource | undefined): boolean => {
  if (source === undefined || typeof source === 'string') return false;
  if (Array.isArray(source)) {
    const cuts = source.filter((part) => typeof part !== 'string');
    return cuts.length > 0 && cuts.every(isCutOfBuiltText);
  }
  return 'cut' in source && (Array.isArray(source.of) || isCutOfBuiltText(source.of));
};

function isShortNoEchoText(record: Attributed, path: Path, value: unknown): boolean {
  if (typeof value !== 'string' || value.length >= MIN_NEEDLE_LENGTH) return false;
  const { noEchoLeaves, noEchoAttributeNames } = record as Partial<ResourceState>;
  const [bag, ...at] = path;
  if (bag === 'attributes') return (noEchoAttributeNames ?? []).includes(String(at[0]));
  return (
    Array.isArray(noEchoLeaves) &&
    noEchoLeaves.some((leaf) => leaf.every((step, i) => String(step) === String(at[i])))
  );
}

/** `record`, whose masked `keys` hold what `sent` shows, with what this run builds them from. */
export function withPropertySourcesOf<T extends Attributed>(
  record: T,
  sent: Readonly<Record<string, unknown>>,
  keys: ReadonlySet<string>,
  secrets: RecordedSecretValues
): T {
  const ofKeys = ({ path }: MaskedLeafSource): boolean =>
    path[0] === 'properties' && keys.has(String(path[1]));
  const properties = { ...record.properties };
  for (const key of keys) if (Object.hasOwn(sent, key)) properties[key] = sent[key];
  const held = maskedSourcesOf(record);
  const now = maskedSourcesOf(
    withMaskedSources({ properties }, { properties: record.properties } as Attributed, secrets)
  ).filter(ofKeys);
  if (now.length === 0) return record;
  const taken = (at: Path): boolean => now.some(({ path }) => samePath(path, at));
  return { ...record, maskedSources: [...held.filter(({ path }) => !taken(path)), ...now] };
}

/**
 * Text that reads as if it holds a mask. Masks side by side are three asterisks each: another run
 * holds one the user wrote.
 */
export const isMaskedText = (value: unknown): value is string =>
  typeof value === 'string' &&
  value !== SECRET_MASK &&
  (value.match(/\*{3,}/g) ?? []).some((run) => run.length % 3 === 0);

/** Only an output was ever written with a mask inside its text; any other value is masked whole. */
const mayHideInText = (path: Path, { outputs }: Attributed): boolean =>
  path[0] === 'attributes' &&
  (outputs === true || String(path[1]).startsWith(NESTED_OUTPUT_PREFIX));

type OutputBag = {
  outputs?: Record<string, unknown> | undefined;
  outputMaskedSources?: MaskedLeafSource[] | undefined;
};

const asAttributes = ({ outputs, outputMaskedSources }: OutputBag): Attributed => ({
  attributes: outputs,
  outputs: true,
  ...(outputMaskedSources !== undefined && {
    maskedSources: comparableSourcesOf({ maskedSources: outputMaskedSources }).map(
      ({ path, source }) => ({ path: ['attributes', ...path], source })
    ),
  }),
});

/** The same for the outputs of a stack: `raw` as this run resolved them, `earlier` as recorded. */
export function outputMaskedSourcesFor(
  raw: Record<string, unknown> | undefined,
  stored: Record<string, unknown>,
  secrets: RecordedSecretValues,
  earlier: OutputBag | undefined
): MaskedLeafSource[] | undefined {
  if (maskedPaths(stored).length === 0) return undefined;
  const before = asAttributes(earlier ?? {});
  const { maskedSources } = withMaskedSources(
    { attributes: raw ?? before.attributes },
    { attributes: stored, outputs: true } as Attributed,
    secrets,
    before
  );
  return maskedSources
    ?.map(({ path, source }) => ({ path: path.slice(1), source }))
    .sort((a, b) => (JSON.stringify(a.path) < JSON.stringify(b.path) ? -1 : 1));
}

/** What rebuilds each masked leaf of an output, or `undefined` where one leaf has no source. */
export function rebuildableOutput(
  state: OutputBag | undefined,
  name: string
): readonly MaskedLeafSource[] | undefined {
  return state === undefined ? undefined : rebuildableLeaves(asAttributes(state), name);
}

/** Whether the output is hidden though nothing says what it is built from: an older cdkd showed it. */
export const isHiddenUnsourced = (state: Partial<OutputBag> | null | undefined, name: string) =>
  comparableSourcesOf({ maskedSources: state?.outputMaskedSources }).some(
    ({ path, source }) =>
      path.length === 1 && path[0] === name && isWithheld(source) && !Array.isArray(source)
  );

function isMaskedSource(value: unknown): value is MaskedSource {
  if (typeof value === 'string') return true;
  if (value === null || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.every(isMaskedSource);
  const node = value as Record<string, unknown>;
  if ('base64' in node) return isMaskedSource(node['base64']);
  if ('cut' in node) {
    const cut = node['cut'];
    return (
      Array.isArray(cut) &&
      typeof cut[0] === 'string' &&
      Number.isInteger(cut[1]) &&
      isMaskedSource(node['of'])
    );
  }
  if ('withheld' in node) return node['withheld'] === true;
  return (
    typeof node['ref'] === 'string' &&
    typeof node['version'] === 'string' &&
    ['string', 'undefined'].includes(typeof node['region'])
  );
}

/** What rebuilds the masked texts of `record`. */
export function maskedSourcesOf(record: { maskedSources?: unknown }): readonly MaskedLeafSource[] {
  return comparableSourcesOf(record).filter(({ source }) => !isWithheld(source));
}

/** A list in a record is replaced, never changed. */
const validSources = new WeakMap<object, readonly MaskedLeafSource[]>();

/** With those that rebuild nothing: they only tell whether a value moved. */
export function comparableSourcesOf(record: {
  maskedSources?: unknown;
}): readonly MaskedLeafSource[] {
  const field = record.maskedSources;
  if (!Array.isArray(field)) return [];
  let valid = validSources.get(field);
  if (valid === undefined) {
    valid = (field as unknown[]).filter(
      (entry): entry is MaskedLeafSource =>
        entry !== null &&
        typeof entry === 'object' &&
        Array.isArray((entry as MaskedLeafSource).path) &&
        isMaskedSource((entry as MaskedLeafSource).source)
    );
    validSources.set(field, valid);
  }
  return valid;
}

/**
 * What rebuilds each masked leaf of the attribute `name`, or `undefined` where one leaf has no
 * source. Reads nothing: `cdkd diff` and a deploy decide with it alike.
 */
export function rebuildableLeaves(
  record: Attributed,
  name: string
): readonly MaskedLeafSource[] | undefined {
  const known = maskedSourcesOf(record);
  const at = ['attributes', name];
  const paths = maskedPaths(valueAt(record, at), at).filter(
    (path) =>
      valueAt(record, path) === SECRET_MASK ||
      mayHideInText(path, record) ||
      known.some((entry) => samePath(entry.path, path))
  );
  const found = paths.map((path) => known.find((entry) => samePath(entry.path, path)));
  return found.length > 0 && found.every((entry) => entry !== undefined) ? found : undefined;
}

/** Whether a property is stored as `***` that nothing recorded rebuilds: no rollback puts it back. */
export function holdsUnsourcedProperty(record: Attributed): boolean {
  const known = maskedSourcesOf(record);
  return maskedPaths(record.properties, ['properties']).some(
    (path) =>
      valueAt(record, path) === SECRET_MASK && !known.some((entry) => samePath(entry.path, path))
  );
}

/** The properties for which two records that look alike were sent other secrets, as far as both tell. */
export function hiddenPropertyMoves(before: Attributed, now: Attributed): string[] {
  const earlier = maskedSourcesOf(before);
  const masked = maskedSourcesOf(now).flatMap(({ path, source }) => {
    const was = earlier.find((entry) => samePath(entry.path, path))?.source;
    return path[0] === 'properties' &&
      was !== undefined &&
      JSON.stringify(was) !== JSON.stringify(source)
      ? [String(path[1])]
      : [];
  });
  const versionsOf = (record: Attributed, ref: string): string | undefined => {
    const versions = record.referenceProvenance?.[ref]?.versions;
    return Array.isArray(versions) && versions.length > 0 ? JSON.stringify(versions) : undefined;
  };
  const read = Object.entries(now.properties ?? {}).flatMap(([key, value]) => {
    const spelled = referencesSpelledIn(before.properties?.[key]);
    return [...referencesSpelledIn(value)].some((ref) => {
      const [was, is] = [versionsOf(before, ref), versionsOf(now, ref)];
      return spelled.has(ref) && was !== undefined && is !== undefined && was !== is;
    })
      ? [key]
      : [];
  });
  return [...new Set([...masked, ...read])];
}

const referencesSpelledIn = (value: unknown, into = new Set<string>()): Set<string> => {
  if (typeof value === 'string') {
    for (const { start, end } of dynamicReferenceSpans(value)) into.add(value.slice(start, end));
  } else if (value !== null && typeof value === 'object') {
    for (const item of Object.values(value)) referencesSpelledIn(item, into);
  }
  return into;
};

/** What rebuilds the masked text at `path` of `record`. */
export function maskedSourceAt(record: unknown, path: Path): MaskedSource | undefined {
  return maskedSourcesOf((record ?? {}) as { maskedSources?: unknown }).find((entry) =>
    samePath(entry.path, path)
  )?.source;
}

function referencesOf(source: MaskedSource): MaskedReference[] {
  if (typeof source === 'string') return [];
  if (Array.isArray(source)) return source.flatMap(referencesOf);
  if ('base64' in source) return referencesOf(source.base64);
  if ('cut' in source) return referencesOf(source.of);
  return 'ref' in source ? [source] : [];
}

/** The references in `sources` that this process did not read. */
export function unreadReferences(...sources: MaskedSource[]): MaskedReference[] {
  return sources.flatMap(referencesOf).filter((one) => !values.has(referenceKey(one)));
}

/** Whether two sources render one text, or `undefined` where this process cannot tell. */
export function sameText(one: MaskedSource, other: MaskedSource): boolean | undefined {
  const [text, compared] = [knownText(one), knownText(other)];
  return text === undefined || compared === undefined ? undefined : text === compared;
}

/** Whether this run built all of `text` from secrets it read and from public text. */
/** What the reference `ref` stood for when `record` was sent, where this process read that version. */
export function plaintextSent(record: Attributed, ref: string): string | undefined {
  const { versions, region } = record.referenceProvenance?.[ref] ?? {};
  if (versions?.length !== 1 || typeof versions[0] !== 'string') return undefined;
  return values.get(
    referenceKey({ ref, version: versions[0], ...(region !== undefined && { region }) })
  );
}

/** The reference versions to read before `before` can be compared with a value of this run. */
export function unreadVersions(
  before: Attributed,
  bag: (typeof BAGS)[number],
  sameAsNow: (path: Path, source: MaskedSource) => boolean
): MaskedReference[] {
  const unread = maskedSourcesOf(before)
    .filter(({ path, source }) => path[0] === bag && !sameAsNow(path, source))
    .flatMap(({ source }) => referencesOf(source))
    .filter((reference) => !values.has(referenceKey(reference)));
  return [...new Map(unread.map((reference) => [referenceKey(reference), reference])).values()];
}

/** Whether `text`, which holds the mask, may be what `source` reads as with its secrets masked. */
export function maskedTextFits(text: string, source: MaskedSource): boolean {
  const pieces = text.split(SECRET_MASK);
  let rest = textAroundSecrets(source);
  const last = pieces.pop() ?? '';
  const [first = '', ...middle] = pieces;
  if (!rest.startsWith(first) || !rest.endsWith(last)) return false;
  if (rest.length < first.length + last.length) return false;
  rest = rest.slice(first.length, rest.length - last.length);
  for (const piece of middle) {
    const at = rest.indexOf(piece);
    if (at < 0) return false;
    rest = rest.slice(at + piece.length);
  }
  return true;
}

function textAroundSecrets(source: MaskedSource): string {
  if (typeof source === 'string') return source;
  return Array.isArray(source) ? source.map(textAroundSecrets).join('') : SECRET_MASK;
}

/** Whether `source` is what this run builds `text` from. */
export function builtAs(source: MaskedSource, text: unknown, secrets: RecordedSecretValues) {
  return (
    typeof text === 'string' &&
    JSON.stringify(source) === JSON.stringify(sourceOf(text, secrets) ?? '')
  );
}

export async function rebuildText(
  source: MaskedSource,
  resolve: (reference: MaskedReference) => Promise<string>
): Promise<string> {
  if (typeof source === 'string') return source;
  if (Array.isArray(source)) {
    let out = '';
    for (const part of source) out += await rebuildText(part, resolve);
    return out;
  }
  if ('base64' in source) {
    return Buffer.from(await rebuildText(source.base64, resolve)).toString('base64');
  }
  if ('cut' in source) {
    const [delimiter, index] = source.cut;
    const piece = (await rebuildText(source.of, resolve)).split(delimiter)[index];
    if (piece === undefined) throw new Error('the recorded secret version has no such piece');
    return piece;
  }
  if (!('ref' in source)) throw new Error('the record withholds a part of the text');
  return resolve(source);
}

/**
 * Whether the attribute `name` holds another value than `before` did, or `undefined` where the
 * records cannot tell. `now` is a record this run wrote, still in the clear.
 */
export function provenAttributeMove(
  before: Attributed,
  now: Attributed,
  name: string,
  secrets: RecordedSecretValues
): 'same' | 'moved' | undefined {
  return provenMove(before, now, ['attributes', name], secrets);
}

/** The same for one property, against the value this run would send. */
export function provenSentAgain(
  record: Attributed,
  resolved: Record<string, unknown>,
  key: string,
  secrets: RecordedSecretValues
): boolean {
  const at = ['properties', key];
  return (
    maskedPaths(valueAt(record, at)).length > 0 &&
    provenMove(record, { properties: resolved }, at, secrets) === 'same'
  );
}

function provenMove(
  before: Attributed,
  now: Attributed,
  at: Path,
  secrets: RecordedSecretValues
): 'same' | 'moved' | undefined {
  const known = maskedSourcesOf(before);
  const hides = (text: string, path: Path): boolean =>
    text === SECRET_MASK || (isMaskedText(text) && mayHideInText(path, before));
  const compare = (was: unknown, is: unknown, path: Path): 'same' | 'moved' | undefined => {
    if (typeof was === 'string' && was.includes('{{resolve:')) {
      // The text of a reference does not say which version was sent.
      const recorded = known.find((entry) => samePath(entry.path, path))?.source;
      const source =
        recorded ?? (hides(was, path) ? undefined : sourceOfReferences(was, before, secrets));
      const text = source === undefined ? undefined : knownText(source);
      return text === undefined || typeof is !== 'string' || is.includes('{{resolve:')
        ? undefined
        : text === is
          ? 'same'
          : 'moved';
    }
    if (was === is && !(typeof is === 'string' && hides(is, path))) return 'same';
    if (typeof was === 'string' && typeof is === 'string') {
      if (hides(was, path)) {
        const source = known.find((entry) => samePath(entry.path, path))?.source;
        const text = source === undefined ? undefined : knownText(source);
        if (text !== undefined && !hides(is, path)) return text === is ? 'same' : 'moved';
        const current = hides(is, path)
          ? maskedSourcesOf(now).find((entry) => samePath(entry.path, path))?.source
          : sourceOf(is, secrets);
        if (source === undefined || current === undefined) return undefined;
        return JSON.stringify(source) === JSON.stringify(current) ? 'same' : undefined;
      }
      return 'moved';
    }
    if (was === null || is === null || typeof was !== 'object' || typeof is !== 'object') {
      return 'moved';
    }
    const keys = new Set([...Object.keys(was), ...Object.keys(is)]);
    const moves = [...keys].map((key) =>
      Object.hasOwn(was, key) && Object.hasOwn(is, key)
        ? compare((was as Record<string, unknown>)[key], (is as Record<string, unknown>)[key], [
            ...path,
            Array.isArray(is) ? Number(key) : key,
          ])
        : 'moved'
    );
    if (moves.includes(undefined)) return undefined;
    return moves.includes('moved') ? 'moved' : 'same';
  };
  const [was, is] = [valueAt(before, at), valueAt(now, at)];
  return was === undefined || is === undefined ? undefined : compare(was, is, at);
}
