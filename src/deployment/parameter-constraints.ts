/**
 * The parameter constraints CloudFormation checks before it creates or updates
 * anything (issue [#7438](https://github.com/go-to-k/cdkd/issues/7438)):
 * `AllowedValues`, `AllowedPattern`, `MinLength` / `MaxLength`,
 * `MinValue` / `MaxValue`. cdkd used to skip them, so a value CloudFormation
 * refuses (`Parameter 'Env' must be one of AllowedValues`) deployed with
 * exit 0.
 *
 * CloudFormation judges the RAW value — the string supplied, else the
 * `Default` — never a coerced or SSM-resolved one: a `Number` default `5.0`
 * fails `AllowedValues: [5]`, and an `AWS::SSM::Parameter::Value<...>`
 * parameter is judged on its Parameter Store KEY. Measured with
 * `ValidateTemplate` (2026-12-01), each message below is CloudFormation's:
 *
 * | Constraint | Applies to | Judged |
 * | --- | --- | --- |
 * | `AllowedValues` | every type | the value, or each list member |
 * | `AllowedPattern` | every type | full match of the value, or each list member |
 * | `MinLength` / `MaxLength` | `String` only (else a template error) | character count |
 * | `MinValue` / `MaxValue` | `Number`, `List<Number>` | numeric value of each member |
 *
 * cdkd binds a value only from a `Default` or, for a nested child, from its
 * parent, so those are the two paths this guards.
 */

import { displayIdent, displaySafe, safeMsg } from '../utils/display-safe.js';
import { getLogger } from '../utils/logger.js';
import { isListParameterType } from '../utils/parameter-types.js';
import { markNonRetryable } from './retryable-errors.js';
import type { CloudFormationTemplate } from '../types/resource.js';
import type { ParameterDefinition } from './intrinsic-resolver/support.js';

/** A raw parameter value as CloudFormation sees it: always a string. */
function rawString(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return value.map((item) => String(item)).join(',');
  return undefined;
}

/**
 * Each parameter's RAW value: the string the parent supplied, else the
 * template `Default`. A parameter with neither is absent (the resolver's
 * required-parameter refusal answers it).
 */
export function rawParameterValues(
  template: CloudFormationTemplate,
  supplied: Record<string, string> | undefined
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

/**
 * A scalar number a PARENT stack passed whose original spelling is lost: the
 * parent's resolver binds a `Number` parameter as a JS number, so a
 * `Ref` to `Default: "1.0"` reaches the child as `"1"` where CloudFormation
 * would pass `"1.0"`. Such a value equals any spelling of the same number,
 * and its pattern and length are not judged — the spelling they would judge
 * is unknown. A parent that passed the literal `"1"` gets the same leniency.
 */
export class SpellingUnknownNumber {
  readonly text: string;
  constructor(text: string) {
    this.text = text;
  }
  toString(): string {
    return this.text;
  }
}

/** Is `value` a number in the canonical spelling JavaScript prints? */
function isCanonicalNumber(value: string): boolean {
  return value.trim() !== '' && Number.isFinite(Number(value)) && String(Number(value)) === value;
}

/**
 * The scalar parameters whose value the parent supplied in the canonical
 * spelling of a number, which a coerced `Number` reference also produces.
 */
export function parentSuppliedNumbers(
  template: CloudFormationTemplate,
  supplied: Record<string, string> | undefined
): Set<string> {
  const names = new Set<string>();
  if (!supplied) return names;
  for (const [name, definition] of Object.entries(template.Parameters ?? {})) {
    const type = (definition as ParameterDefinition | undefined)?.Type;
    if (typeof type !== 'string' || isListParameterType(type)) continue;
    const value = Object.hasOwn(supplied, name) ? rawString(supplied[name]) : undefined;
    if (value !== undefined && isCanonicalNumber(value)) names.add(name);
  }
  return names;
}

/** CloudFormation space-trims each member of a list-typed value. */
function members(raw: string, type: string): string[] {
  return isListParameterType(type) ? raw.split(',').map((item) => item.trim()) : [raw];
}

const isNumericType = (type: string): boolean => type === 'Number' || type === 'List<Number>';

/**
 * The value a template rule compares for each parameter (`template-rules.ts`):
 * the bound value, except a `Number` / `List<Number>` parameter, which the
 * resolver coerces to a JS number and a rule compares as the string given
 * (`"1.0"` is not `"1"`).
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
  }
  return values;
}

/** CloudFormation's message for one violated constraint, or `undefined`. */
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
    !(spellingUnknown && type === 'String')
  ) {
    const key = definition.MinLength !== undefined ? 'MinLength' : 'MaxLength';
    if (type !== 'String')
      return `Parameter '${label}' ${key} must be on a parameter of type String`;
    // UTF-16 units, as Java's `String.length()` counts them.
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
        (value) => value !== undefined && value.trim() !== '' && Number(value) === Number(raw)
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
      // CloudFormation's pattern dialect is Java's; one JavaScript cannot
      // compile is cdkd's limit, not a violation, so it is reported and left.
      getLogger().warn(
        safeMsg`Parameter ${name}: AllowedPattern is not a pattern cdkd can evaluate, so it is not checked`
      );
    }
    if (pattern && !values.every((value) => pattern.test(value))) {
      return constraint(`${each} must match pattern ${displaySafe(definition.AllowedPattern)}`);
    }
  }
  if (isNumericType(type)) {
    for (const value of values) {
      const number = Number(value);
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

/**
 * Refuse the deploy when a parameter's raw value violates a constraint its
 * definition declares, naming every such parameter. Never renders a value.
 */
export function refuseParameterConstraintViolations(
  template: CloudFormationTemplate,
  raw: ReadonlyMap<string, string>,
  spellingUnknown: ReadonlySet<string> = new Set()
): void {
  const failures: string[] = [];
  for (const [name, definition] of Object.entries(template.Parameters ?? {})) {
    const value = raw.get(name);
    if (value === undefined || !definition || typeof definition !== 'object') continue;
    if (typeof (definition as ParameterDefinition).Type !== 'string') continue;
    const message = violation(
      name,
      definition as ParameterDefinition,
      value,
      spellingUnknown.has(name)
    );
    if (message !== undefined) failures.push(message);
  }
  if (failures.length === 0) return;
  // Marked: a retry cannot change the template or the bound values, and the
  // text carries template-controlled names (the #1874 hazard).
  throw markNonRetryable(
    new Error(
      `${failures.join('; ')}. CloudFormation refuses a parameter value that violates its ` +
        `constraints before creating anything, and so does cdkd.`
    )
  );
}
