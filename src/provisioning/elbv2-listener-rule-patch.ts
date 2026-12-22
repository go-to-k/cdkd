import { isDeepStrictEqual } from 'node:util';
import type { JsonPatchOp } from './json-patch-generator.js';

const LISTENER_RULE_TYPE = 'AWS::ElasticLoadBalancingV2::ListenerRule';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function sortedStrings(value: unknown): unknown {
  return Array.isArray(value) && value.every((v) => typeof v === 'string')
    ? [...(value as string[])].sort()
    : value;
}

/**
 * Shared by the patch and the drift comparator's spelling fold: AWS reads conditions back in both
 * spellings, the top-level one empty or reordered.
 */
export function echoedConditionConfig(condition: unknown, member = 'Values'): string | undefined {
  if (!isPlainObject(condition) || !Object.prototype.hasOwnProperty.call(condition, member)) {
    return undefined;
  }
  const values = condition[member];
  const isEmpty = Array.isArray(values) && values.length === 0;
  return Object.entries(condition).find(
    ([key, value]) =>
      key.endsWith('Config') &&
      isPlainObject(value) &&
      (isEmpty || isDeepStrictEqual(sortedStrings(value[member]), sortedStrings(values)))
  )?.[0];
}

export const CONDITION_ECHO_MEMBERS: readonly string[] = ['RegexValues', 'Values'];

function withoutEchoedValues(condition: unknown): unknown {
  if (!isPlainObject(condition)) return condition;
  let out: Record<string, unknown> = condition;
  for (const member of CONDITION_ECHO_MEMBERS) {
    if (echoedConditionConfig(out, member) === undefined) continue;
    const { [member]: _echo, ...rest } = out;
    out = rest;
  }
  return out;
}

/** ModifyRule refuses top-level Values/RegexValues beside a *Config, and a read-back carries both. */
export function conditionsToSend(value: unknown): unknown {
  return Array.isArray(value) ? value.map(withoutEchoedValues) : value;
}

/**
 * Cloud Control patches the read model, which spells conditions twice and ModifyRule refuses, so
 * any non-empty patch must also send /Conditions in one spelling.
 */
export function withListenerRuleConditionOps(
  resourceType: string,
  patch: JsonPatchOp[],
  desired: Record<string, unknown>
): JsonPatchOp[] {
  if (resourceType !== LISTENER_RULE_TYPE || patch.length === 0) return patch;
  const existing = patch.findIndex((op) => op.path === '/Conditions');
  if (existing !== -1) {
    const op = patch[existing]!;
    if (op.op !== 'add' && op.op !== 'replace') return patch;
    return patch.map((o, i) => (i === existing ? { ...o, value: conditionsToSend(o.value) } : o));
  }
  if (!Array.isArray(desired['Conditions'])) return patch;
  return [
    ...patch,
    { op: 'add', path: '/Conditions', value: conditionsToSend(desired['Conditions']) },
  ];
}
