/**
 * AWS reads a rule condition back as both legacy `Values` and `*Config`; canonicalize both sides
 * by the condition alone.
 */
import {
  CONDITION_ECHO_MEMBERS,
  conditionsToSend,
} from '../provisioning/elbv2-listener-rule-patch.js';
import { hasPlainPrototype } from '../utils/own-keys.js';

const LISTENER_RULE_TYPE = 'AWS::ElasticLoadBalancingV2::ListenerRule';

export { CONDITION_ECHO_MEMBERS };

/** ELBv2 accepts legacy `Values` only for these two fields. */
export const LEGACY_VALUES_CONFIG: Readonly<Record<string, string>> = {
  'host-header': 'HostHeaderConfig',
  'path-pattern': 'PathPatternConfig',
};

export function canonicalizeListenerRuleConditions(
  bag: Record<string, unknown>,
  resourceType: string
): Record<string, unknown> {
  if (resourceType !== LISTENER_RULE_TYPE) return bag;
  const conditions = bag['Conditions'];
  if (!Array.isArray(conditions)) return bag;
  let changed = false;
  const next = conditions.map((condition: unknown) => {
    const canonical = canonicalCondition(condition);
    if (canonical !== condition) changed = true;
    return canonical;
  });
  return changed ? { ...bag, Conditions: next } : bag;
}

function canonicalCondition(condition: unknown): unknown {
  const dropped = (conditionsToSend([condition]) as unknown[])[0];
  if (!isPlainObject(dropped)) return dropped;
  let out: Record<string, unknown> = dropped;
  const field = out['Field'];
  const config = typeof field === 'string' ? LEGACY_VALUES_CONFIG[field] : undefined;
  if (config === undefined) return out;
  for (const member of CONDITION_ECHO_MEMBERS) {
    const values = out[member];
    const held = out[config];
    if (
      !Array.isArray(values) ||
      values.length === 0 ||
      !values.every((v) => typeof v === 'string') ||
      (held !== undefined && (!isPlainObject(held) || Object.hasOwn(held, member)))
    ) {
      continue;
    }
    const { [member]: _legacy, ...rest } = out;
    out = { ...rest, [config]: { ...(isPlainObject(held) ? held : {}), [member]: values } };
  }
  return out;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' && value !== null && !Array.isArray(value) && hasPlainPrototype(value)
  );
}
