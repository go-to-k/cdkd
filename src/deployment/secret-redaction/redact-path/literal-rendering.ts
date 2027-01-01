import { subVariableText } from '../../../utils/json-text-mark.js';
import { type RecordedSecretValues } from '../pairs.js';
import { type PathSourceRules, isPlainObject } from '../rules.js';
import { dynamicReferenceSpans } from './reference-tokens.js';
import { secretRerenderPairs } from './template-literal.js';
import { keptJoinParts, takenIfBranchOf } from '../resolver-outcomes.js';
import { physicalNameCopiesOf } from '../physical-name-copies.js';

export type Segment = { text: string } | { token: string } | { gap: true };

export type ValueScan = (text: string) => unknown;

export function positionByLiteralRendering(
  bag: unknown,
  source: unknown,
  secrets: RecordedSecretValues,
  rules: PathSourceRules,
  scan: ValueScan
): string | undefined {
  if (rules.sourceIsTemplate !== true || typeof bag !== 'string') return undefined;
  if (suspended > 0) return undefined;
  if (!isPlainObject(source)) return undefined;
  visits = 0;
  walking = secrets;
  try {
    return renderLeaf(bag, source, secrets, scan);
  } finally {
    walking = undefined;
  }
}

function renderLeaf(
  bag: string,
  source: Record<string, unknown>,
  secrets: RecordedSecretValues,
  scan: ValueScan
): string | undefined {
  const plaintextOf = tokenPlaintexts(secrets);
  const recorded = [...secrets.keys()];
  const copies = [...(physicalNameCopiesOf.get(secrets) ?? [])];
  const ifArgs = source['Fn::If'];
  if (Object.keys(source).length === 1 && Array.isArray(ifArgs)) {
    if (ifArgs.length !== 3) return undefined;
    const taken = takenIfBranchOf(secrets, source);
    if (taken !== undefined) {
      const branch = taken ? ifArgs[1] : ifArgs[2];
      if (isNoValue(branch)) return undefined;
      const segments = renderSegments(branch, 1);
      return segments === undefined
        ? undefined
        : placeAnchors(segments, plaintextOf, bag, scan, recorded, copies);
    }
    const spellings = new Set<string>();
    for (const branch of [ifArgs[1], ifArgs[2]]) {
      if (isNoValue(branch)) continue;
      const segments = renderSegments(branch, 1);
      if (segments === undefined || segments.some((s) => 'gap' in s)) return undefined;
      const spelled = placeAnchors(segments, plaintextOf, bag, scan, recorded, copies);
      if (spelled !== undefined) spellings.add(spelled);
    }
    return spellings.size === 1 ? [...spellings][0] : undefined;
  }
  const segments = renderSegments(source, 0);
  if (segments === undefined) return undefined;
  return placeAnchors(segments, plaintextOf, bag, scan, recorded, copies);
}

export function staticTemplateText(node: unknown): string | undefined {
  const outer = walking;
  const outerVisits = visits;
  walking = undefined;
  let segments: Segment[] | undefined;
  try {
    segments = renderSegments(node, 0);
  } finally {
    walking = outer;
    visits = outerVisits;
  }
  if (segments === undefined) return undefined;
  let text = '';
  for (const segment of segments) {
    if (!('text' in segment)) return undefined;
    text += segment.text;
  }
  return text;
}

/** Module state; safe only because the walk is synchronous. */
let walking: RecordedSecretValues | undefined;

let suspended = 0;

export function literalRenderingSuspended(): boolean {
  return suspended > 0;
}

export function withoutLiteralRendering<T>(run: () => T): T {
  suspended++;
  try {
    return run();
  } finally {
    suspended--;
  }
}

export function templateSegmentsOf(
  source: unknown,
  secrets: RecordedSecretValues
): Segment[] | undefined {
  if (suspended > 0) return undefined;
  const outer = walking;
  const outerVisits = visits;
  walking = secrets;
  try {
    return renderSegments(source, 0);
  } finally {
    walking = outer;
    visits = outerVisits;
  }
}

