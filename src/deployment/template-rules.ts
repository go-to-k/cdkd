/**
 * Rules fail closed: anything unevaluable refuses the deploy. Only CDK's CheckBootstrapVersion is
 * skipped.
 */

import { displayIdent, displaySafe } from '../utils/display-safe.js';
import { markNonRetryable } from './retryable-errors.js';
import { SpellingUnknownNumber } from './parameter-constraints.js';
import type { CloudFormationTemplate } from '../types/resource.js';

const CDK_BOOTSTRAP_RULE = 'CheckBootstrapVersion';
const CDK_BOOTSTRAP_PARAMETER = 'BootstrapVersion';

const UNEVALUATED_RULE_FUNCTIONS = new Set(['Fn::ValueOf', 'Fn::ValueOfAll', 'Fn::RefAll']);

const MAX_DEPTH = 64;

export type PseudoParameterResolver = (name: string) => Promise<unknown>;

class RuleEvaluationError extends Error {}

function collectRefs(value: unknown, into: Set<string>, depth = 0): Set<string> {
  if (depth > MAX_DEPTH || value === null || typeof value !== 'object') return into;
  if (Array.isArray(value)) {
    for (const item of value) collectRefs(item, into, depth + 1);
    return into;
  }
  for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
    if (key === 'Ref' && typeof inner === 'string') into.add(inner);
    else collectRefs(inner, into, depth + 1);
  }
  return into;
}

function isCdkBootstrapRule(name: string, rule: unknown): boolean {
  if (name !== CDK_BOOTSTRAP_RULE) return false;
  const refs = collectRefs(rule, new Set());
  return refs.size === 1 && refs.has(CDK_BOOTSTRAP_PARAMETER);
}

export function parametersReadByRules(template: CloudFormationTemplate): Set<string> {
  const names = new Set<string>();
  const rules = template.Rules;
  if (!rules || typeof rules !== 'object') return names;
  for (const [name, rule] of Object.entries(rules)) {
    if (isCdkBootstrapRule(name, rule)) continue;
    collectRefs(rule, names);
  }
  return names;
}

interface EvaluationScope {
  parameters: Record<string, unknown>;
  resolvePseudo: PseudoParameterResolver;
}

async function evaluateValue(
  value: unknown,
  scope: EvaluationScope,
  depth: number
): Promise<unknown> {
  if (depth > MAX_DEPTH) throw new RuleEvaluationError('it nests too deeply');
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  if (Array.isArray(value)) {
    return Promise.all(value.map((item) => evaluateValue(item, scope, depth + 1)));
  }
  if (value === null || typeof value !== 'object') {
    throw new RuleEvaluationError('an operand is not a string, list or function');
  }
  const keys = Object.keys(value);
  if (keys.length !== 1) throw new RuleEvaluationError('an operand object has more than one key');
  const [fn] = keys as [string];
  const arg = (value as Record<string, unknown>)[fn];
  if (fn === 'Ref') {
    if (typeof arg !== 'string') throw new RuleEvaluationError('a Ref names no string');
    if (Object.hasOwn(scope.parameters, arg)) {
      const value = scope.parameters[arg];
      if (value === undefined || value === null) {
        throw new RuleEvaluationError(`Ref ${displayIdent(arg)} has no value`);
      }
      return value;
    }
    if (arg.startsWith('AWS::')) {
      // Refuse unknown pseudo parameters and AWS::NoValue: stringifying them would quietly pass a
      // negated guard.
      const resolved = await scope.resolvePseudo(arg);
      if (typeof resolved === 'string' || typeof resolved === 'number') return resolved;
      if (Array.isArray(resolved)) return resolved;
      throw new RuleEvaluationError(`Ref ${displayIdent(arg)} resolves to no value`);
    }
    throw new RuleEvaluationError(`Ref ${displayIdent(arg)} names no parameter`);
  }
  return evaluateCondition(value, scope, depth);
}

function asList(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  throw new RuleEvaluationError('cdkd cannot compare a list with a single value');
}

function operands(fn: string, arg: unknown, count: number): unknown[] {
  if (!Array.isArray(arg) || arg.length !== count) {
    throw new RuleEvaluationError(`${fn} takes ${count} arguments`);
  }
  return arg;
}

function sameScalar(a: unknown, b: unknown): boolean {
  if (a instanceof SpellingUnknownNumber || b instanceof SpellingUnknownNumber) {
    const [left, right] = [String(a), String(b)];
    return left.trim() !== '' && right.trim() !== '' && Number(left) === Number(right);
  }
  return String(a) === String(b);
}

function sameValue(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) || Array.isArray(b)) {
    const left = asList(a);
    const right = asList(b);
    return left.length === right.length && left.every((item, i) => sameScalar(item, right[i]));
  }
  return sameScalar(a, b);
}

