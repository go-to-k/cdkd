import type {
  MaskedAttributeSource,
  MaskedSource,
  ResourceState,
} from '../../types/state/resource-state.js';
import { SECRET_MASK, type RecordedSecretValues } from './pairs.js';
import { MIN_NEEDLE_LENGTH } from './rules.js';
import { dynamicReferenceSpans } from './redact-path/reference-tokens.js';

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

export function clearMaskedSources(): void {
  sources.clear();
  unsourced.clear();
  whole.clear();
}

export function noteSecretSource(text: string, source: MaskedSource): void {
  if (text !== '' && !sources.has(text)) sources.set(text, source);
}

/** Call only for the value of a reference, with the version AWS answered. */
export function noteReferenceSource(
  text: string,
  ref: string,
  version: string | undefined,
  region: string | undefined
): void {
  if (text === '') return;
  whole.add(text);
  if (version === undefined) return;
  noteSecretSource(text, { ref, version, ...(region !== undefined && { region }) });
}

export function noteUnsourcedSecret(value: unknown): void {
  if (typeof value === 'string' && value.length > 1) unsourced.add(value);
  else if (value !== null && typeof value === 'object') {
    Object.values(value).forEach(noteUnsourcedSecret);
  }
}

export function noteSplitSources(
  text: string,
  delimiter: string,
  pieces: readonly unknown[],
  secrets: RecordedSecretValues
): void {
  if (sources.size === 0 || delimiter === '') return;
  const source = sourceOf(text, secrets);
  if (source === undefined || typeof source === 'string') return;
  pieces.forEach((piece, index) => {
    if (typeof piece === 'string') noteSecretSource(piece, { cut: [delimiter, index], of: source });
  });
}

export function noteBase64Source(
  text: string,
  encoded: string,
  secrets: RecordedSecretValues
): void {
  if (sources.size === 0) return;
  const source = sourceOf(text, secrets);
  if (source !== undefined && typeof source !== 'string') {
    noteSecretSource(encoded, { base64: source });
  }
}

const hasWordCharacter = (text: string): boolean => /[A-Za-z0-9]/.test(text);

/** Whether `literal` may hold a secret or a part of one, in the clear or encoded. */
function doubtful(
  literal: string,
  roots: Iterable<string>,
  secrets: RecordedSecretValues
): boolean {
  const holds = (text: string): boolean =>
    text !== '' &&
    (literal.includes(text) ||
      (text.length >= MIN_NEEDLE_LENGTH &&
        (literal.includes(encodeURIComponent(text)) ||
          literal.includes(Buffer.from(text).toString('base64').replace(/=+$/, '')))));
  for (const text of unsourced) if (holds(text)) return true;
  for (const text of whole) if (holds(text)) return true;
  for (const text of secrets.keys()) if (holds(text)) return true;
  for (const text of sources.keys()) {
    if (text.length > 1 && hasWordCharacter(text) && holds(text)) return true;
  }
  for (const root of roots) {
    for (let at = 0; at + MIN_NEEDLE_LENGTH <= root.length; at++) {
      if (literal.includes(root.slice(at, at + MIN_NEEDLE_LENGTH))) return true;
    }
  }
  return false;
}

/** The source of a text the record held as references, which a later save masks whole. */
function sourceOfReferences(
  text: string,
  record: Attributed,
  secrets: RecordedSecretValues
): MaskedSource | undefined {
  const parts: MaskedSource[] = [];
  let at = 0;
  for (const { start, end } of dynamicReferenceSpans(text)) {
    const ref = text.slice(start, end);
    const { versions, region } = record.referenceProvenance?.[ref] ?? {};
    if (versions?.length !== 1 || typeof versions[0] !== 'string') return undefined;
    if (start > at) parts.push(text.slice(at, start));
    parts.push({ ref, version: versions[0], ...(region !== undefined && { region }) });
    at = end;
  }
  if (parts.length === 0) return undefined;
  if (at < text.length) parts.push(text.slice(at));
  if (parts.some((part) => typeof part === 'string' && doubtful(part, whole, secrets))) {
    return undefined;
  }
  return parts.length === 1 ? parts[0] : parts;
}

/** What rebuilds `text`, or `undefined` where a part of it may be a secret without a source. */
export function sourceOf(text: string, secrets: RecordedSecretValues): MaskedSource | undefined {
  const known = sources.get(text);
  if (known !== undefined) return known;
  if (text.includes(SECRET_MASK)) return undefined;
  for (const hidden of unsourced) {
    if (!sources.has(hidden) && hidden.length >= MIN_NEEDLE_LENGTH && text.includes(hidden)) {
      return undefined;
    }
  }
  const candidates = [...sources.keys()]
    .filter((piece) => piece.length >= MIN_NEEDLE_LENGTH && text.includes(piece))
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
    parts.push(encoded?.source ?? sources.get(piece!)!);
    at += encoded?.length ?? piece!.length;
  }
  flush();
  if (parts.every((part) => typeof part === 'string')) return undefined;
  const literals = parts.filter((part) => typeof part === 'string');
  if (literals.some((part) => doubtful(part, whole, secrets))) return undefined;
  return parts.length === 1 ? parts[0] : parts;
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

