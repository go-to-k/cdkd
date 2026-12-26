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
import type { ResolverContext } from './intrinsic-resolver/context.js';
import { selectIndexPosition } from './intrinsic-resolver/context/refusals.js';
import { isNestedRecordName } from '../state/nested-stack-name.js';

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

/**
 * The text a `Ref` serves inside Conditions for a parameter whose bound value is not its text.
 * None for a secret: masking keys on the bound value, and a short text would become a needle.
 */
export function heldConditionText(
  context: ResolverContext,
  name: string
): string | string[] | undefined {
  if (context.conditionResolver === undefined || context.heldNoEcho?.own.has(name)) {
    return undefined;
  }
  const text = context.heldParameterTexts?.get(name);
  if (text === undefined || mayHoldSecret(context, name)) return undefined;
  return typeof text === 'string' ? text : [...text];
}

function mayHoldSecret(context: ResolverContext, name: string): boolean {
  const declared = context.template.Parameters;
  if (declared != null && Object.hasOwn(declared, name) && declaresNoEcho(declared[name])) {
    return true;
  }
  // Not supplied: the text is the template's Default.
  if (
    context.suppliedParameterTexts === undefined ||
    !Object.hasOwn(context.suppliedParameterTexts, name)
  ) {
    return false;
  }
  // A parent can pass a secret, and deploy and `cdkd diff` see different evidence of it there.
  const { stackName } = context;
  return (
    context.inheritedSecrets !== undefined ||
    stackName === undefined ||
    isNestedRecordName(stackName)
  );
}

/**
 * CloudFormation reads an index given as `01` by its value, and a Number parameter by its number.
 * Only for public text: the logged position must not spell out a secret's digits.
 */
export function conditionIndexPosition(
  index: unknown,
  value: unknown,
  context: ResolverContext
): number | undefined {
  if (context.conditionResolver === undefined || typeof value !== 'string') return undefined;
  if (!readsOnlyPublicText(index, context)) return undefined;
  const bound = servedParameterValue(index, value, context);
  if (bound !== undefined) return selectIndexPosition(bound);
  if (!/^[0-9]+$/.test(value)) return undefined;
  const n = Number(value);
  return Number.isSafeInteger(n) ? n : undefined;
}

/** The bound number behind a `Ref` to a served parameter, or a literal `Fn::Select` member of one. */
function servedParameterValue(index: unknown, value: string, context: ResolverContext): unknown {
  const ref = refOperandName(index);
  if (ref !== undefined) {
    return heldConditionText(context, ref) === value ? context.parameters?.[ref] : undefined;
  }
  const select =
    index !== null && typeof index === 'object' && !Array.isArray(index)
      ? (index as Record<string, unknown>)['Fn::Select']
      : undefined;
  if (!Array.isArray(select) || select.length !== 2) return undefined;
  const at = selectIndexPosition(select[0]);
  if (at === undefined) return undefined;
  const name = refOperandName(select[1]);
  const texts = name === undefined ? undefined : heldConditionText(context, name);
  const bound = name === undefined ? undefined : context.parameters?.[name];
  return Array.isArray(texts) && texts[at] === value && Array.isArray(bound)
    ? (bound as unknown[])[at]
    : undefined;
}

function refOperandName(node: unknown): string | undefined {
  if (node === null || typeof node !== 'object' || Array.isArray(node)) return undefined;
  const record = node as Record<string, unknown>;
  return Object.keys(record).length === 1 && typeof record['Ref'] === 'string'
    ? record['Ref']
    : undefined;
}

const PUBLIC_TEXT_INTRINSICS = new Set(['Fn::Select', 'Fn::FindInMap', 'Fn::Join', 'Fn::Split']);

/** Template literals and parameters `heldConditionText` would serve; anything else may be secret. */
function readsOnlyPublicText(node: unknown, context: ResolverContext): boolean {
  if (typeof node === 'string') return !node.includes('{{resolve:');
  if (node === null || typeof node !== 'object') return true;
  if (Array.isArray(node)) return node.every((item) => readsOnlyPublicText(item, context));
  const entries = Object.entries(node as Record<string, unknown>);
  if (entries.length !== 1) return false;
  const [key, args] = entries[0]!;
  if (key === 'Ref') {
    if (typeof args !== 'string') return false;
    if (args.startsWith('AWS::')) return true;
    const declared = context.template.Parameters;
    if (declared == null || !Object.hasOwn(declared, args)) return false;
    return !mayHoldSecret(context, args);
  }
  // `DefaultValue` is `Fn::FindInMap`'s fourth argument.
  if (key === 'DefaultValue') return readsOnlyPublicText(args, context);
  return PUBLIC_TEXT_INTRINSICS.has(key) && readsOnlyPublicText(args, context);
}

/**
 * A `Ref` to a held parameter, or an `Fn::Select` over one, compares by its text. Nothing is
 * resolved again: the index is the position `resolveSelect` noted in this evaluation.
 */
export function heldOperandText(
  operand: unknown,
  held: ReadonlyMap<string, string | readonly string[]> | undefined,
  positions: WeakMap<object, number> | undefined
): string | readonly string[] | undefined {
  if (held === undefined || held.size === 0) return undefined;
  if (operand === null || typeof operand !== 'object' || Array.isArray(operand)) return undefined;
  const record = operand as Record<string, unknown>;
  if (Object.keys(record).length !== 1) return undefined;
  if (typeof record['Ref'] === 'string') return held.get(record['Ref']);
  const select = record['Fn::Select'];
  if (!Array.isArray(select) || select.length !== 2) return undefined;
  const texts = heldOperandText(select[1], held, positions);
  const at = positions?.get(record);
  return Array.isArray(texts) && at !== undefined ? (texts as readonly string[])[at] : undefined;
}
