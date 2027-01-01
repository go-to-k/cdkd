/** Two spellings of an output that give the same value have one form here. */
import { jsonTextDepth, subVariableText } from '../utils/json-text-mark.js';
import { selectIndexPosition } from './intrinsic-resolver/context/refusals.js';

type Bag = Record<string, unknown>;
export type KnownConditions = Readonly<Record<string, boolean>> | undefined;

const isBag = (value: unknown): value is Bag =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const isList = (value: unknown): value is unknown[] => Array.isArray(value);

const isNoValue = (value: unknown): boolean => isBag(value) && value['Ref'] === 'AWS::NoValue';

const isScalar = (value: unknown): value is string | number | boolean =>
  typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';

/** The logical id and attribute that a `Fn::GetAtt` names. */
export function getAttParts(operand: unknown): [string, string] {
  const path = Array.isArray(operand) ? operand.map(String).join('.') : String(operand);
  const dot = path.indexOf('.');
  return dot < 0 ? [path, ''] : [path.slice(0, dot), path.slice(dot + 1)];
}

/** In a list, so that a branch that is `undefined` or empty is still one. */
export function takenBranch(operand: unknown, conditions: KnownConditions): [unknown] | undefined {
  if (!Array.isArray(operand) || operand.length !== 3 || typeof operand[0] !== 'string') {
    return undefined;
  }
  if (conditions === undefined || !Object.hasOwn(conditions, operand[0])) return undefined;
  return [conditions[operand[0]] === true ? operand[1] : operand[2]];
}

/** Whether `value` is no value, or can be by a condition that is not told here. */
const mayBeNoValue = (value: unknown): boolean =>
  isNoValue(value) ||
  (isBag(value) &&
    Array.isArray(value['Fn::If']) &&
    (value['Fn::If'] as unknown[]).slice(1).some(mayBeNoValue));

/** The item that `Fn::Select` takes, in a list. `AWS::NoValue` moves the items behind it. */
function selected(
  operand: unknown,
  valueOf?: (parameter: string) => unknown
): [unknown] | undefined {
  const [index, list] = Array.isArray(operand) ? (operand as unknown[]) : [];
  const named = isBag(index) && typeof index['Ref'] === 'string' ? index['Ref'] : undefined;
  const at = selectIndexPosition(named === undefined ? index : valueOf?.(named));
  const kept = Array.isArray(list) ? list.filter((item) => !isNoValue(item)) : [];
  return !kept.some(mayBeNoValue) && at !== undefined && at < kept.length ? [kept[at]] : undefined;
}

const only = (value: Bag): [string, unknown] | undefined => {
  const [entry, ...others] = Object.entries(value);
  return others.length === 0 ? entry : undefined;
};

/**
 * `value` without the branches and list items that it does not hold: an edit of one changes
 * nothing. A condition over a secret keeps both: which one is taken would tell of the secret.
 */
export function heldPart(
  value: unknown,
  known: {
    verdictOf: (condition: string) => boolean | 'secret' | 'unknown';
    valueOf: (parameter: string) => unknown;
  }
): unknown {
  if (Array.isArray(value)) return value.map((item) => heldPart(item, known));
  if (!isBag(value)) return value;
  const [key, operand] = only(value) ?? [];
  if (key === 'Fn::If' && Array.isArray(operand) && typeof operand[0] === 'string') {
    const verdict = known.verdictOf(operand[0]);
    if (verdict === 'unknown') throw new Error('a condition is not known here');
    if (verdict !== 'secret') return heldPart(operand[verdict ? 1 : 2], known);
  }
  const held = Object.fromEntries(
    Object.entries(value).map(([name, child]) => [name, heldPart(child, known)])
  );
  const item = key === 'Fn::Select' ? selected(held[key], known.valueOf) : undefined;
  return item === undefined ? held : item[0];
}

/**
 * A walked form with the texts that `Fn::Sub` and `Fn::Join` put together as one list of parts.
 * Without `encode`, the text inside a `Fn::Base64` stays readable.
 */
export function foldedForm(form: unknown, encode = true): unknown {
  if (Array.isArray(form)) return form.map((item) => foldedForm(item, encode));
  if (!isBag(form)) return form;
  const [key, operand] = only(form) ?? [];
  if (key === 'Fn::GetAtt' && (typeof operand === 'string' || isNameList(operand))) {
    return { [key]: getAttParts(operand) };
  }
  if (key === 'Fn::Sub') return subText(operand, encode) ?? form;
  const inner = Object.fromEntries(
    Object.entries(form).map(([name, child]) => [name, foldedForm(child, encode)])
  );
  if (key === 'Fn::Select') {
    const item = selected(inner[key]);
    return item === undefined ? inner : item[0];
  }
  if (encode && key === 'Fn::Base64' && typeof inner[key] === 'string') {
    return Buffer.from(inner[key]).toString('base64');
  }
  if (key !== 'Fn::Join') return inner;
  const [delimiter, items] = Array.isArray(inner[key]) ? (inner[key] as unknown[]) : [];
  if (typeof delimiter !== 'string' || !isList(items)) return inner;
  const kept = items.filter((item) => !isNoValue(item));
  return textOf(kept.flatMap((item: unknown, at) => (at === 0 ? [item] : [delimiter, item])));
}

const isNameList = (value: unknown): boolean =>
  Array.isArray(value) && value.every((part) => typeof part === 'string');

/** `operand` as the walk leaves it: the text, its own variables and the other names it reads. */
function subText(operand: unknown, encode: boolean): unknown {
  const [text, ...named] = Array.isArray(operand) ? (operand as unknown[]) : [operand];
  if (typeof text !== 'string' || !named.every(isBag)) return undefined;
  const parts: unknown[] = [];
  let cursor = 0;
  for (const match of text.matchAll(/\$\{([^}]+)\}/g)) {
    const name = match[1]!;
    parts.push(text.slice(cursor, match.index));
    cursor = match.index + match[0].length;
    if (name.startsWith('!')) {
      parts.push(`\${${name.slice(1)}}`);
      continue;
    }
    const from = named.find((names) => Object.hasOwn(names as Bag, name)) as Bag | undefined;
    if (from === undefined) return undefined;
    const form = foldedForm(from[name], encode);
    if (isScalar(form)) parts.push(subVariableText(name, String(form)));
    else parts.push(jsonTextDepth(name) > 0 ? { [name]: form } : form);
  }
  return textOf([...parts, text.slice(cursor)]);
}

function textOf(parts: readonly unknown[]): unknown {
  const joined: unknown[] = [];
  const add = (part: unknown): void => {
    const [key, operand] = isBag(part) ? (only(part) ?? []) : [];
    if (key === 'Fn::Join' && Array.isArray(operand) && operand[0] === '' && isList(operand[1])) {
      operand[1].forEach(add);
    } else if (!isScalar(part)) joined.push(part);
    else if (typeof joined.at(-1) === 'string') joined.push(`${joined.pop() as string}${part}`);
    else if (part !== '') joined.push(String(part));
  };
  parts.forEach(add);
  if (joined.length === 0) return '';
  return joined.length === 1 ? joined[0] : { 'Fn::Join': ['', joined] };
}
