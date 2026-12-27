import type {
  MaskedLeafSource,
  MaskedSource,
  ResourceState,
} from '../../types/state/resource-state.js';
import {
  SECRET_MASK,
  type DynamicReferenceSubstitution,
  type RecordedSecretValues,
} from './pairs.js';
import { MIN_NEEDLE_LENGTH } from './rules.js';
import { dynamicReferenceSpans } from './redact-path/reference-tokens.js';

/** Written out: the module that exports it imports this one, and would start before its rules. */
const NESTED_OUTPUT_PREFIX = 'Outputs.';

export interface MaskedReference {
  ref: string;
  version: string;
  region?: string;
}

/**
 * What rebuilds each secret text this process met. In memory only: a record takes the source of a
 * text, never the text.
 */
const sources = new Map<string, MaskedSource>();
/** Texts with no source, such as a `NoEcho` value: none may stand in a stored literal. */
const unsourced = new Set<string>();
const whole = new Set<string>();
/** Public texts cut from a value with a secret. A record that masks one still names its source. */
const publicCuts = new Map<string, MaskedSource>();
/** The value of each reference version this process read. */
const values = new Map<string, string>();

/** The version whose value each reference was last replaced with. */
const served = new Map<string, MaskedReference>();

const referenceKey = ({ ref, version, region }: MaskedReference): string =>
  JSON.stringify([ref, version, region]);

export function clearMaskedSources(): void {
  sources.clear();
  unsourced.clear();
  whole.clear();
  publicCuts.clear();
  values.clear();
  partsByRoot.clear();
  served.clear();
}

/** A chain of cuts can double its source at each step; none of a real template comes near. */
const MAX_SOURCE_SIZE = 256;

/** A source shares its parts, so each is counted once and its size kept. */
const sizes = new WeakMap<object, number>();

function sizeOf(source: MaskedSource): number {
  if (typeof source === 'string') return 1;
  let size = sizes.get(source);
  if (size === undefined) {
    if (Array.isArray(source)) {
      size = source.reduce((sum: number, part: MaskedSource) => sum + sizeOf(part), 0);
    } else if ('base64' in source) size = 1 + sizeOf(source.base64);
    else size = 1 + ('cut' in source ? sizeOf(source.of) : 0);
    sizes.set(source, size);
  }
  return size;
}

export function noteSecretSource(text: string, source: MaskedSource): void {
  if (text === '' || sources.has(text) || sizeOf(source) > MAX_SOURCE_SIZE) return;
  sources.set(text, source);
}

/** The newest one, which may name another version, but never one made with the piece itself. */
function notePublicCut(piece: string, source: MaskedSource): void {
  const held = publicCuts.get(piece);
  const most = held === undefined ? MAX_SOURCE_SIZE : sizeOf(held);
  if (piece !== '' && sizeOf(source) <= most) publicCuts.set(piece, source);
}

/** A `NoEcho` parameter may hold the reference, or a name part no needle finds. */
function isHiddenReference(ref: string): boolean {
  return (
    ref.split(/[^A-Za-z0-9]+/).some((part) => unsourced.has(part)) ||
    [...unsourced].some(
      (hidden) => hidden.includes(ref) || (hidden.length > 1 && ref.includes(hidden))
    )
  );
}

/** What each output of another stack that a resource read is built from, by its source key. */
const outputRecipes = new WeakMap<RecordedSecretValues, Map<string, MaskedSource>>();

export function noteOutputRecipe(
  secrets: RecordedSecretValues,
  sourceKey: string | undefined,
  source: MaskedSource | undefined
): void {
  if (sourceKey === undefined || source === undefined) return;
  const noted = outputRecipes.get(secrets) ?? new Map<string, MaskedSource>();
  outputRecipes.set(secrets, noted.set(sourceKey, source));
}

export const outputRecipeOf = (
  secrets: RecordedSecretValues,
  sourceKey: string | undefined
): MaskedSource | undefined => outputRecipes.get(secrets)?.get(sourceKey ?? '');

/** Call only for the value of a reference, with the version AWS answered. */
export function noteReferenceSource(
  text: string,
  ref: string,
  version: string | undefined,
  region: string | undefined
): void {
  if (text === '') return;
  whole.add(text);
  if (version === undefined || isHiddenReference(ref)) return;
  const source = { ref, version, ...(region !== undefined && { region }) };
  values.set(referenceKey(source), text);
  served.set(JSON.stringify([ref, text]), source);
  noteSecretSource(text, source);
}