export function placeTextPieces(
  segments: readonly Segment[],
  region: string,
  plaintextOf: ReadonlyMap<string, string> = new Map()
): Array<{ text: string; gap: boolean }> | undefined {
  const anchors: Anchor[] = [];
  let leadingGap = false;
  let trailingGap = false;
  let current: Anchor | undefined;
  for (const segment of segments) {
    if ('gap' in segment) {
      if (current !== undefined) {
        anchors.push(current);
        current = undefined;
      } else if (anchors.length === 0) {
        leadingGap = true;
      }
      trailingGap = true;
      continue;
    }
    trailingGap = false;
    current ??= { rendered: '', persisted: '' };
    if ('token' in segment) {
      const plaintext = plaintextOf.get(segment.token);
      if (plaintext === undefined) return undefined;
      current.rendered += plaintext;
      current.persisted += segment.token;
    } else {
      current.rendered += segment.text;
      current.persisted += segment.text;
    }
  }
  if (current !== undefined) anchors.push(current);
  if (!leadingGap && !trailingGap && anchors.length <= 1) {
    const only = anchors[0] ?? { rendered: '', persisted: '' };
    if (only.rendered !== region) return undefined;
    return only.persisted === '' ? [] : [{ text: only.persisted, gap: false }];
  }
  if (anchors.length === 0) return [{ text: region, gap: true }];
  const leftmost = placements(anchors, region, leadingGap, trailingGap, 'left');
  const rightmost = placements(anchors, region, leadingGap, trailingGap, 'right');
  if (leftmost === undefined || rightmost === undefined) return undefined;
  if (leftmost.some((at, i) => at !== rightmost[i])) return undefined;
  const out: Array<{ text: string; gap: boolean }> = [];
  let cursor = 0;
  for (let i = 0; i < anchors.length; i++) {
    const at = leftmost[i]!;
    if (i > 0 || leadingGap) out.push({ text: region.slice(cursor, at), gap: true });
    out.push({ text: anchors[i]!.persisted, gap: false });
    cursor = at + anchors[i]!.rendered.length;
  }
  if (trailingGap) out.push({ text: region.slice(cursor), gap: true });
  else if (cursor !== region.length) return undefined;
  return out;
}

interface Anchor {
  rendered: string;
  persisted: string;
}

function placeAnchors(
  segments: readonly Segment[],
  plaintextOf: ReadonlyMap<string, string>,
  bag: string,
  scan: ValueScan,
  plaintexts: readonly string[],
  physicalNameCopies: readonly string[]
): string | undefined {
  const anchors: Anchor[] = [];
  let leadingGap = false;
  let trailingGap = false;
  let current: Anchor | undefined;
  for (const segment of segments) {
    if ('gap' in segment) {
      if (current !== undefined) {
        anchors.push(current);
        current = undefined;
      } else if (anchors.length === 0) {
        leadingGap = true;
      }
      trailingGap = true;
      continue;
    }
    trailingGap = false;
    current ??= { rendered: '', persisted: '' };
    if ('text' in segment) {
      current.rendered += segment.text;
      current.persisted += segment.text;
    } else {
      const plaintext = plaintextOf.get(segment.token);
      if (plaintext === undefined) return undefined;
      current.rendered += plaintext;
      current.persisted += segment.token;
    }
  }
  if (current !== undefined) anchors.push(current);
  if (!leadingGap && !trailingGap && anchors.length <= 1) {
    const only = anchors[0] ?? { rendered: '', persisted: '' };
    return only.rendered === bag ? only.persisted : undefined;
  }
  if (!anchors.some((a) => a.rendered.length > 0)) return undefined;
  const leftmost = placements(anchors, bag, leadingGap, trailingGap, 'left');
  const rightmost = placements(anchors, bag, leadingGap, trailingGap, 'right');
  if (leftmost === undefined || rightmost === undefined) return undefined;
  if (leftmost.some((at, i) => at !== rightmost[i])) return undefined;
  const gaps: string[] = [];
  const gapRanges: Array<readonly [number, number]> = [];
  let persisted = '';
  let cursor = 0;
  for (let i = 0; i < anchors.length; i++) {
    const at = leftmost[i]!;
    if (i > 0 || leadingGap) {
      const gap = bag.slice(cursor, at);
      gaps.push(gap);
      gapRanges.push([cursor, at]);
      persisted += gap;
    } else if (at !== 0) {
      return undefined;
    }
    persisted += anchors[i]!.persisted;
    cursor = at + anchors[i]!.rendered.length;
  }
  if (trailingGap) {
    const gap = bag.slice(cursor);
    gaps.push(gap);
    gapRanges.push([cursor, bag.length]);
    persisted += gap;
  } else if (cursor !== bag.length) {
    return undefined;
  }
  if (gaps.some((gap) => scan(gap) !== gap)) return undefined;
  // Catches what the scan cannot: short or edge-straddling plaintexts touching a gap.
  // Physical-name copies stay plaintext by design.
  const copyRanges: Array<readonly [number, number]> = [];
  for (const copy of physicalNameCopies) {
    if (copy === '') continue;
    for (let at = bag.indexOf(copy); at !== -1; at = bag.indexOf(copy, at + 1)) {
      copyRanges.push([at, at + copy.length]);
    }
  }
  for (const plaintext of plaintexts) {
    if (plaintext === '') continue;
    for (let at = bag.indexOf(plaintext); at !== -1; at = bag.indexOf(plaintext, at + 1)) {
      const end = at + plaintext.length;
      const touchesGap = gapRanges.some(([from, to]) => at < to && end > from);
      if (!touchesGap) continue;
      const insideCopy = copyRanges.some(
        ([from, to]) =>
          at >= from && end <= to && gapRanges.some(([g0, g1]) => from >= g0 && to <= g1)
      );
      if (!insideCopy) return undefined;
    }
  }
  return persisted;
}

