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
export const NESTED_OUTPUT_PREFIX = 'Outputs.';

export interface MaskedReference {
  ref: string;
  version: string;
  region?: string;
}

/**
 * What rebuilds each secret text this process met. In memory only: a record takes the source of a
 * text, never the text.
 */
export const sources = new Map<string, MaskedSource>();
/** Texts with no source, such as a `NoEcho` value: none may stand in a stored literal. */
const unsourced = new Set<string>();
const whole = new Set<string>();
/** Public texts cut from a value with a secret. A record that masks one still names its source. */
export const publicCuts = new Map<string, MaskedSource>();
/** The value of each reference version this process read. */
export const values = new Map<string, string>();

/** The version whose value each reference was last replaced with. */
const served = new Map<string, MaskedReference>();

/** Texts this process built from a value a record hides and cannot rebuild. */
const hiddenTexts = new Set<string>();

/** Earlier values of a property whose hidden parts are all too short to search for. */
const earlierShortTexts = new Set<string>();

/** Of a nested stack that ran: per attribute, whether its text holds a mask of the child. */
const ranOutputsOf = new WeakMap<RecordedSecretValues, ReadonlyMap<string, boolean>>();

export const noteRanOutputs = (
  secrets: RecordedSecretValues,
  hidden: ReadonlyMap<string, boolean>
): void => void ranOutputsOf.set(secrets, hidden);

export const ranOutputHidesText = (
  secrets: RecordedSecretValues | undefined,
  attribute: string
): boolean | undefined => secrets && ranOutputsOf.get(secrets)?.get(attribute);

export const WITHHELD: MaskedSource = { withheld: true };

export const referenceKey = ({ ref, version, region }: MaskedReference): string =>
  JSON.stringify([ref, version, region]);

export function clearMaskedSources(): void {
  sources.clear();
  unsourced.clear();
  whole.clear();
  publicCuts.clear();
  values.clear();
  partsByRoot.clear();
  served.clear();
  hiddenTexts.clear();
  earlierShortTexts.clear();
}

