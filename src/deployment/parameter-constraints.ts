/**
 * CloudFormation judges constraints on the trimmed strings, never the coerced or SSM-resolved
 * value: a declared Default first, even when a value is supplied, then the supplied value. It
 * trims `AllowedValues` entries the same way.
 */

import { displayIdent, displaySafe, safeMsg } from '../utils/display-safe.js';
import { getLogger } from '../utils/logger.js';
import {
  boundParameterText,
  isListParameterType,
  isSsmParameterType,
} from '../utils/parameter-types.js';
import { markNonRetryable } from './retryable-errors.js';
import type { CloudFormationTemplate } from '../types/resource.js';
import type { ParameterDefinition } from './intrinsic-resolver/support.js';

function rawString(value: unknown): string | undefined {
  if (typeof value === 'string') return boundParameterText(value);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return boundParameterText(value.map((item) => String(item)).join(','));
  return undefined;
}

export function rawParameterValues(
  template: CloudFormationTemplate,
  supplied: Readonly<Record<string, string>> | undefined
): Map<string, string> {
  const raw = new Map<string, string>();
  const definitions = template.Parameters;
  if (!definitions || typeof definitions !== 'object') return raw;
  for (const [name, definition] of Object.entries(definitions)) {
    const value =
      supplied && Object.hasOwn(supplied, name)
        ? rawString(supplied[name])
        : definition && typeof definition === 'object' && 'Default' in definition
          ? rawString((definition as ParameterDefinition).Default)
          : undefined;
    if (value !== undefined) raw.set(name, value);
  }
  return raw;
}

/** A parent binds Number parameters as JS numbers, so the original spelling ("1.0" vs "1") is lost. */
export class SpellingUnknownNumber {
  readonly text: string;
  constructor(text: string) {
    this.text = text;
  }
  toString(): string {
    return this.text;
  }
}

function isCanonicalNumber(value: string): boolean {
  return value.trim() !== '' && Number.isFinite(Number(value)) && String(Number(value)) === value;
}

export function parentSuppliedNumbers(
  template: CloudFormationTemplate,
  supplied: Record<string, string> | undefined
): Set<string> {
  const names = new Set<string>();
  if (!supplied) return names;
  for (const [name, definition] of Object.entries(template.Parameters ?? {})) {
    const type = (definition as ParameterDefinition | undefined)?.Type;
    // An SSM-typed one binds what its key names, never the key.
    if (typeof type !== 'string' || isListParameterType(type) || isSsmParameterType(type)) continue;
    // As given: a padded text is the parent's own spelling, not a number it stringified.
    const given = Object.hasOwn(supplied, name) ? supplied[name] : undefined;
    const value = typeof given === 'string' ? given : rawString(given);
    if (value !== undefined && isCanonicalNumber(value)) names.add(name);
  }
  return names;
}

function members(raw: string, type: string): string[] {
  return isListParameterType(type) ? raw.split(',').map(boundParameterText) : [raw];
}

const isNumericType = (type: string): boolean => type === 'Number' || type === 'List<Number>';

const INT_MIN = -2147483648n;
const INT_MAX = 2147483647n;
const DECIMAL = /^[+-]?(?:\p{Nd}+(?:\.(\p{Nd}*))?|\.(\p{Nd}+))(?:[eE]([+-]?\p{Nd}+))?$/u;
const DIGIT = /\p{Nd}/u;

// Unicode lays out every decimal digit run 0-9 contiguously, adjacent runs included.
function digitValue(char: string): number {
  const point = char.codePointAt(0)!;
  let start = point;
  while (DIGIT.test(String.fromCodePoint(start - 1))) start--;
  return (point - start) % 10;
}

/** A CloudFormation number's value, its Unicode digits read as ASCII ones. */
function numericValue(text: string): number {
  return Number(text.replace(/\p{Nd}/gu, (char) => String(digitValue(char))));
}

/** Java's `new BigDecimal(text)`: any BMP Unicode digit, no hex, Infinity or NaN, an int scale. */
export function isCloudFormationNumber(text: string): boolean {
  const match = DECIMAL.exec(text);
  // Java reads UTF-16 units, and a surrogate is no digit.
  if (!match || /[\u{10000}-\u{10FFFF}]/u.test(text)) return false;
  const exponent = match[3];
  if (exponent === undefined) return true;
  const sign = exponent.startsWith('-') ? -1n : 1n;
  let value = 0n;
  for (const char of exponent.replace(/^[+-]/, '')) {
    value = value * 10n + BigInt(digitValue(char));
    if (value > INT_MAX + 1n) return false;
  }
  const exp = sign * value;
  const scale = BigInt([...(match[1] ?? match[2] ?? '')].length) - exp;
  return exp >= INT_MIN && exp <= INT_MAX && scale >= INT_MIN && scale <= INT_MAX;
}

/**
 * Rules compare a Number parameter as the string given ("1.0" is not "1"), not the coerced number,
 * and every text trimmed.
 */
export function ruleParameterValues(
  template: CloudFormationTemplate,
  bound: Record<string, unknown>,
  raw: ReadonlyMap<string, string>,
  spellingUnknown: ReadonlySet<string> = new Set()
): Record<string, unknown> {
  const values: Record<string, unknown> = { ...bound };
  for (const [name, definition] of Object.entries(template.Parameters ?? {})) {
    const type = (definition as ParameterDefinition | undefined)?.Type;
    const value = raw.get(name);
    if (typeof type !== 'string' || value === undefined) continue;
    if (spellingUnknown.has(name)) values[name] = new SpellingUnknownNumber(value);
    else if (isNumericType(type)) values[name] = type === 'Number' ? value : members(value, type);
    else if (typeof values[name] === 'string') {
      values[name] = boundParameterText(values[name] as string);
    }
  }
  return values;
}