export function noteUnsourcedSecret(value: unknown): void {
  if (typeof value === 'number' || typeof value === 'boolean') unsourced.add(String(value));
  if (typeof value === 'string' && value !== '') unsourced.add(value);
  if (value !== null && typeof value === 'object') {
    Object.values(value).forEach(noteUnsourcedSecret);
  }
}

interface Segment {
  text: string;
  secret: boolean;
}

function sliceOf(segments: readonly Segment[], from: number, to: number): Segment[] {
  let start = 0;
  return segments.flatMap(({ text, secret }) => {
    const [begin, end] = [Math.max(from - start, 0), Math.min(to - start, text.length)];
    start += text.length;
    return begin < end ? [{ text: text.slice(begin, end), secret }] : [];
  });
}

/** Where a secret stands in what `source` renders, or `undefined` for one this process never read. */
function segmentsOf(source: MaskedSource): Segment[] | undefined {
  if (typeof source === 'string') return [{ text: source, secret: false }];
  if (Array.isArray(source)) {
    const parts = source.map(segmentsOf);
    return parts.includes(undefined) ? undefined : parts.flatMap((part) => part!);
  }
  if ('cut' in source) {
    const of = segmentsOf(source.of);
    if (of === undefined) return undefined;
    const pieces = of
      .map(({ text }) => text)
      .join('')
      .split(source.cut[0]);
    const piece = pieces[source.cut[1]];
    if (piece === undefined) return undefined;
    const from = pieces
      .slice(0, source.cut[1])
      .reduce((sum, before) => sum + before.length + source.cut[0].length, 0);
    return sliceOf(of, from, from + piece.length);
  }
  const text = knownText(source);
  return text === undefined ? undefined : [{ text, secret: true }];
}

export function noteSplitSources(
  text: string,
  delimiter: string,
  pieces: readonly unknown[],
  secrets: RecordedSecretValues
): void {
  // Without the delimiter the one piece is the text itself, which has a source: a second one would
  // make the record depend on what the run read first.
  if (sources.size === 0 || delimiter === '' || pieces.length < 2) return;
  // The template may spell a delimiter that the secret holds; one from a secret is not recorded.
  if (doubtful(delimiter, [], secrets)) return;
  const known = sourceOf(text, secrets);
  const source = known ?? publicSourceOf(text, secrets);
  if (source === undefined || typeof source === 'string') return;
  if (known === undefined) {
    // Every piece of public text is public.
    pieces.forEach((piece, index) => {
      if (typeof piece === 'string') notePublicCut(piece, { cut: [delimiter, index], of: source });
    });
    return;
  }
  const segments = segmentsOf(source);
  let at = 0;
  pieces.forEach((piece, index) => {
    if (typeof piece !== 'string') return;
    const from = at;
    at += piece.length + delimiter.length;
    const isPublic =
      segments !== undefined &&
      sliceOf(segments, from, from + piece.length).every(({ secret }) => !secret);
    const cut: MaskedSource = { cut: [delimiter, index], of: source };
    if (isPublic) notePublicCut(piece, cut);
    else noteSecretSource(piece, cut);
  });
}

/** Whether `text` was only ever met as public text beside a secret. */
export const isPublicCut = (text: string): boolean =>
  publicCuts.has(text) && !sources.has(text) && !unsourced.has(text) && !whole.has(text);

export function noteBase64Source(
  text: string,
  encoded: string,
  secrets: RecordedSecretValues
): void {
  if (sources.size === 0) return;
  const source = sourceOf(text, secrets);
  if (source !== undefined && typeof source !== 'string') {
    noteSecretSource(encoded, { base64: source });
  } else if (source === undefined) {
    const cut = publicSourceOf(text, secrets);
    if (cut !== undefined) notePublicCut(encoded, { base64: cut });
  }
}

/** How many times over a literal is read as Base64. */
const MAX_ENCODINGS = 3;

const hasWordCharacter = (text: string): boolean => /[A-Za-z0-9]/.test(text);

/** Every part of a secret as long as the shortest needle. */
const partsByRoot = new Map<string, Set<string>>();

function partsOf(root: string): Set<string> {
  let parts = partsByRoot.get(root);
  if (parts === undefined) {
    parts = new Set();
    for (let at = 0; at + MIN_NEEDLE_LENGTH <= root.length; at++) {
      parts.add(root.slice(at, at + MIN_NEEDLE_LENGTH));
    }
    partsByRoot.set(root, parts);
  }
  return parts;
}