function placements(
  anchors: readonly Anchor[],
  bag: string,
  leadingGap: boolean,
  trailingGap: boolean,
  side: 'left' | 'right'
): number[] | undefined {
  const out = new Array<number>(anchors.length);
  if (side === 'left') {
    let cursor = 0;
    for (let i = 0; i < anchors.length; i++) {
      const text = anchors[i]!.rendered;
      const pinnedStart = i === 0 && !leadingGap;
      const pinnedEnd = i === anchors.length - 1 && !trailingGap;
      let at: number;
      if (pinnedStart) at = 0;
      else if (pinnedEnd) at = bag.length - text.length;
      else at = bag.indexOf(text, cursor);
      if (at < cursor || bag.slice(at, at + text.length) !== text) return undefined;
      if (pinnedEnd && at + text.length !== bag.length) return undefined;
      out[i] = at;
      cursor = at + text.length;
    }
    return out;
  }
  let limit = bag.length;
  for (let i = anchors.length - 1; i >= 0; i--) {
    const text = anchors[i]!.rendered;
    const pinnedStart = i === 0 && !leadingGap;
    const pinnedEnd = i === anchors.length - 1 && !trailingGap;
    let at: number;
    if (pinnedEnd) at = bag.length - text.length;
    else if (pinnedStart) at = 0;
    else at = limit - text.length < 0 ? -1 : bag.lastIndexOf(text, limit - text.length);
    if (at < 0 || at + text.length > limit || bag.slice(at, at + text.length) !== text) {
      return undefined;
    }
    if (pinnedStart && at !== 0) return undefined;
    out[i] = at;
    limit = at;
  }
  return out;
}

function isNoValue(node: unknown): boolean {
  return isPlainObject(node) && Object.keys(node).length === 1 && node['Ref'] === 'AWS::NoValue';
}
const MAX_DEPTH = 16;

const GAP: Segment[] = [{ gap: true }];

const MAX_SEGMENTS = 512;

const MAX_VISITS = 4096;
let visits = 0;

