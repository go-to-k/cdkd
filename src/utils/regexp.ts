import { displaySafe } from './display-safe.js';

export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * The texts between `literals` where they make up the whole of `value`, or undefined. Each is at
 * least `min` long, and as short as possible from the left, or as long as possible with `longest`.
 * A RegExp of the literals throws once they are some 32,000 characters long.
 */
export function textsBetween(
  literals: readonly string[],
  value: string,
  { min, longest = false }: { min: 0 | 1; longest?: boolean }
): string[] | undefined {
  const first = literals[0] ?? '';
  if (literals.length < 2) return value === first ? [] : undefined;
  const last = literals.at(-1)!;
  if (!value.startsWith(first) || !value.endsWith(last)) return undefined;
  let from = first.length;
  let to = value.length - last.length;
  const between = literals.slice(1, -1);
  const texts: string[] = [];
  for (const literal of longest ? between.reverse() : between) {
    if (longest) {
      const latest = to - min - literal.length;
      const at = latest < from + min ? -1 : value.lastIndexOf(literal, latest);
      if (at < from + min) return undefined;
      texts.unshift(value.slice(at + literal.length, to));
      to = at;
    } else {
      const at = value.indexOf(literal, from + min);
      if (at === -1 || at + literal.length + min > to) return undefined;
      texts.push(value.slice(from, at));
      from = at + literal.length;
    }
  }
  if (to - from < min) return undefined;
  const rest = value.slice(from, to);
  return longest ? [rest, ...texts] : [...texts, rest];
}

/** Human-render paths only: never mutate `--json` payloads. */
export function stripControlChars(value: string): string {
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '');
}

/**
 * Stripping or replacing can reassemble a secret: callers must mask before and after each of
 * `stripControlChars` and this.
 */
export function stripForDisplay(value: string): string {
  return displaySafe(stripControlChars(value));
}