async function evaluateCondition(
  value: unknown,
  scope: EvaluationScope,
  depth: number
): Promise<boolean> {
  if (depth > MAX_DEPTH) throw new RuleEvaluationError('it nests too deeply');
  if (value === true || value === 'true') return true;
  if (value === false || value === 'false') return false;
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new RuleEvaluationError('a condition is not a rule function');
  }
  const keys = Object.keys(value);
  if (keys.length !== 1) throw new RuleEvaluationError('a condition object has more than one key');
  const [fn] = keys as [string];
  const arg = (value as Record<string, unknown>)[fn];
  const next = depth + 1;
  switch (fn) {
    case 'Fn::And':
    case 'Fn::Or': {
      if (!Array.isArray(arg) || arg.length < 2 || arg.length > 10) {
        throw new RuleEvaluationError(`${fn} takes 2 to 10 conditions`);
      }
      // Evaluate every operand (no short-circuit), so a malformed one always refuses.
      const results = await Promise.all(arg.map((item) => evaluateCondition(item, scope, next)));
      return fn === 'Fn::And' ? results.every(Boolean) : results.some(Boolean);
    }
    case 'Fn::Not': {
      const [inner] = operands(fn, arg, 1);
      return !(await evaluateCondition(inner, scope, next));
    }
    case 'Fn::Equals': {
      const [a, b] = operands(fn, arg, 2);
      return sameValue(await evaluateValue(a, scope, next), await evaluateValue(b, scope, next));
    }
    case 'Fn::Contains': {
      const [list, member] = operands(fn, arg, 2);
      const values = asList(await evaluateValue(list, scope, next));
      const wanted = await evaluateValue(member, scope, next);
      return values.some((item) => sameScalar(item, wanted));
    }
    case 'Fn::EachMemberEquals': {
      const [list, member] = operands(fn, arg, 2);
      const values = asList(await evaluateValue(list, scope, next));
      const expected = await evaluateValue(member, scope, next);
      return values.every((item) => sameScalar(item, expected));
    }
    case 'Fn::EachMemberIn': {
      const [list, allowed] = operands(fn, arg, 2);
      const values = asList(await evaluateValue(list, scope, next));
      const permitted = asList(await evaluateValue(allowed, scope, next));
      return values.every((item) => permitted.some((entry) => sameScalar(item, entry)));
    }
    default:
      if (UNEVALUATED_RULE_FUNCTIONS.has(fn)) {
        throw new RuleEvaluationError(`cdkd does not evaluate ${fn}`);
      }
      throw new RuleEvaluationError(`${displayIdent(fn)} is not a rule function`);
  }
}

/** Never render a parameter value. */
export async function refuseFailedTemplateRules(
  template: CloudFormationTemplate,
  parameters: Record<string, unknown>,
  resolvePseudo: PseudoParameterResolver
): Promise<void> {
  const rules = template.Rules;
  if (!rules || typeof rules !== 'object') return;
  const scope: EvaluationScope = { parameters, resolvePseudo };
  const failures: string[] = [];
  for (const [name, rule] of Object.entries(rules)) {
    if (isCdkBootstrapRule(name, rule)) continue;
    const label = `Rule ${displayIdent(name)}`;
    try {
      if (rule === null || typeof rule !== 'object' || Array.isArray(rule)) {
        throw new RuleEvaluationError('it is not an object');
      }
      const { RuleCondition, Assertions } = rule as Record<string, unknown>;
      if (RuleCondition !== undefined && !(await evaluateCondition(RuleCondition, scope, 0))) {
        continue;
      }
      if (!Array.isArray(Assertions)) throw new RuleEvaluationError('its Assertions is not a list');
      for (const assertion of Assertions) {
        if (assertion === null || typeof assertion !== 'object') {
          throw new RuleEvaluationError('an assertion is not an object');
        }
        const { Assert, AssertDescription } = assertion as Record<string, unknown>;
        if (await evaluateCondition(Assert, scope, 0)) continue;
        const description =
          typeof AssertDescription === 'string' && AssertDescription !== ''
            ? displaySafe(AssertDescription)
            : 'Assertion failed';
        failures.push(`${label}: assertion error: ${description}`);
      }
    } catch (error) {
      if (!(error instanceof RuleEvaluationError)) throw error;
      failures.push(
        `${label} cannot be evaluated (${error.message}), so it is not assumed to pass`
      );
    }
  }
  if (failures.length === 0) return;
  // Non-retryable: template-controlled rule text could otherwise be classified as transient.
  throw markNonRetryable(
    new Error(
      `${failures.join('; ')}. CloudFormation refuses the deploy for a template rule's ` +
        `failed assertion before creating anything, and so does cdkd.`
    )
  );
}