/** Whether `literal` may hold a secret or a part of one, in the clear or encoded. */
function doubtful(
  literal: string,
  roots: Iterable<string>,
  secrets: RecordedSecretValues,
  depth = 0
): boolean {
  const holds = (text: string): boolean =>
    text !== '' &&
    (literal.includes(text) ||
      literal.includes(encodeURIComponent(text)) ||
      literal.includes(Buffer.from(text).toString('base64').replace(/=+$/, '')));
  for (const text of unsourced) if (holds(text)) return true;
  for (const text of whole) if (holds(text)) return true;
  for (const text of secrets.keys()) if (holds(text)) return true;
  for (const text of sources.keys()) {
    if (hasWordCharacter(text) && holds(text)) return true;
  }
  for (const root of roots) {
    const parts = partsOf(root);
    for (let at = 0; at + MIN_NEEDLE_LENGTH <= literal.length; at++) {
      if (parts.has(literal.slice(at, at + MIN_NEEDLE_LENGTH))) return true;
    }
  }
  if (depth === MAX_ENCODINGS) return false;
  // Encodings that stand side by side do not begin at the start of the run.
  return (literal.match(/[A-Za-z0-9+/]{6,}/g) ?? []).some((run) =>
    [0, 1, 2, 3].some((offset) =>
      doubtful(
        Buffer.from(run.slice(offset), 'base64').toString('latin1'),
        roots,
        secrets,
        depth + 1
      )
    )
  );
}

/** The source of a text the record held as references, which a later save masks whole. */
function sourceOfReferences(
  text: string,
  record: Attributed,
  secrets: RecordedSecretValues
): MaskedSource | undefined {
  const parts: MaskedSource[] = [];
  let at = 0;
  let known = true;
  for (const { start, end } of dynamicReferenceSpans(text)) {
    const ref = text.slice(start, end);
    const { versions, region } = record.referenceProvenance?.[ref] ?? {};
    if (versions?.length !== 1 || typeof versions[0] !== 'string') return undefined;
    if (isHiddenReference(ref)) return undefined;
    if (start > at) parts.push(text.slice(at, start));
    const reference = { ref, version: versions[0], ...(region !== undefined && { region }) };
    known &&= values.has(referenceKey(reference));
    parts.push(reference);
    at = end;
  }
  if (parts.length === 0) return undefined;
  if (at < text.length) parts.push(text.slice(at));
  // A literal beside a value this process did not read may hold a part of it.
  if (
    parts.some((part) => typeof part === 'string' && (!known || doubtful(part, whole, secrets)))
  ) {
    return undefined;
  }
  return parts.length === 1 ? parts[0] : parts;
}

/** Notes what a text with its references replaced is built from, also where a value is too short. */
export function noteResolvedText(
  template: string,
  result: string,
  substitutions: readonly DynamicReferenceSubstitution[],
  secrets: RecordedSecretValues
): void {
  if (substitutions.length === 0 || !substitutions.some(({ secret }) => secret)) return;
  const parts: MaskedSource[] = [];
  let literal = '';
  let at = 0;
  for (const { token, value, secret } of substitutions) {
    const start = template.indexOf(token, at);
    if (start < 0) return;
    literal += template.slice(at, start);
    at = start + token.length;
    if (!secret) literal += value;
    else {
      const reference = served.get(JSON.stringify([token, value]));
      if (reference === undefined) return;
      if (literal !== '') parts.push(literal);
      literal = '';
      parts.push(reference);
    }
  }
  literal += template.slice(at);
  if (literal !== '') parts.push(literal);
  if (parts.length < 2 || knownText(parts) !== result) return;
  if (parts.some((part) => typeof part === 'string' && doubtful(part, whole, secrets))) return;
  noteSecretSource(result, parts);
}

/** What rebuilds `text`, or `undefined` where a part of it may be a secret without a source. */
export function sourceOf(text: string, secrets: RecordedSecretValues): MaskedSource | undefined {
  const source = comparableSourceOf(text, secrets);
  return source !== undefined && isWithheld(source) ? undefined : source;
}

/**
 * The same with `***` for public text that may hold a part of a secret. It rebuilds nothing; it
 * still tells one version of a secret from another.
 */
export function comparableSourceOf(
  text: string,
  secrets: RecordedSecretValues
): MaskedSource | undefined {
  return composedSourceOf(text, secrets, false);
}