function renderSegments(node: unknown, depth: number): Segment[] | undefined {
  if (depth === 0) visits = 0;
  if (++visits > MAX_VISITS) return undefined;
  if (depth > MAX_DEPTH) return undefined;
  if (typeof node === 'string') return stringSegments(node);
  if (typeof node === 'number' || typeof node === 'boolean') return [{ text: String(node) }];
  if (!isPlainObject(node) || Object.keys(node).length !== 1) return GAP;
  const [key] = Object.keys(node) as [string];
  const args = node[key];
  if (key === 'Fn::Join') {
    if (!Array.isArray(args) || args.length !== 2) return GAP;
    const [delimiter, list] = args as [unknown, unknown];
    if (typeof delimiter !== 'string' || !Array.isArray(list)) return GAP;
    const glue = stringSegments(delimiter);
    if (glue === undefined) return undefined;
    const out: Segment[] = [];
    const parts = keptJoinParts(walking, list);
    for (let i = 0; i < parts.length; i++) {
      if (i > 0) out.push(...glue);
      const part = renderSegments(parts[i], depth + 1);
      if (part === undefined) return undefined;
      out.push(...part);
      if (out.length > MAX_SEGMENTS) return undefined;
    }
    return out;
  }
  if (key === 'Fn::Sub') {
    if (typeof args === 'string') return subSegments(args, {}, depth);
    if (Array.isArray(args) && args.length === 2 && typeof args[0] === 'string') {
      const variables = args[1];
      if (!isPlainObject(variables)) return GAP;
      return subSegments(args[0], variables, depth);
    }
    return GAP;
  }
  if (key === 'Fn::If') {
    const taken = walking === undefined ? undefined : takenIfBranchOf(walking, node);
    if (taken === undefined || !Array.isArray(args) || args.length !== 3) return GAP;
    const branch = taken ? args[1] : args[2];
    return isNoValue(branch) ? GAP : renderSegments(branch, depth + 1);
  }
  if (key === 'Fn::Select') {
    if (!Array.isArray(args) || args.length !== 2) return GAP;
    const index =
      typeof args[0] === 'number'
        ? args[0]
        : typeof args[0] === 'string' && /^\d+$/.test(args[0])
          ? Number(args[0])
          : undefined;
    const list = staticList(args[1]);
    if (index === undefined || list === undefined || index >= list.length) return GAP;
    return renderSegments(list[index], depth + 1);
  }
  return GAP;
}

function staticList(node: unknown): unknown[] | undefined {
  if (Array.isArray(node)) return node;
  if (!isPlainObject(node) || Object.keys(node).length !== 1) return undefined;
  const split = node['Fn::Split'];
  if (!Array.isArray(split) || split.length !== 2) return undefined;
  const [delimiter, text] = split as [unknown, unknown];
  if (typeof delimiter !== 'string' || delimiter === '' || typeof text !== 'string')
    return undefined;
  if (text.includes('{{resolve:')) return undefined;
  return text.split(delimiter);
}

function subSegments(
  text: string,
  variables: Record<string, unknown>,
  depth: number
): Segment[] | undefined {
  const out: Segment[] = [];
  let at = 0;
  const pattern = /\$\{([^}]*)\}/g;
  for (const match of text.matchAll(pattern)) {
    const literal = stringSegments(text.slice(at, match.index));
    if (literal === undefined) return undefined;
    out.push(...literal);
    const name = match[1]!;
    if (name.startsWith('!')) {
      out.push({ text: `\${${name.slice(1)}}` });
    } else if (Object.hasOwn(variables, name)) {
      const part = renderSegments(variables[name], depth + 1);
      if (part === undefined) return undefined;
      out.push(
        ...part.map((segment) =>
          'text' in segment ? { ...segment, text: subVariableText(name, segment.text) } : segment
        )
      );
      if (out.length > MAX_SEGMENTS) return undefined;
    } else {
      out.push({ gap: true });
    }
    at = match.index + match[0].length;
  }
  const rest = stringSegments(text.slice(at));
  if (rest === undefined) return undefined;
  out.push(...rest);
  return out;
}

function stringSegments(value: string): Segment[] | undefined {
  const out: Segment[] = [];
  let at = 0;
  for (const span of dynamicReferenceSpans(value)) {
    const text = value.slice(at, span.start);
    if (text.includes('{{resolve:')) return undefined;
    if (text !== '') out.push({ text });
    out.push({ token: value.slice(span.start, span.end) });
    at = span.end;
  }
  const rest = value.slice(at);
  if (rest.includes('{{resolve:')) return undefined;
  if (rest !== '') out.push({ text: rest });
  return out;
}

function tokenPlaintexts(secrets: RecordedSecretValues): Map<string, string> {
  const out = new Map<string, string>();
  const ambiguous = new Set<string>();
  for (const [token, plaintext] of secretRerenderPairs(secrets)) {
    const known = out.get(token);
    if (known !== undefined && known !== plaintext) ambiguous.add(token);
    else out.set(token, plaintext);
  }
  for (const token of ambiguous) out.delete(token);
  return out;
}
