import type { CloudFormationTemplate } from '../../types/resource.js';
import { ConditionSectionRefusalError } from '../../utils/error-handler/refusal-errors.js';
import { displayIdent } from '../../utils/display-safe.js';
import { subTarget } from '../../utils/sub-target.js';
import { markNonRetryable } from '../retryable-errors.js';

/**
 * CloudFormation refuses these anywhere under `Conditions`, used or not.
 * cfn-verdict: condition-section-refusals (dated in scripts/cfn-verdicts.ts, #8006)
 */
const REFUSED_CONDITION_FUNCTIONS = [
  'Fn::If',
  'Fn::GetAZs',
  'Fn::ImportValue',
  'Fn::GetStackOutput',
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function subResourceNames(sub: unknown, isResource: (name: string) => boolean): string[] {
  const body = typeof sub === 'string' ? sub : Array.isArray(sub) ? sub[0] : undefined;
  if (typeof body !== 'string') return [];
  const variables =
    Array.isArray(sub) && isRecord(sub[1]) ? new Set(Object.keys(sub[1])) : undefined;
  const names: string[] = [];
  for (const match of body.matchAll(/\$\{([^}]+)\}/g)) {
    const name = subTarget(match[1]!, variables);
    if (name !== undefined && isResource(name)) names.push(name);
  }
  return names;
}

function getAttResourceName(getAtt: unknown): string | undefined {
  if (Array.isArray(getAtt)) return typeof getAtt[0] === 'string' ? getAtt[0] : undefined;
  if (typeof getAtt !== 'string') return undefined;
  const dot = getAtt.indexOf('.');
  return dot < 0 ? getAtt : getAtt.slice(0, dot);
}

function definitionDefects(
  definition: unknown,
  isResource: (name: string) => boolean,
  isCondition: (name: string) => boolean
): string[] {
  const defects = new Set<string>();
  const pending: unknown[] = [definition];
  while (pending.length > 0) {
    const node = pending.pop();
    if (Array.isArray(node)) {
      // Not a spread: a template list can exceed the engine's argument limit.
      for (const item of node) pending.push(item);
      continue;
    }
    if (!isRecord(node)) continue;
    for (const fn of REFUSED_CONDITION_FUNCTIONS) {
      if (Object.hasOwn(node, fn)) defects.add(`uses ${fn}`);
    }
    const ref = node['Ref'];
    if (Object.hasOwn(node, 'Ref') && typeof ref === 'string' && isResource(ref)) {
      defects.add(`references resource ${displayIdent(ref)}`);
    }
    if (Object.hasOwn(node, 'Fn::GetAtt')) {
      const name = getAttResourceName(node['Fn::GetAtt']);
      if (name !== undefined && isResource(name)) {
        defects.add(`references resource ${displayIdent(name)}`);
      }
    }
    if (Object.hasOwn(node, 'Fn::Sub')) {
      for (const name of subResourceNames(node['Fn::Sub'], isResource)) {
        defects.add(`references resource ${displayIdent(name)}`);
      }
    }
    const condition = node['Condition'];
    if (
      Object.keys(node).length === 1 &&
      typeof condition === 'string' &&
      !isCondition(condition)
    ) {
      defects.add(`references undeclared condition ${displayIdent(condition)}`);
    }
    for (const [key, value] of Object.entries(node)) {
      // A variable map's keys are names, not intrinsics: walk only its values.
      if (key === 'Fn::Sub' && Array.isArray(value)) {
        pending.push(value[0]);
        if (isRecord(value[1])) for (const item of Object.values(value[1])) pending.push(item);
        continue;
      }
      pending.push(value);
    }
  }
  return [...defects];
}

/**
 * The refusal for a `Conditions` section CloudFormation would reject at template validation, or
 * `undefined`. Evaluating such a section instead decides conditions CloudFormation never does.
 */
export function conditionSectionRefusal(
  template: Pick<CloudFormationTemplate, 'Conditions' | 'Resources'>
): ConditionSectionRefusalError | undefined {
  const conditions = template.Conditions;
  if (!isRecord(conditions)) return undefined;
  const resources = isRecord(template.Resources) ? template.Resources : {};
  const isResource = (name: string): boolean => Object.hasOwn(resources, name);
  const isCondition = (name: string): boolean => Object.hasOwn(conditions, name);
  const lines: string[] = [];
  for (const [name, definition] of Object.entries(conditions)) {
    for (const defect of definitionDefects(definition, isResource, isCondition)) {
      lines.push(`condition ${displayIdent(name)} ${defect}`);
    }
  }
  if (lines.length === 0) return undefined;
  // cfn-verdict: condition-section-refusals (dated in scripts/cfn-verdicts.ts, #8006)
  return markNonRetryable(
    new ConditionSectionRefusalError(
      `CloudFormation refuses this template's Conditions section: ${lines.join('; ')}. Build each condition from parameters, pseudo parameters, mappings and declared conditions, combining conditions with Fn::And, Fn::Or and Fn::Not rather than Fn::If.`
    )
  );
}

export function isConditionSectionRefusal(error: unknown): boolean {
  for (let link = error, depth = 0; link instanceof Error && depth < 16; depth++) {
    if (link instanceof ConditionSectionRefusalError) return true;
    link = (link as { cause?: unknown }).cause;
  }
  return false;
}
