/**
 * go-to-k/cdkd#8827: an `AWS::ElasticLoadBalancingV2::ListenerRule` condition
 * is read back by AWS in two spellings at once: the legacy top-level `Values`
 * beside the `*Config` member (`PathPatternConfig`, `HostHeaderConfig`, ...),
 * the `Values` either empty or holding the config's `Values` in any order
 * (`echoedConditionConfig`, the predicate the Cloud Control update patch uses
 * too, #6663). A template declares one spelling; a baseline `--accept`
 * persisted may hold either.
 *
 * Every condition on BOTH comparison sides is rewritten to one canonical
 * spelling, the `*Config` form, decided by the condition alone, never by the
 * template or by which side it is on:
 *
 * - a top-level member ({@link CONDITION_ECHO_MEMBERS}) echoing a config's
 *   (empty, or the same values in any order) leaves the condition;
 * - a legacy `Values` with no config beside it, on a field the ELBv2 API
 *   accepts it for ({@link LEGACY_VALUES_CONFIG}: `host-header`,
 *   `path-pattern`), moves into that config, which AWS treats as the same
 *   condition.
 *
 * Anything else is left as it is, so a top-level value that differs from
 * every config, a changed pattern, or a legacy `Values` on another field
 * stays compared. Without the fold, a comparison of the template against a
 * read (a deploy's settle proof, `unsettledAfterUpdate`; `cdkd drift`; the
 * `--revert` check) never matched an untouched rule, so a failed rule update
 * left `Conditions` unsettled forever. Synchronous and offline; pure,
 * returning `bag` itself when nothing changes.
 */
import { echoedConditionConfig } from '../provisioning/elbv2-listener-rule-patch.js';
import { hasPlainPrototype } from '../utils/own-keys.js';

const LISTENER_RULE_TYPE = 'AWS::ElasticLoadBalancingV2::ListenerRule';

/**
 * The condition members the registry schema spells both at the top level and
 * inside a `*Config` member; `drift-listener-rule-condition-echo-population-8827.test.ts`
 * derives the set from the registry capture and fails when it changes.
 */
export const CONDITION_ECHO_MEMBERS: readonly string[] = ['RegexValues', 'Values'];

/**
 * The config a legacy top-level `Values` means, per condition `Field`: the
 * ELBv2 API accepts the legacy `Values` only for these two fields
 * (`RuleCondition.Values`: "Specify only when Field is host-header or
 * path-pattern").
 */
export const LEGACY_VALUES_CONFIG: Readonly<Record<string, string>> = {
  'host-header': 'HostHeaderConfig',
  'path-pattern': 'PathPatternConfig',
};

/**
 * `bag` with each listener-rule condition in its canonical spelling (see the
 * module header). Any other type returns `bag` itself.
 */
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

/** One condition in the `*Config` spelling, or itself when it has no other. */
function canonicalCondition(condition: unknown): unknown {
  if (!isPlainObject(condition)) return condition;
  let out: Record<string, unknown> = condition;
  for (const member of CONDITION_ECHO_MEMBERS) {
    if (echoedConditionConfig(out, member) === undefined) continue;
    const { [member]: _echo, ...rest } = out;
    out = rest;
  }
  const field = out['Field'];
  const config = typeof field === 'string' ? LEGACY_VALUES_CONFIG[field] : undefined;
  const values = out['Values'];
  if (
    config !== undefined &&
    !Object.hasOwn(out, config) &&
    Array.isArray(values) &&
    values.length > 0 &&
    values.every((v) => typeof v === 'string')
  ) {
    const { Values: _legacy, ...rest } = out;
    out = { ...rest, [config]: { Values: values } };
  }
  return out;
}

/** A plain object (a non-plain one, a `Date`, is left by identity, #3121). */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' && value !== null && !Array.isArray(value) && hasPlainPrototype(value)
  );
}
