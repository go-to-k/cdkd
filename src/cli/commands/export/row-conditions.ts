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

function withConditionsTheyRead(
  definitions: Record<string, unknown>,
  seeds: Iterable<string>
): Set<string> {
  const names = new Set(seeds);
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

/** The conditions a nested row's `Parameters` reads, with every condition those read in turn. */
export function conditionsReadByRow(
  template: Record<string, unknown>,
  logicalId: string
): Set<string> {
  const names = new Set<string>();
  collectIfConditions(rowParametersBlock(template, logicalId), names, 0);
  return withConditionsTheyRead(plainRecord(template['Conditions']) ?? {}, names);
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

/** Leaves out every condition whose deploy-time verdict export cannot know; never guesses false. */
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
    // The deploy compared what a masked or `{{resolve:...}}` value stands for.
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
  const evaluate = async (names: Iterable<string>): Promise<Record<string, boolean>> => {
    const scoped = nullPrototypeRecord<unknown>();
    for (const name of names)
      if (Object.hasOwn(definitions, name)) scoped[name] = definitions[name];
    const evaluated = await resolver.evaluateConditions({
      ...context,
      template: { ...context.template, Conditions: scoped } as ResolverContext['template'],
      parameters: bound,
      suppliedParameterTexts: supplied,
      evaluateRefusedConditionSection: true,
    });
    const assumed = conditionsAssumedFalse(evaluated);
    const known = nullPrototypeRecord<boolean>();
    for (const [name, verdict] of Object.entries(evaluated)) {
      if (!assumed.has(name)) known[name] = verdict;
    }
    return known;
  };
  if (evaluable.length === 0) return verdicts;
  let known: Record<string, boolean> | undefined;
  try {
    known = await evaluate(evaluable);
  } catch {
    known = undefined;
  }
  for (const name of evaluable) {
    if (known === undefined) {
      // One refused condition must not hide the verdicts of the others.
      try {
        const alone = await evaluate(withConditionsTheyRead(definitions, [name]));
        if (Object.hasOwn(alone, name)) verdicts[name] = alone[name]!;
      } catch {
        continue;
      }
    } else if (Object.hasOwn(known, name)) {
      verdicts[name] = known[name]!;
    }
  }
  return verdicts;
}
