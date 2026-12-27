import { conditionsAssumedFalse } from '../../../deployment/assumed-conditions.js';
import { carriesDynamicReference } from '../../../deployment/intrinsic-resolver/context/log-twins.js';
import { coerceParameterTypedValue } from '../../../deployment/intrinsic-resolver/support.js';
import {
  type IntrinsicFunctionResolver,
  type ResolverContext,
} from '../../../deployment/intrinsic-function-resolver.js';
import { mentionsMask } from '../../../deployment/secret-redaction/recorded-secrecy.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import { nullPrototypeRecord } from '../../../utils/own-keys.js';
import { isSsmParameterType } from '../../../utils/parameter-types.js';
import { unknownConditionNames } from '../diff-recursive/parameters-conditions.js';

function plainRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function rowParametersBlock(template: Record<string, unknown>, logicalId: string): unknown {
  const resources = plainRecord(template['Resources']);
  if (resources === undefined || !Object.hasOwn(resources, logicalId)) return undefined;
  const props = plainRecord(plainRecord(resources[logicalId])?.['Properties']);
  return props?.['Parameters'];
}

function collectIfConditions(node: unknown, names: Set<string>, depth: number): void {
  if (node === null || typeof node !== 'object' || depth > 64) return;
  if (Array.isArray(node)) {
    for (const item of node) collectIfConditions(item, names, depth + 1);
    return;
  }
  for (const [key, inner] of Object.entries(node)) {
    if (key === 'Fn::If' && Array.isArray(inner) && typeof inner[0] === 'string') {
      names.add(inner[0]);
    }
    collectIfConditions(inner, names, depth + 1);
  }
}

function collectConditionTargets(node: unknown, names: Set<string>, depth: number): void {
  if (node === null || typeof node !== 'object' || depth > 64) return;
  if (Array.isArray(node)) {
    for (const item of node) collectConditionTargets(item, names, depth + 1);
    return;
  }
  const condition = (node as Record<string, unknown>)['Condition'];
  if (typeof condition === 'string') names.add(condition);
  for (const inner of Object.values(node)) collectConditionTargets(inner, names, depth + 1);
}

/** The conditions a nested row's `Parameters` reads, with every condition those read in turn. */
export function conditionsReadByRow(
  template: Record<string, unknown>,
  logicalId: string
): Set<string> {
  const names = new Set<string>();
  collectIfConditions(rowParametersBlock(template, logicalId), names, 0);
  const definitions = plainRecord(template['Conditions']) ?? {};
  const pending = [...names];
  while (pending.length > 0) {
    const name = pending.pop()!;
    if (!Object.hasOwn(definitions, name)) continue;
    const next = new Set<string>();
    collectConditionTargets(definitions[name], next, 0);
    for (const target of next) {
      if (names.has(target)) continue;
      names.add(target);
      pending.push(target);
    }
  }
  return names;
}

export function conditionDefinitionsReadByRow(
  template: Record<string, unknown>,
  logicalId: string
): unknown[] {
  const definitions = plainRecord(template['Conditions']) ?? {};
  return [...conditionsReadByRow(template, logicalId)]
    .filter((name) => Object.hasOwn(definitions, name))
    .map((name) => definitions[name]);
}

/**
 * The verdicts the deploy took for the conditions a nested row reads. A condition is left out
 * when export cannot know its deploy-time value: an input export has no value for, a masked or
 * dynamic-reference value (the deploy compared what it resolves to), or an evaluation that failed
 * and would otherwise read as false.
 */
export async function rowConditionVerdicts(args: {
  template: Record<string, unknown>;
  logicalId: string;
  context: ResolverContext;
  resolver: IntrinsicFunctionResolver;
}): Promise<Record<string, boolean> | undefined> {
  const { template, logicalId, context, resolver } = args;
  const read = conditionsReadByRow(template, logicalId);
  if (read.size === 0) return undefined;
  const verdicts = nullPrototypeRecord<boolean>();
  const definitions = plainRecord(template['Conditions']) ?? {};
  const declared = plainRecord(template['Parameters']) ?? {};
  const given = context.parameters ?? {};
  const unknownInputs = new Set<string>();
  const bound = nullPrototypeRecord<unknown>();
  const supplied = nullPrototypeRecord<string>();
  for (const [name, definition] of Object.entries(declared)) {
    if (!Object.hasOwn(given, name)) {
      unknownInputs.add(name);
      continue;
    }
    const value = given[name];
    if (mentionsMask(value ?? null) || carriesDynamicReference(value)) {
      unknownInputs.add(name);
      continue;
    }
    const type = plainRecord(definition)?.['Type'];
    if (typeof value === 'string' && typeof type === 'string' && !isSsmParameterType(type)) {
      bound[name] = coerceParameterTypedValue(value, type);
      supplied[name] = value;
    } else {
      bound[name] = value;
    }
  }
  const unknown = unknownConditionNames(
    template as unknown as CloudFormationTemplate,
    unknownInputs
  );
  const evaluable = [...read].filter(
    (name) => !unknown.has(name) && Object.hasOwn(definitions, name)
  );
  if (evaluable.length === 0) return verdicts;
  const scoped = nullPrototypeRecord<unknown>();
  for (const name of evaluable) scoped[name] = definitions[name];
  let evaluated: Record<string, boolean>;
  try {
    evaluated = await resolver.evaluateConditions({
      ...context,
      template: { ...context.template, Conditions: scoped } as ResolverContext['template'],
      parameters: bound,
      suppliedParameterTexts: supplied,
      evaluateRefusedConditionSection: true,
    });
  } catch {
    return verdicts;
  }
  const assumed = conditionsAssumedFalse(evaluated);
  for (const name of evaluable) {
    if (Object.hasOwn(evaluated, name) && !assumed.has(name)) verdicts[name] = evaluated[name]!;
  }
  return verdicts;
}
