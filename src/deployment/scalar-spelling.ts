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

/** An integer spelled `01` / `1.0` stays a number, which `Ref` serves as its held text in Conditions. */
function spelledMember(text: string, value: unknown): unknown {
  return Number.isInteger(value) && text !== String(value) ? value : text;
}

interface BoundText {
  readonly text: string | string[];
  readonly value: unknown;
  readonly noEcho: boolean;
}

/** Java's `String.trim`: only characters up to U+0020, not NBSP or a BOM. */
function javaTrim(text: string): string {
  return text.replace(/^[\u0000-\u0020]+|[\u0000-\u0020]+$/g, '');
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
      // CloudFormation trims a parameter's value (#9406).
      text: type === 'Number' ? javaTrim(text) : text.split(',').map((item) => item.trim()),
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

/**
 * The texts `Fn::Join` and `Fn::Sub` write for Number / List<Number> parameters spelled otherwise
 * than their number. None for a secret: masking keys on the bound value, and a short text would
 * escape it.
 */
export function givenNumberTexts(
  template: CloudFormationTemplate,
  bound: Record<string, unknown> | undefined,
  supplied: Readonly<Record<string, string>> | undefined,
  /** What a parent passed from a secret: NoEcho-sourced names, and the secrets it carries. */
  held?: {
    names?: ReadonlySet<string> | undefined;
    secrets?: ReadonlyMap<string, string> | undefined;
  }
): ReadonlyMap<string, string | readonly string[]> {
  const texts = new Map<string, string | readonly string[]>();
  const secrets = [...(held?.secrets?.keys() ?? [])].filter((secret) => secret !== '');
  for (const [name, { text, value, noEcho }] of boundTexts(template, bound, supplied)) {
    if (noEcho || held?.names?.has(name) === true) continue;
    const given =
      supplied !== undefined && Object.hasOwn(supplied, name) ? supplied[name] : undefined;
    if (given !== undefined && secrets.some((secret) => given.includes(secret))) continue;
    const respelled = Array.isArray(text)
      ? text.some((item, i) => item !== String((value as unknown[])[i]))
      : text !== String(value);
    if (respelled) texts.set(name, text);
  }
  return texts;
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
  if (
    context.conditionResolver === undefined ||
    context.servesBoundNumbers === true ||
    context.heldNoEcho?.own.has(name)
  ) {
    return undefined;
  }
  const text = context.heldParameterTexts?.get(name);
  if (text === undefined || mayHoldSecret(context, name)) return undefined;
  return typeof text === 'string' ? text : [...text];
}

/** The text `heldConditionText` withholds from `Ref`: only `Fn::Equals` may compare it. */
export function withheldConditionText(
  context: ResolverContext,
  name: string
): string | readonly string[] | undefined {
  if (
    context.conditionResolver === undefined ||
    context.servesBoundNumbers === true ||
    context.heldNoEcho?.own.has(name)
  ) {
    return undefined;
  }
  const text = context.heldParameterTexts?.get(name);
  return text !== undefined && mayHoldSecret(context, name) ? text : undefined;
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

/** An index `isPublicIndexText` refuses reads the bound numbers: a secret's text never decides it. */
export function boundValueScope(context: ResolverContext): ResolverContext {
  if (context.heldParameterTexts === undefined || context.heldParameterTexts.size === 0) {
    return context;
  }
  return { ...context, servesBoundNumbers: true };
}

/** CloudFormation reads an `Fn::Select` index text as Java's `Integer.parseInt`: `01`, `+1`, `-0`. */
export function cfnIndexOfText(text: string): number | undefined {
  if (!/^[+-]?[0-9]+$/.test(text)) return undefined;
  const n = Number(text);
  return n >= -(2 ** 31) && n < 2 ** 31 ? n + 0 : undefined;
}

/**
 * Whether an `Fn::Select` index's text can come only from template text and parameters
 * `heldConditionText` serves, with no `{{resolve:...}}` to assemble. Map keys, inner indexes and
 * conditions pick among such texts but are none of them. False keeps the index on bound numbers.
 */
export function isPublicIndexText(node: unknown, context: ResolverContext): boolean {
  if (typeof node === 'number' || typeof node === 'boolean') return true;
  if (typeof node === 'string') return !/[{}]/.test(node);
  if (Array.isArray(node)) return node.every((item) => isPublicIndexText(item, context));
  if (node === null || typeof node !== 'object') return false;
  const entries = Object.entries(node as Record<string, unknown>);
  if (entries.length !== 1) return false;
  const [fn, args] = entries[0]!;
  const list = Array.isArray(args) ? (args as unknown[]) : undefined;
  switch (fn) {
    case 'Ref':
      return typeof args === 'string' && servesPublicText(args, context);
    case 'Fn::FindInMap':
      return list !== undefined && isPublicLookup(list, context);
    case 'Fn::Join':
    case 'Fn::Split':
      return list?.length === 2 && isPublicIndexText(list, context);
    case 'Fn::Select':
      return list?.length === 2 && isPublicIndexText(list[1], context);
    case 'Fn::Sub':
      return isPublicSub(args, context);
    default:
      return false;
  }
}

function isPublicLookup(args: readonly unknown[], context: ResolverContext): boolean {
  const [mapName, , column, options] = args;
  const maps = context.template.Mappings as Record<string, unknown> | undefined;
  if (args.length < 3 || args.length > 4 || !isPublicIndexText(mapName, context)) return false;
  if (typeof mapName !== 'string') return false;
  if (maps == null || !Object.hasOwn(maps, mapName)) return false;
  const map = maps[mapName];
  if (map === null || typeof map !== 'object') return false;
  // A literal second key reads one column; a column the lookup never reads cannot reach the index.
  const values = Object.values(map as Record<string, unknown>).flatMap((keys) =>
    keys === null || typeof keys !== 'object'
      ? [keys]
      : typeof column === 'string' && !/[{}]/.test(column)
        ? Object.hasOwn(keys, column)
          ? [(keys as Record<string, unknown>)[column]]
          : []
        : Object.values(keys)
  );
  if (!isPublicIndexText(values, context)) return false;
  if (options === undefined) return true;
  if (options === null || typeof options !== 'object' || Array.isArray(options)) return false;
  const fallback = options as Record<string, unknown>;
  return (
    !Object.hasOwn(fallback, 'DefaultValue') || isPublicIndexText(fallback['DefaultValue'], context)
  );
}

function isPublicSub(args: unknown, context: ResolverContext): boolean {
  const [text, variables] = Array.isArray(args) ? (args as unknown[]) : [args];
  if (typeof text !== 'string' || text.includes('${!')) return false;
  const vars = variables ?? {};
  if (vars === null || typeof vars !== 'object' || Array.isArray(vars)) return false;
  const map = vars as Record<string, unknown>;
  const names = [...text.matchAll(/\$\{([^}]*)\}/g)].map((match) => match[1] ?? '');
  return (
    !/[{}]/.test(text.replace(/\$\{[^}]*\}/g, '')) &&
    names.every((name) =>
      Object.hasOwn(map, name)
        ? isPublicIndexText(map[name], context)
        : !name.includes('.') && servesPublicText(name, context)
    )
  );
}

/** A pseudo parameter, or a parameter `heldConditionText` may serve whose value is plain text. */
function servesPublicText(name: string, context: ResolverContext): boolean {
  const declared = context.template.Parameters;
  if (declared == null || !Object.hasOwn(declared, name)) return name.startsWith('AWS::');
  if (context.heldNoEcho?.own.has(name) || mayHoldSecret(context, name)) return false;
  const value = context.parameters?.[name];
  return value === undefined || isPublicIndexText(value, context);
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
