import type { ReferenceProvenance, TrimmedEdge } from '../types/state.js';
import { boundParameterText } from '../utils/parameter-types.js';
import {
  type RecordedSecretValues,
  paddedPlaintextsIn,
  recordTrimmedAlias,
} from './secret-redaction/pairs.js';
import { dynamicReferenceTokens } from './secret-redaction/redact-path.js';

export type ReferenceTrims = ReadonlyMap<string, TrimmedEdge>;

const EDGES: readonly TrimmedEdge[] = ['both', 'lead', 'trail'];
const MAX_STEPS = 10_000;

export function trimmedEdgeText(text: string, edge: TrimmedEdge): string {
  if (edge === 'both') return boundParameterText(text);
  return edge === 'lead' ? text.replace(/^[\t\n\r ]+/, '') : text.replace(/[\t\n\r ]+$/, '');
}

export function pointerTo(base: string, key: string | number): string {
  return `${base}/${String(key).replaceAll('~', '~0').replaceAll('/', '~1')}`;
}

export function validTrimmedAt(raw: unknown): Record<string, TrimmedEdge> | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const entries = Object.entries(raw).filter(
    (entry): entry is [string, TrimmedEdge] =>
      (entry[0] === '' || entry[0].startsWith('/')) && EDGES.includes(entry[1] as TrimmedEdge)
  );
  return entries.length === 0 ? undefined : (Object.fromEntries(entries) as never);
}

function leavesHolding(
  value: unknown,
  base: string,
  visit: (leaf: string, pointer: string, tokens: string[]) => void
): void {
  if (typeof value === 'string') {
    if (!value.includes('{{resolve:')) return;
    const tokens = dynamicReferenceTokens(value);
    if (tokens.length > 0) visit(value, base, tokens);
    return;
  }
  if (value === null || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value)) {
    leavesHolding(child, pointerTo(base, key), visit);
  }
}

function render(
  leaf: string,
  tokens: readonly string[],
  texts: ReadonlyMap<string, string>
): string {
  let out = '';
  let cursor = 0;
  for (const token of tokens) {
    const at = leaf.indexOf(token, cursor);
    out += leaf.slice(cursor, at) + (texts.get(token) ?? token);
    cursor = at + token.length;
  }
  return out + leaf.slice(cursor);
}

type Rendering = { text: string; edge?: TrimmedEdge };

/** The edges that make the stored leaf render as the text sent; untrimmed readings win a tie. */
function edgesRendering(
  stored: string,
  sent: string,
  tokens: readonly string[],
  secrets: RecordedSecretValues,
  padded: ReadonlyMap<string, ReadonlySet<string>>
): Map<string, TrimmedEdge> | undefined {
  const distinct = [...new Set(tokens)];
  let end = 0;
  const positions = tokens.map((token) => {
    const at = stored.indexOf(token, end);
    end = at + token.length;
    return at;
  });
  const choices = distinct.map((token): Rendering[] => {
    const texts = padded.get(token);
    if (texts === undefined) {
      return [...secrets].filter(([, spelled]) => spelled === token).map(([text]) => ({ text }));
    }
    return [
      ...[...texts].map((text) => ({ text })),
      ...EDGES.flatMap((edge) =>
        [...texts]
          .filter((text) => trimmedEdgeText(text, edge) !== text)
          .map((text) => ({ text: trimmedEdgeText(text, edge), edge }))
      ),
    ];
  });
  let steps = 0;
  const pick = (at: number, chosen: Rendering[]): Rendering[] | undefined => {
    if (steps++ > MAX_STEPS) return undefined;
    const texts = new Map(chosen.map(({ text }, i) => [distinct[i]!, text]));
    if (at === distinct.length) {
      return render(stored, tokens, texts) === sent ? chosen : undefined;
    }
    // `distinct` is in reading order, so the text before the next token is settled.
    const open = tokens.indexOf(distinct[at]!);
    const settled = render(stored, tokens.slice(0, open), texts);
    const rest = stored.slice(positions[open]);
    if (!sent.startsWith(settled.slice(0, settled.length - rest.length))) return undefined;
    for (const choice of choices[at]!) {
      const found = pick(at + 1, [...chosen, choice]);
      if (found !== undefined) return found;
    }
    return undefined;
  };
  const found = pick(0, []);
  if (found === undefined) return undefined;
  const out = new Map<string, TrimmedEdge>();
  found.forEach(({ edge }, i) => {
    if (edge !== undefined) out.set(distinct[i]!, edge);
  });
  return out;
}