/** What rebuilds public text made with a public cut. */
function publicSourceOf(text: string, secrets: RecordedSecretValues): MaskedSource | undefined {
  if (publicCuts.size === 0) return undefined;
  const source = publicCuts.get(text) ?? composedSourceOf(text, secrets, true);
  return source === undefined || typeof source === 'string' || isWithheld(source)
    ? undefined
    : source;
}

function composedSourceOf(
  text: string,
  secrets: RecordedSecretValues,
  withCuts: boolean
): MaskedSource | undefined {
  const known = sources.get(text);
  if (known !== undefined) return known;
  if (text.includes(SECRET_MASK)) return undefined;
  for (const hidden of unsourced) {
    if (!sources.has(hidden) && hidden.length >= MIN_NEEDLE_LENGTH && text.includes(hidden)) {
      return undefined;
    }
  }
  const cuts = withCuts ? publicCuts : new Map<string, MaskedSource>();
  const candidates = [...new Set([...sources.keys(), ...cuts.keys()])]
    .filter(
      (piece) =>
        text.includes(piece) &&
        (piece.length >= MIN_NEEDLE_LENGTH || (cuts.has(piece) && hasWordCharacter(piece)))
    )
    .sort((a, b) => b.length - a.length);
  const parts: MaskedSource[] = [];
  let literal = '';
  const flush = (): void => {
    if (literal !== '') parts.push(literal);
    literal = '';
  };
  for (let at = 0; at < text.length;) {
    const piece = candidates.find((candidate) => text.startsWith(candidate, at));
    const encoded = piece === undefined ? encodedAt(text, at, secrets) : undefined;
    if (piece === undefined && encoded === undefined) {
      literal += text[at++];
      continue;
    }
    flush();
    parts.push(encoded?.source ?? sources.get(piece!) ?? cuts.get(piece!)!);
    at += encoded?.length ?? piece!.length;
  }
  flush();
  if (parts.every((part) => typeof part === 'string')) return undefined;
  const shown = parts.map((part) =>
    typeof part === 'string' && doubtful(part, whole, secrets) ? SECRET_MASK : part
  );
  return shown.length === 1 ? shown[0] : shown;
}

const isWithheld = (source: MaskedSource): boolean => {
  if (typeof source === 'string') return source.includes(SECRET_MASK);
  if (Array.isArray(source)) return source.some(isWithheld);
  if ('base64' in source) return isWithheld(source.base64);
  return 'cut' in source && isWithheld(source.of);
};

/** Call for the outputs of a nested stack: the stack above records them, and knows no source. */
export function noteComposedSources(value: unknown, secrets: RecordedSecretValues): void {
  if (sources.size === 0) return;
  if (value !== null && typeof value === 'object') {
    for (const item of Object.values(value)) noteComposedSources(item, secrets);
  } else if (typeof value === 'string') {
    const source = sourceOf(value, secrets);
    if (source !== undefined) noteSecretSource(value, source);
  }
}

const BASE64_RUN = /[A-Za-z0-9+/]{8,}={0,2}/y;

function encodedAt(
  text: string,
  at: number,
  secrets: RecordedSecretValues
): { source: MaskedSource; length: number } | undefined {
  if (at > 0 && /[A-Za-z0-9+/]/.test(text[at - 1]!)) return undefined;
  BASE64_RUN.lastIndex = at;
  const run = BASE64_RUN.exec(text)?.[0];
  if (run === undefined) return undefined;
  const decoded = Buffer.from(run, 'base64').toString('utf8');
  if (Buffer.from(decoded).toString('base64') !== run) return undefined;
  const source = sourceOf(decoded, secrets);
  return source === undefined || typeof source === 'string'
    ? undefined
    : { source: { base64: source }, length: run.length };
}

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

interface Attributed {
  attributes?: Record<string, unknown> | undefined;
  properties?: Record<string, unknown> | undefined;
  maskedSources?: MaskedLeafSource[] | undefined;
  referenceProvenance?: ResourceState['referenceProvenance'];
}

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
      if (leaf.includes(SECRET_MASK) || sent.includes('{{resolve:')) return leaf;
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
  const stored = withOtherVersionsMasked(raw, written, secrets);
  const next: MaskedLeafSource[] = [];
  const masked = BAGS.flatMap((bag) => maskedPaths(stored[bag], [bag]));
  for (const path of [...masked, ...mixedOutputPaths(stored.attributes)]) {
    const value = valueAt(raw, path);
    const carried =
      typeof value === 'string' && (value.includes(SECRET_MASK) || isMixedText(value))
        ? [raw, earlier]
            .filter((record) => valueAt(record, path) === value)
            .flatMap((record) => comparableSourcesOf(record))
            .find((entry) => samePath(entry.path, path))?.source
        : undefined;
    const referenced =
      typeof value === 'string' && value.includes('{{resolve:')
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
    if (typeof value === 'string' && known !== undefined && !carried && !referenced) {
      noteSecretSource(value, source);
    }
    next.push({ path: [...path], source });
  }
  if (next.length === 0 && stored.maskedSources === undefined) return stored;
  const { maskedSources: _before, ...rest } = stored;
  return (next.length === 0 ? rest : { ...rest, maskedSources: next }) as T;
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