function violation(
  name: string,
  definition: ParameterDefinition,
  raw: string,
  spellingUnknown: boolean
): string | undefined {
  const type = definition.Type;
  const label = displayIdent(name);
  const list = isListParameterType(type);
  const each = list ? `Each value of parameter '${label}'` : `Parameter '${label}'`;
  const constraint = (fallback: string): string =>
    typeof definition.ConstraintDescription === 'string' && definition.ConstraintDescription !== ''
      ? `Parameter ${label} failed to satisfy constraint: ${displaySafe(definition.ConstraintDescription)}`
      : fallback;
  const values = members(raw, type);

  if (
    (definition.MinLength !== undefined || definition.MaxLength !== undefined) &&
    type === 'String' &&
    !spellingUnknown
  ) {
    // Count UTF-16 units, as CloudFormation (Java String.length) does.
    const length = raw.length;
    if (definition.MinLength !== undefined && length < Number(definition.MinLength)) {
      return constraint(
        `Parameter '${label}' must contain at least ${Number(definition.MinLength)} characters`
      );
    }
    if (definition.MaxLength !== undefined && length > Number(definition.MaxLength)) {
      return constraint(
        `Parameter '${label}' must contain at most ${Number(definition.MaxLength)} characters`
      );
    }
  }
  if (Array.isArray(definition.AllowedValues)) {
    const allowed = new Set(definition.AllowedValues.map((value) => rawString(value)));
    const numericMatch =
      spellingUnknown &&
      [...allowed].some(
        (value) =>
          value !== undefined &&
          isCloudFormationNumber(value) &&
          numericValue(value) === Number(raw)
      );
    if (!numericMatch && !allowed.has(raw) && !values.every((value) => allowed.has(value))) {
      return constraint(`${each} must be one of AllowedValues`);
    }
  }
  if (typeof definition.AllowedPattern === 'string' && !spellingUnknown) {
    let pattern: RegExp | undefined;
    try {
      pattern = new RegExp(`^(?:${definition.AllowedPattern})$`, 'u');
    } catch {
      // CloudFormation patterns are Java regexes; one JavaScript cannot compile is not a
      // violation.
      getLogger().warn(
        safeMsg`Parameter ${name}: AllowedPattern is not a pattern cdkd can evaluate, so it is not checked`
      );
    }
    if (pattern && !values.every((value) => pattern.test(value))) {
      return constraint(`${each} must match pattern ${displaySafe(definition.AllowedPattern)}`);
    }
  }
  if (isNumericType(type)) {
    if (!values.every(isCloudFormationNumber)) {
      return constraint(
        type === 'Number'
          ? `Parameter '${label}' must be a number`
          : `Parameter '${label}' must be a list of numbers`
      );
    }
    for (const value of values) {
      const number = numericValue(value);
      if (definition.MinValue !== undefined && !(number >= Number(definition.MinValue))) {
        return constraint(
          `Parameter '${label}' must be a number not less than ${Number(definition.MinValue)}`
        );
      }
      if (definition.MaxValue !== undefined && !(number <= Number(definition.MaxValue))) {
        return constraint(
          `Parameter '${label}' must be a number not greater than ${Number(definition.MaxValue)}`
        );
      }
    }
  }
  return undefined;
}

/** A constraint on a type it does not apply to refuses the template, whatever the value. */
function placementViolation(name: string, definition: ParameterDefinition): string | undefined {
  const type = definition.Type;
  const label = displayIdent(name);
  for (const key of ['MinLength', 'MaxLength'] as const) {
    if (definition[key] !== undefined && type !== 'String') {
      return `Parameter '${label}' ${key} must be on a parameter of type String`;
    }
  }
  for (const key of ['MinValue', 'MaxValue'] as const) {
    if (definition[key] !== undefined && !isNumericType(type)) {
      return `Parameter '${label}' ${key} must be on a parameter of type Number`;
    }
  }
  if (definition.AllowedPattern !== undefined && isNumericType(type)) {
    return `Parameter '${label}' AllowedPattern must be on a parameter of type String or CommaDelimitedList`;
  }
  return undefined;
}

/** The refusal must never render a parameter value. */
export function refuseParameterConstraintViolations(
  template: CloudFormationTemplate,
  raw: ReadonlyMap<string, string>,
  spellingUnknown: ReadonlySet<string> = new Set()
): void {
  const failures: string[] = [];
  for (const [name, declared] of Object.entries(template.Parameters ?? {})) {
    if (!declared || typeof declared !== 'object') continue;
    const definition = declared as ParameterDefinition;
    if (typeof definition.Type !== 'string') continue;
    const value = raw.get(name);
    const defaultText = 'Default' in definition ? rawString(definition.Default) : undefined;
    const message =
      placementViolation(name, definition) ??
      (defaultText !== undefined ? violation(name, definition, defaultText, false) : undefined) ??
      (value !== undefined && value !== defaultText
        ? violation(name, definition, value, spellingUnknown.has(name))
        : undefined);
    if (message !== undefined) failures.push(message);
  }
  if (failures.length === 0) return;
  throw markNonRetryable(
    new Error(
      `${failures.join('; ')}. CloudFormation refuses a parameter value that violates its ` +
        `constraints before creating anything, and so does cdkd.`
    )
  );
}