export type TrimmedAtByToken = Map<string, Record<string, TrimmedEdge>>;

function note(into: TrimmedAtByToken, token: string, pointer: string, edge: TrimmedEdge): void {
  into.set(token, { ...into.get(token), [pointer]: edge });
}

function at(value: unknown, key: string): unknown {
  return value !== null && typeof value === 'object' && Object.hasOwn(value, key)
    ? (value as Record<string, unknown>)[key]
    : undefined;
}

/** Compares each stored leaf with the text it stands for, so a record mixing both uses is exact. */
export function collectTrimmedAt(
  stored: unknown,
  sent: unknown,
  base: string,
  secrets: readonly (RecordedSecretValues | undefined)[],
  into: TrimmedAtByToken
): void {
  for (const bag of secrets) {
    const padded = paddedPlaintextsIn(bag);
    if (bag === undefined || padded === undefined) continue;
    const walk = (value: unknown, raw: unknown, pointer: string): void => {
      if (value !== null && typeof value === 'object') {
        for (const [key, child] of Object.entries(value)) {
          walk(child, at(raw, key), pointerTo(pointer, key));
        }
        return;
      }
      if (typeof raw !== 'string' || raw === value) return;
      leavesHolding(value, pointer, (leaf, leafPointer, tokens) => {
        if (!tokens.some((token) => padded.has(token))) return;
        for (const [token, edge] of edgesRendering(leaf, raw, tokens, bag, padded) ?? []) {
          note(into, token, leafPointer, edge);
        }
      });
    };
    walk(stored, sent, base);
  }
}

/** Entries kept for a leaf that is still where it was and still spells the token. */
export function carryTrimmedAt(
  stored: unknown,
  base: string,
  from: (token: string) => ReferenceProvenance | undefined,
  into: TrimmedAtByToken,
  sent: unknown = stored
): void {
  const unsent = new Map<string, string>();
  leavesHolding(sent, base, (leaf, pointer) => unsent.set(pointer, leaf));
  leavesHolding(stored, base, (leaf, pointer, tokens) => {
    if (unsent.get(pointer) !== leaf) return;
    for (const token of new Set(tokens)) {
      const edge = own(from(token)?.trimmedAt, pointer);
      if (edge !== undefined) note(into, token, pointer, edge);
    }
  });
}

function own(
  trimmedAt: Record<string, TrimmedEdge> | undefined,
  pointer: string
): TrimmedEdge | undefined {
  return trimmedAt !== undefined && Object.hasOwn(trimmedAt, pointer)
    ? trimmedAt[pointer]
    : undefined;
}

export function withTrimmedAt(
  entries: Record<string, ReferenceProvenance> | undefined,
  trimmed: TrimmedAtByToken
): Record<string, ReferenceProvenance> | undefined {
  if (trimmed.size === 0) return entries;
  const out: Record<string, ReferenceProvenance> = { ...entries };
  for (const [token, trimmedAt] of trimmed) {
    out[token] = { ...(Object.hasOwn(out, token) ? out[token] : undefined), trimmedAt };
  }
  return out;
}

const OBSERVED = '/observedProperties';
const PROPERTIES = '/properties';

