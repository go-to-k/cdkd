/**
 * CloudFormation compares condition and rule operands as strings: a Number parameter is the text
 * it was given ("1.50" is not "1.5"), and `0` equals "0", `true` equals "true".
 */

import { isDeepStrictEqual } from 'node:util';
import { declaresNoEcho } from './noecho-declared.js';
import { rawParameterValues, SpellingUnknownNumber } from './parameter-constraints.js';
import {
  coerceParameterTypedValue,
  type ParameterDefinition,
} from './intrinsic-resolver/support.js';
import type { CloudFormationTemplate } from '../types/resource.js';

export function sameScalar(a: unknown, b: unknown): boolean {
  if (a instanceof SpellingUnknownNumber || b instanceof SpellingUnknownNumber) {
    const [left, right] = [String(a), String(b)];
    return left.trim() !== '' && right.trim() !== '' && Number(left) === Number(right);
  }
  return String(a) === String(b);
}

function isScalar(value: unknown): boolean {
  return (
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean' ||
    value instanceof SpellingUnknownNumber
  );
}

/** `Fn::Equals` in Conditions: lists element by element, any other shape structurally. */
export function sameConditionOperand(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, i) => sameConditionOperand(item, b[i]));
  }
  if (isScalar(a) && isScalar(b)) return sameScalar(a, b);
  return JSON.stringify(a) === JSON.stringify(b);
}

/** An integer spelled `01` / `1.0` stays a number: `Fn::Select` reads it as an index by value. */
function spelledMember(text: string, value: unknown): unknown {
  return Number.isInteger(value) && text !== String(value) ? value : text;
}

interface BoundText {
  readonly text: string | string[];
  readonly value: unknown;
  readonly noEcho: boolean;
}

function boundTexts(
  template: CloudFormationTemplate,
  bound: Record<string, unknown> | undefined,
  supplied: Readonly<Record<string, string>> | undefined
): Map<string, BoundText> {
  const out = new Map<string, BoundText>();
  const declared = template.Parameters;
  if (bound === undefined || declared === null || typeof declared !== 'object') return out;
  const raw = rawParameterValues(template, supplied);
  for (const [name, definition] of Object.entries(declared)) {
    const type = (definition as ParameterDefinition | undefined)?.Type;
    if (type !== 'Number' && type !== 'List<Number>') continue;
    const text = raw.get(name);
    if (text === undefined) continue;
    const value = Object.hasOwn(bound, name) ? bound[name] : undefined;
    if (!isDeepStrictEqual(coerceParameterTypedValue(text, type), value)) continue;
    out.set(name, {
      text: type === 'Number' ? text : text.split(',').map((item) => item.trim()),
      value,
      noEcho: declaresNoEcho(definition),
    });
  }
  return out;
}

/**
 * Conditions read a Number / List<Number> parameter as the text it was bound from. A NoEcho one
 * stays bound, as the value served is recorded as a secret; `heldParameterTexts` holds its text.
 */
export function conditionParameterValues(
  template: CloudFormationTemplate,
  bound: Record<string, unknown> | undefined,
  supplied: Readonly<Record<string, string>> | undefined
): Record<string, unknown> | undefined {
  let spelled: Record<string, unknown> | undefined;
  for (const [name, { text, value, noEcho }] of boundTexts(template, bound, supplied)) {
    if (noEcho) continue;
    // Null prototype: a parameter may be named __proto__.
    spelled ??= Object.assign(Object.create(null) as Record<string, unknown>, bound);
    spelled[name] = Array.isArray(text)
      ? text.map((item, i) => spelledMember(item, (value as unknown[])[i]))
      : spelledMember(text, value);
  }
  return spelled ?? bound;
}

/** The texts of parameters whose condition-scope value is not their text, for `Fn::Equals`. */
export function heldParameterTexts(
  template: CloudFormationTemplate,
  bound: Record<string, unknown> | undefined,
  supplied: Readonly<Record<string, string>> | undefined
): ReadonlyMap<string, string | readonly string[]> {
  const held = new Map<string, string | readonly string[]>();
  for (const [name, { text, value, noEcho }] of boundTexts(template, bound, supplied)) {
    const kept = Array.isArray(text)
      ? text.some((item, i) => spelledMember(item, (value as unknown[])[i]) !== item)
      : spelledMember(text, value) !== text;
    if (noEcho || kept) held.set(name, text);
  }
  return held;
}

const selectedPositions = new WeakMap<object, number>();

/** `resolveSelect` notes each position it validated, keyed by its `Fn::Select` node. */
export function noteSelectedPosition(selectSource: object, position: number): void {
  selectedPositions.set(selectSource, position);
}

function indexPosition(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isInteger(value) && value >= 0 ? value : undefined;
  return typeof value === 'string' && /^(0|[1-9]\d*)$/.test(value) ? Number(value) : undefined;
}

/**
 * A `Ref` to a held parameter, or an `Fn::Select` over one, compares by its text. Nothing is
 * resolved again: the index is the position `resolveSelect` noted, an index from AWS read once.
 */
export function heldOperandText(
  operand: unknown,
  held: ReadonlyMap<string, string | readonly string[]> | undefined,
  parameters: Readonly<Record<string, unknown>> | undefined
): string | readonly string[] | undefined {
  if (held === undefined || held.size === 0) return undefined;
  if (operand === null || typeof operand !== 'object' || Array.isArray(operand)) return undefined;
  const record = operand as Record<string, unknown>;
  if (Object.keys(record).length !== 1) return undefined;
  if (typeof record['Ref'] === 'string') return held.get(record['Ref']);
  const select = record['Fn::Select'];
  if (!Array.isArray(select) || select.length !== 2) return undefined;
  const [index, list] = select as [unknown, unknown];
  const texts = heldOperandText(list, held, parameters);
  if (!Array.isArray(texts)) return undefined;
  const ref = (index as { Ref?: unknown } | null)?.Ref;
  const at =
    selectedPositions.get(record) ??
    indexPosition(
      typeof ref === 'string' && parameters !== undefined && Object.hasOwn(parameters, ref)
        ? parameters[ref]
        : index
    );
  return at === undefined ? undefined : (texts as readonly string[])[at];
}
