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

/**
 * The values Conditions read: a Number / List<Number> parameter becomes its supplied (else
 * Default) text when that text binds to the bound value. Resources keep the bound number, and a
 * NoEcho one stays bound, as its text would be recorded as a secret.
 */
export function conditionParameterValues(
  template: CloudFormationTemplate,
  bound: Record<string, unknown> | undefined,
  supplied: Readonly<Record<string, string>> | undefined
): Record<string, unknown> | undefined {
  if (bound === undefined) return undefined;
  const declared = template.Parameters;
  if (declared === null || typeof declared !== 'object') return bound;
  const raw = rawParameterValues(template, supplied);
  let spelled: Record<string, unknown> | undefined;
  for (const [name, definition] of Object.entries(declared)) {
    const type = (definition as ParameterDefinition | undefined)?.Type;
    if (type !== 'Number' && type !== 'List<Number>') continue;
    if (declaresNoEcho(definition) || !Object.hasOwn(bound, name)) continue;
    const text = raw.get(name);
    if (text === undefined) continue;
    if (!isDeepStrictEqual(coerceParameterTypedValue(text, type), bound[name])) continue;
    // Null prototype: a parameter may be named __proto__.
    spelled ??= Object.assign(Object.create(null) as Record<string, unknown>, bound);
    spelled[name] = type === 'Number' ? text : text.split(',').map((item) => item.trim());
  }
  return spelled ?? bound;
}