/** Call for what was made with a read that nothing rebuilds: a mask in it is not the user's text. */
export function noteHiddenText(value: unknown): void {
  if (typeof value === 'string') hiddenTexts.add(value);
  else if (value !== null && typeof value === 'object')
    Object.values(value).forEach(noteHiddenText);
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
  if (typeof value === 'string' && value !== '' && value !== SECRET_MASK) unsourced.add(value);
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

/** Whether every hidden part of `text` is too short for a search of the text to find it. */
export function hidesShortPartsOnly(text: string): boolean {
  if (earlierShortTexts.has(text)) return true;
  const parts = segmentsOf(sources.get(text) ?? text);
  const hidden = (parts ?? []).filter(({ secret }) => secret);
  return hidden.length > 0 && hidden.every((part) => part.text.length < MIN_NEEDLE_LENGTH);
}

/** Call with what the property held before a rotation, and what it gives today. */
export function noteEarlierText(earlier: unknown, today: unknown): void {
  if (typeof earlier !== 'string' || typeof today !== 'string') return;
  if (hidesShortPartsOnly(today)) earlierShortTexts.add(earlier);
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

/** Lists of parts whose public text the template spells: a secret with the same letters is chance. */
const spelledParts = new WeakSet<object>();

/** What must not stand in a record even where the template spells it: a secret on its own. */
function* wholeSecrets(secrets: RecordedSecretValues): Iterable<string> {
  for (const text of [...unsourced, ...whole]) if (text.length >= MIN_NEEDLE_LENGTH) yield text;
  for (const text of secrets.keys()) {
    if (text.length >= MIN_NEEDLE_LENGTH && !sources.has(text)) yield text;
  }
}

/** Whether text that the template spells holds a secret on its own, in the clear or encoded. */
function spellsSecret(literal: string, secrets: RecordedSecretValues): boolean {
  for (const text of wholeSecrets(secrets)) {
    const encoded = Buffer.from(text).toString('base64').replace(/=+$/, '');
    if ([text, encodeURIComponent(text), encoded].some((form) => literal.includes(form))) {
      return true;
    }
  }
  return false;
}

export interface TextPart {
  /** What stands in the result, with its references as the template spells them. */
  text: string;
  /** Whether the template spells the text, or it is a public parameter's. */
  spelled: boolean;
  substitutions?: readonly DynamicReferenceSubstitution[];
}

/**
 * Call with the parts of a text that an intrinsic joined: it knows which of them is public, where
 * the finished text does not tell a short piece of a secret from the same letters beside it.
 */
export function noteJoinedText(
  result: string,
  parts: readonly TextPart[],
  secrets: RecordedSecretValues
): void {
  if (sources.size === 0 || sources.has(result)) return;
  const built: MaskedSource[] = [];
  const add = (source: MaskedSource): void => {
    const last = built.at(-1);
    if (Array.isArray(source)) source.forEach(add);
    else if (typeof source === 'string' && typeof last === 'string') {
      built[built.length - 1] = last + source;
    } else if (source !== '') built.push(source);
  };
  for (const { text, spelled, substitutions = [] } of parts) {
    const own = spelled ? undefined : sources.get(text);
    if (own !== undefined) {
      if (Array.isArray(own) && !spelledParts.has(own) && !isRecordable(own, secrets)) return;
      add(own);
      continue;
    }
    let at = 0;
    const addPublic = (literal: string): boolean => {
      const hidden = spelled ? spellsSecret(literal, secrets) : doubtful(literal, whole, secrets);
      if (!hidden) add(literal);
      return !hidden;
    };
    for (const { token, value, secret } of substitutions) {
      const start = text.indexOf(token, at);
      if (start < 0) return;
      if (!addPublic(text.slice(at, start))) return;
      const reference = served.get(JSON.stringify([token, value]));
      if (secret ? reference === undefined : doubtful(value, whole, secrets)) return;
      add(secret ? reference! : value);
      at = start + token.length;
    }
    if (!addPublic(text.slice(at))) return;
  }
  if (built.length < 2 || built.every((part) => typeof part === 'string')) return;
  if (knownText(built) !== result) return;
  spelledParts.add(built);
  noteSecretSource(result, built);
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
    text !== SECRET_MASK &&
    (literal.includes(text) ||
      literal.includes(encodeURIComponent(text)) ||
      literal.includes(Buffer.from(text).toString('base64').replace(/=+$/, '')));
  for (const text of unsourced) if (holds(text)) return true;
  for (const text of whole) if (holds(text)) return true;
  for (const text of secrets.keys()) if (holds(text)) return true;
  for (const text of sources.keys()) {
    if (text.length >= MIN_NEEDLE_LENGTH && hasWordCharacter(text) && holds(text)) return true;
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

export const mentionsReference = (value: unknown): value is string =>
  typeof value === 'string' && value.includes('{{resolve:');

/** The source of a text the record held as references, which a later save masks whole. */
export function sourceOfReferences(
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
  const out: MaskedSource[] = [];
  for (const part of parts) {
    if (typeof part !== 'string') out.push(part);
    // A literal beside a value this process did not read may hold a part of it.
    else if (!known) return undefined;
    else if (!doubtful(part, whole, secrets)) out.push(part);
    else {
      // An older record shows an encoded secret or a piece of one beside the reference.
      const shown = comparableSourceOf(part, secrets);
      if (shown === undefined || isWithheld(shown)) return undefined;
      out.push(...(Array.isArray(shown) ? shown : [shown]));
    }
  }
  return out.length === 1 ? out[0] : out;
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
 * The same with `WITHHELD` for public text that may hold a part of a secret. It rebuilds nothing;
 * it still tells one version of a secret from another.
 */
export function comparableSourceOf(
  text: string,
  secrets: RecordedSecretValues
): MaskedSource | undefined {
  return composedSourceOf(text, secrets, false);
}

/** What rebuilds public text made with a public cut. */
export function publicSourceOf(
  text: string,
  secrets: RecordedSecretValues
): MaskedSource | undefined {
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
  if (text === SECRET_MASK || hiddenTexts.has(text)) return undefined;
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
    typeof part === 'string' && doubtful(part, whole, secrets) ? WITHHELD : part
  );
  return shown.length === 1 ? shown[0] : shown;
}

export const isWithheld = (source: MaskedSource): boolean => {
  if (typeof source === 'string') return false;
  if (Array.isArray(source)) return source.some(isWithheld);
  if ('base64' in source) return isWithheld(source.base64);
  return 'cut' in source ? isWithheld(source.of) : 'withheld' in source;
};

const masksIn = (text: string): number => text.split(SECRET_MASK).length - 1;

/**
 * Whether each mask that `text` reads as holding is public text of its `source`: then `text` shows
 * the value of every hidden part. A hidden part that is still masked adds a mask of its own.
 */
export function showsHiddenParts(source: MaskedSource, text: unknown): boolean {
  if (typeof text !== 'string' || text === SECRET_MASK || isWithheld(source)) return false;
  const parts = Array.isArray(source) ? source : [source];
  const literal = parts.map((part) => (typeof part === 'string' ? part : '\0')).join('');
  return masksIn(literal) === masksIn(text);
}

/** Whether a mask in a text this run read stands for a part of it: users write asterisks too. */
export function hidesPartOf(text: string, secrets: RecordedSecretValues): boolean {
  if (!text.includes(SECRET_MASK)) return false;
  if (text === SECRET_MASK || hiddenTexts.has(text)) return true;
  const source = comparableSourceOf(text, secrets);
  return source === undefined ? doubtful(text, whole, secrets) : !showsHiddenParts(source, text);
}

/** The text that shows all of `source`: its public text, and each reference as it is spelled. */
export function spelledSource(source: MaskedSource): string | undefined {
  if (typeof source === 'string') return source;
  if (Array.isArray(source)) {
    const parts = source.map(spelledSource);
    return parts.includes(undefined) ? undefined : parts.join('');
  }
  return 'ref' in source ? source.ref : undefined;
}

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

export interface Attributed {
  attributes?: Record<string, unknown> | undefined;
  properties?: Record<string, unknown> | undefined;
  maskedSources?: MaskedLeafSource[] | undefined;
  referenceProvenance?: ResourceState['referenceProvenance'];
  /** The attributes are the outputs of a stack. */
  outputs?: true;
}

/** Whether each public text in `source` may be stored: none may hold a part of a secret. */
export function isRecordable(
  source: MaskedSource,
  secrets: RecordedSecretValues,
  /** Whether the template or a record gave the text in `source`. */
  spelled = false
): boolean {
  if (typeof source === 'string') {
    return spelled ? !spellsSecret(source, secrets) : !doubtful(source, whole, secrets);
  }
  if (Array.isArray(source)) {
    const known = spelled || spelledParts.has(source);
    return source.every((part) => isRecordable(part, secrets, known));
  }
  if ('base64' in source) return isRecordable(source.base64, secrets, spelled);
  if ('cut' in source) {
    return !doubtful(source.cut[0], [], secrets) && isRecordable(source.of, secrets, spelled);
  }
  return 'ref' in source && !isHiddenReference(source.ref);
}

/** What `source` renders, where this process read every reference in it. */
export function knownText(source: MaskedSource): string | undefined {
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
  return 'ref' in source ? values.get(referenceKey(source)) : undefined;
}

/** Whether this process built or rebuilt `text` with every hidden part in it. */
export const isKnownText = (text: string): boolean => sources.has(text);

export const isBuiltText = (text: string): boolean => {
  const source = sources.get(text);
  return source !== undefined && rendersAs(source, text);
};

/** Whether `text` is all that `source` stands for, with nothing hidden in it. */
export const rendersAs = (source: MaskedSource, text: unknown): boolean =>
  knownText(source) === text;