type Path = readonly (string | number)[];

function maskedPaths(stored: unknown, path: Path = []): Path[] {
  if (typeof stored === 'string') return stored.includes(SECRET_MASK) ? [path] : [];
  if (stored === null || typeof stored !== 'object') return [];
  if (Array.isArray(stored)) return stored.flatMap((item, at) => maskedPaths(item, [...path, at]));
  return Object.entries(stored).flatMap(([key, item]) => maskedPaths(item, [...path, key]));
}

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

interface Attributed {
  attributes?: Record<string, unknown> | undefined;
  maskedAttributeSources?: MaskedAttributeSource[] | undefined;
  referenceProvenance?: ResourceState['referenceProvenance'];
}

/**
 * `stored` with what rebuilds each attribute it masks. `raw` is the record before it was masked;
 * where that already held the mask, the source `earlier` recorded stands.
 */
export function withMaskedAttributeSources<T extends Attributed>(
  raw: Attributed,
  stored: T,
  secrets: RecordedSecretValues,
  earlier: Attributed = raw
): T {
  const next: MaskedAttributeSource[] = [];
  for (const path of maskedPaths(stored.attributes)) {
    const value = valueAt(raw.attributes, path);
    const carried =
      typeof value === 'string' && value.includes(SECRET_MASK)
        ? [raw, earlier]
            .filter((record) => valueAt(record.attributes, path) === value)
            .flatMap((record) => maskedAttributeSourcesOf(record))
            .find((entry) => samePath(entry.path, path))?.source
        : undefined;
    const referenced =
      typeof value === 'string' && value.includes('{{resolve:')
        ? sourceOfReferences(value, raw, secrets)
        : undefined;
    const source =
      carried ?? referenced ?? (typeof value === 'string' ? sourceOf(value, secrets) : undefined);
    if (source === undefined) continue;
    if (typeof value === 'string' && carried === undefined && referenced === undefined) {
      noteSecretSource(value, source);
    }
    next.push({ path: [...path], source });
  }
  if (next.length === 0 && stored.maskedAttributeSources === undefined) return stored;
  const { maskedAttributeSources: _before, ...rest } = stored;
  return (next.length === 0 ? rest : { ...rest, maskedAttributeSources: next }) as T;
}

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

export function maskedAttributeSourcesOf(record: {
  maskedAttributeSources?: unknown;
}): readonly MaskedAttributeSource[] {
  const field = record.maskedAttributeSources;
  if (!Array.isArray(field)) return [];
  return (field as unknown[]).filter(
    (entry): entry is MaskedAttributeSource =>
      entry !== null &&
      typeof entry === 'object' &&
      Array.isArray((entry as MaskedAttributeSource).path) &&
      isMaskedSource((entry as MaskedAttributeSource).source)
  );
}

/**
 * What rebuilds each masked leaf of the attribute `name`, or `undefined` where one leaf has no
 * source. Reads nothing: `cdkd diff` and a deploy decide with it alike.
 */
export function rebuildableLeaves(
  record: Attributed,
  name: string
): readonly MaskedAttributeSource[] | undefined {
  const known = maskedAttributeSourcesOf(record);
  const paths = maskedPaths(valueAt(record.attributes, [name]), [name]);
  const found = paths.map((path) => known.find((entry) => samePath(entry.path, path)));
  return found.length > 0 && found.every((entry) => entry !== undefined) ? found : undefined;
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
  const known = maskedAttributeSourcesOf(before);
  const compare = (was: unknown, is: unknown, path: Path): 'same' | 'moved' | undefined => {
    if (was === is && !(typeof is === 'string' && is.includes(SECRET_MASK))) return 'same';
    if (typeof was === 'string' && typeof is === 'string') {
      if (was.includes(SECRET_MASK)) {
        const source = known.find((entry) => samePath(entry.path, path))?.source;
        const current = is.includes(SECRET_MASK)
          ? maskedAttributeSourcesOf(now).find((entry) => samePath(entry.path, path))?.source
          : sourceOf(is, secrets);
        if (source === undefined || current === undefined) return undefined;
        return JSON.stringify(source) === JSON.stringify(current) ? 'same' : 'moved';
      }
      return was.includes('{{resolve:') ? undefined : 'moved';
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
  const was = valueAt(before.attributes, [name]);
  const is = valueAt(now.attributes, [name]);
  return was === undefined || is === undefined ? undefined : compare(was, is, [name]);
}
