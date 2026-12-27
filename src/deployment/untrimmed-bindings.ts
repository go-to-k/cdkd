import { boundParameterText } from '../utils/parameter-types.js';
import { defineOwnKey } from '../utils/own-keys.js';

/** The edge whitespace a parameter's binding trimmed: what every cdkd before #9422 kept. */
export interface Padding {
  lead: string;
  trail: string;
}

const paddingOf = new WeakMap<object, ReadonlyMap<string, Padding>>();

export function paddingOfText(given: string): Padding | undefined {
  const bound = boundParameterText(given);
  if (bound === given) return undefined;
  const lead = /^[\t\n\r ]*/.exec(given)![0];
  return { lead, trail: given.slice(lead.length + bound.length) };
}

export function recordPaddedBindings(
  bound: Record<string, unknown>,
  padding: ReadonlyMap<string, Padding>
): void {
  if (padding.size > 0) paddingOf.set(bound, padding);
}

/** The parameters whose binding trimmed a text, read off the bag `resolveParameters` returned. */
export function paddedBindingsOf(bound: object): ReadonlyMap<string, Padding> | undefined {
  return paddingOf.get(bound);
}

/**
 * A copy of `values` as a binding that kept the padding gives them: only a text value takes it
 * back.
 */
export function untrimmedValues(
  values: Record<string, unknown>,
  padding: ReadonlyMap<string, Padding> | undefined
): Record<string, unknown> {
  // Null prototype: a parameter may be named __proto__.
  const out = Object.assign(Object.create(null) as Record<string, unknown>, values);
  for (const [name, { lead, trail }] of padding ?? []) {
    if (!Object.hasOwn(values, name)) continue;
    const value = values[name];
    if (typeof value === 'string') defineOwnKey(out, name, `${lead}${value}${trail}`);
  }
  return out;
}

/** Whether a binding may trim a text: a supplied or Default text with edge whitespace. */
export function mayBindPadded(
  template: { Parameters?: Record<string, unknown> },
  supplied: Record<string, unknown> | undefined
): boolean {
  const padded = (value: unknown): boolean =>
    typeof value === 'string' && boundParameterText(value) !== value;
  if (Object.values(supplied ?? {}).some(padded)) return true;
  return Object.values(template.Parameters ?? {}).some(
    (definition) =>
      definition !== null &&
      typeof definition === 'object' &&
      padded((definition as { Default?: unknown }).Default)
  );
}
