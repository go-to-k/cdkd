import {
  SECRET_MASK,
  maskWholeValue,
  readsNoEchoSource,
  type NoEchoPositionSources,
} from '../../../deployment/secret-redaction.js';
import { isPlainObject } from '../../../deployment/secret-redaction/rules.js';

const MAX_HOLES = 4;
const MAX_STORED_LENGTH = 4096;

type Segment = { literal: string } | { hole: 'secret' };

function segmentsOf(
  value: unknown,
  sources: NoEchoPositionSources,
  pseudo: ReadonlyMap<string, string>
): Segment[] | undefined {
  if (!isPlainObject(value) || Object.keys(value).length !== 1) return undefined;
  // Keep only known pseudo parameters as literals: any other part may carry a secret no needle
  // covers.
  const hole = (node: unknown): Segment => {
    if (
      !readsNoEchoSource(node, sources) &&
      isPlainObject(node) &&
      Object.keys(node).length === 1 &&
      typeof node['Ref'] === 'string' &&
      pseudo.has(node['Ref'])
    ) {
      return { literal: pseudo.get(node['Ref'])! };
    }
    return { hole: 'secret' };
  };
  if (Object.hasOwn(value, 'Fn::Join')) {
    const args = value['Fn::Join'];
    if (!Array.isArray(args) || typeof args[0] !== 'string' || !Array.isArray(args[1])) {
      return undefined;
    }
    const segments: Segment[] = [];
    args[1].forEach((part: unknown, i: number) => {
      if (i > 0 && args[0] !== '') segments.push({ literal: args[0] as string });
      segments.push(typeof part === 'string' ? { literal: part } : hole(part));
    });
    return segments;
  }
  if (Object.hasOwn(value, 'Fn::Sub')) {
    const args = value['Fn::Sub'];
    const text = Array.isArray(args) ? args[0] : args;
    const variables = Array.isArray(args) && isPlainObject(args[1]) ? args[1] : {};
    if (typeof text !== 'string') return undefined;
    const segments: Segment[] = [];
    let last = 0;
    for (const match of text.matchAll(/\$\{([^}]*)\}/g)) {
      segments.push({ literal: text.slice(last, match.index) });
      const name = match[1] ?? '';
      if (name.startsWith('!')) segments.push({ literal: `\${${name.slice(1)}}` });
      else if (Object.hasOwn(variables, name)) segments.push(hole(variables[name]));
      else if (name.includes('.')) {
        const dot = name.indexOf('.');
        segments.push(hole({ 'Fn::GetAtt': [name.slice(0, dot), name.slice(dot + 1)] }));
      } else segments.push(hole({ Ref: name }));
      last = match.index + match[0].length;
    }
    segments.push({ literal: text.slice(last) });
    return segments;
  }
  return undefined;
}

/** Not a regex: `[\s\S]*` holes backtrack exponentially on a failing input. */
function matchesLiterals(stored: string, segments: readonly Segment[]): boolean {
  const parts: (string | undefined)[] = [];
  for (const segment of segments) {
    const last = parts.length - 1;
    if ('literal' in segment) {
      if (last >= 0 && parts[last] !== undefined) parts[last] += segment.literal;
      else parts.push(segment.literal);
    } else if (last < 0 || parts[last] !== undefined) parts.push(undefined);
  }
  let start = 0;
  let end = stored.length;
  let first = 0;
  let lastIndex = parts.length - 1;
  const head = parts[0];
  if (head !== undefined) {
    if (!stored.startsWith(head)) return false;
    start = head.length;
    first = 1;
  }
  const tail = parts[lastIndex];
  if (tail !== undefined && lastIndex >= first) {
    if (end - start < tail.length || !stored.endsWith(tail)) return false;
    end -= tail.length;
    lastIndex -= 1;
  }
  for (let i = first; i <= lastIndex; i++) {
    const literal = parts[i];
    if (literal === undefined) continue;
    const at = stored.indexOf(literal, start);
    if (at < 0 || at + literal.length > end) return false;
    start = at + literal.length;
  }
  return true;
}

export function exactNoEchoOutputMask(
  stored: unknown,
  templateValue: unknown,
  sources: NoEchoPositionSources,
  pseudo: ReadonlyMap<string, string>
): unknown {
  const whole = maskWholeValue(stored);
  if (typeof stored !== 'string' || stored.length > MAX_STORED_LENGTH) return whole;
  // A deploy stores an output reading a NoEcho parameter as `***` whole.
  if (readsNoEchoSource(templateValue, { parameters: sources.parameters })) return whole;
  const segments = segmentsOf(templateValue, sources, pseudo)?.filter(
    (segment) => !('literal' in segment) || segment.literal !== ''
  );
  if (segments === undefined) return whole;
  const holes = segments.filter((segment) => 'hole' in segment);
  if (holes.length === 0 || holes.length > MAX_HOLES) return whole;
  for (let i = 1; i < segments.length; i++) {
    if ('hole' in segments[i]! && 'hole' in segments[i - 1]!) return whole;
  }
  if (!matchesLiterals(stored, segments)) return whole;
  return segments.map((segment) => ('literal' in segment ? segment.literal : SECRET_MASK)).join('');
}