/**
 * The trims of one record leaf. An observed leaf reads back what was sent: it takes the entry of
 * the same place in `properties`, else the one edge every use there has.
 */
export function trimsOfLeaf(
  field: Readonly<Record<string, ReferenceProvenance>> | undefined,
  leaf: string,
  pointer: string,
  properties?: unknown
): ReferenceTrims | undefined {
  if (field === undefined) return undefined;
  let out: Map<string, TrimmedEdge> | undefined;
  for (const token of new Set(dynamicReferenceTokens(leaf))) {
    const trimmedAt = Object.hasOwn(field, token) ? field[token]!.trimmedAt : undefined;
    if (trimmedAt === undefined) continue;
    let edge = own(trimmedAt, pointer);
    if (edge === undefined && pointer.startsWith(OBSERVED)) {
      const uses = new Map<string, TrimmedEdge | undefined>();
      leavesHolding(properties, PROPERTIES, (_leaf, at_, tokens) => {
        if (tokens.includes(token)) uses.set(at_, own(trimmedAt, at_));
      });
      const same = PROPERTIES + pointer.slice(OBSERVED.length);
      const edges = new Set(uses.has(same) ? [uses.get(same)] : uses.values());
      if (edges.size === 1) [edge] = edges;
    }
    if (edge !== undefined) (out ??= new Map()).set(token, edge);
  }
  return out;
}

/** The trims of a whole value read out of a record; a token its leaves disagree on has none. */
export function trimsOfValue(
  value: unknown,
  pointer: string,
  entryOf: (token: string) => ReferenceProvenance | undefined
): ReferenceTrims | undefined {
  const edges = new Map<string, Set<TrimmedEdge | undefined>>();
  leavesHolding(value, pointer, (_leaf, leafPointer, tokens) => {
    for (const token of new Set(tokens)) {
      let seen = edges.get(token);
      if (seen === undefined) edges.set(token, (seen = new Set()));
      seen.add(own(entryOf(token)?.trimmedAt, leafPointer));
    }
  });
  let out: Map<string, TrimmedEdge> | undefined;
  for (const [token, seen] of edges) {
    const [edge] = seen;
    if (seen.size === 1 && edge !== undefined) (out ??= new Map()).set(token, edge);
  }
  return out;
}

/** The value as it was bound; a one-sided cut is recorded, as only the full trim is a needle. */
export function applyReferenceTrim(
  trims: ReferenceTrims | undefined,
  token: string,
  value: string,
  secrets: RecordedSecretValues | undefined
): string {
  const edge = trims?.get(token);
  if (edge === undefined) return value;
  const text = trimmedEdgeText(value, edge);
  if (text === '') return value;
  if (secrets !== undefined && text !== value && !secrets.has(text)) {
    secrets.set(text, token);
    recordTrimmedAlias(secrets, text, token);
  }
  return text;
}

const rowTrims = new WeakMap<RecordedSecretValues, Map<string, Record<string, TrimmedEdge>>>();

/** A nested row's attributes hold the child's stored references, never the texts they stand for. */
export function recordRowTrim(
  secrets: RecordedSecretValues,
  token: string,
  attributePointer: string,
  trimmedAt: Record<string, TrimmedEdge>
): void {
  let table = rowTrims.get(secrets);
  if (table === undefined) rowTrims.set(secrets, (table = new Map()));
  for (const [pointer, edge] of Object.entries(trimmedAt)) {
    note(table, token, attributePointer + pointer, edge);
  }
}

export function hasRowTrims(secrets: RecordedSecretValues | undefined): boolean {
  return secrets !== undefined && rowTrims.has(secrets);
}

export function rowTrimEntry(
  secrets: RecordedSecretValues | undefined,
  token: string
): ReferenceProvenance | undefined {
  const trimmedAt = secrets === undefined ? undefined : rowTrims.get(secrets)?.get(token);
  return trimmedAt === undefined ? undefined : { trimmedAt };
}