type OutputBag = {
  outputs?: Record<string, unknown> | undefined;
  outputMaskedSources?: MaskedLeafSource[] | undefined;
};

const asAttributes = ({ outputs, outputMaskedSources }: OutputBag): Attributed => ({
  attributes: outputs,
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
    { attributes: stored } as Attributed,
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
    ({ path, source }) => path.length === 1 && path[0] === name && source === SECRET_MASK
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

/** With those that rebuild nothing: they only tell whether a value moved. */
export function comparableSourcesOf(record: {
  maskedSources?: unknown;
}): readonly MaskedLeafSource[] {
  const field = record.maskedSources;
  if (!Array.isArray(field)) return [];
  return (field as unknown[]).filter(
    (entry): entry is MaskedLeafSource =>
      entry !== null &&
      typeof entry === 'object' &&
      Array.isArray((entry as MaskedLeafSource).path) &&
      isMaskedSource((entry as MaskedLeafSource).source)
  );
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
  const paths = maskedPaths(valueAt(record, at), at);
  const found = paths.map((path) => known.find((entry) => samePath(entry.path, path)));
  return found.length > 0 && found.every((entry) => entry !== undefined) ? found : undefined;
}

/** Whether a property is stored as `***` that nothing recorded rebuilds: no rollback puts it back. */
export function holdsUnsourcedProperty(record: Attributed): boolean {
  const known = maskedSourcesOf(record);
  return maskedPaths(record.properties, ['properties']).some(
    (path) => !known.some((entry) => samePath(entry.path, path))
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
  return 'cut' in source ? referencesOf(source.of) : [source];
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

/** Whether each public text in `source` may be stored: none may hold a part of a secret. */
export function isRecordable(source: MaskedSource, secrets: RecordedSecretValues): boolean {
  if (typeof source === 'string') return !doubtful(source, whole, secrets);
  if (Array.isArray(source)) return source.every((part) => isRecordable(part, secrets));
  if ('base64' in source) return isRecordable(source.base64, secrets);
  if ('cut' in source) {
    return !doubtful(source.cut[0], [], secrets) && isRecordable(source.of, secrets);
  }
  return !isHiddenReference(source.ref);
}

/** What `source` renders, where this process read every reference in it. */
function knownText(source: MaskedSource): string | undefined {
  if (typeof source === 'string') return source;
  if (Array.isArray(source)) {
    const parts = source.map(knownText);
    return parts.includes(undefined) ? undefined : parts.join('');
  }
  if ('base64' in source) {
    const text = knownText(source.base64);
    return text === undefined ? undefined : Buffer.from(text).toString('base64');
  }
  if ('cut' in source) return knownText(source.of)?.split(source.cut[0])[source.cut[1]];
  return values.get(referenceKey(source));
}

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
  const compare = (was: unknown, is: unknown, path: Path): 'same' | 'moved' | undefined => {
    if (typeof was === 'string' && was.includes('{{resolve:')) {
      // The text of a reference does not say which version was sent.
      const source = sourceOfReferences(was, before, secrets);
      const text = source === undefined ? undefined : knownText(source);
      return text === undefined || typeof is !== 'string' || is.includes('{{resolve:')
        ? undefined
        : text === is
          ? 'same'
          : 'moved';
    }
    if (was === is && !(typeof is === 'string' && is.includes(SECRET_MASK))) return 'same';
    if (typeof was === 'string' && typeof is === 'string') {
      if (was.includes(SECRET_MASK)) {
        const source = known.find((entry) => samePath(entry.path, path))?.source;
        const text = source === undefined ? undefined : knownText(source);
        if (text !== undefined && !is.includes(SECRET_MASK)) return text === is ? 'same' : 'moved';
        const current = is.includes(SECRET_MASK)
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
