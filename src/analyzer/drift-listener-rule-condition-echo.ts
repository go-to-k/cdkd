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
 * - a top-level `Values` / `RegexValues` the config does not hold, on a
 *   field the ELBv2 API takes it for ({@link LEGACY_VALUES_CONFIG}:
 *   `host-header`, `path-pattern`), moves into that config, which AWS treats
 *   as the same condition.
 *
 * Anything else is left as it is, so a top-level value that differs from
 * every config (the config holding that member already), a changed pattern,
 * or a top-level value on another field stays compared. Without the fold, a comparison of the template against a
 * read (a deploy's settle proof, `unsettledAfterUpdate`; `cdkd drift`; the
 * `--revert` check) never matched an untouched rule, so a failed rule update
 * left `Conditions` unsettled forever. Synchronous and offline; pure,
 * returning `bag` itself when nothing changes.
 */
import {
  CONDITION_ECHO_MEMBERS,
  conditionsToSend,
} from '../provisioning/elbv2-listener-rule-patch.js';
import { hasPlainPrototype } from '../utils/own-keys.js';

const LISTENER_RULE_TYPE = 'AWS::ElasticLoadBalancingV2::ListenerRule';

export { CONDITION_ECHO_MEMBERS };

/**
 * The config a top-level `Values` / `RegexValues` means, per condition
 * `Field`: the ELBv2 API accepts the legacy `Values` only for these two
 * fields (`RuleCondition.Values`: "Specify only when Field is host-header or
 * path-pattern"), and both configs hold `RegexValues` too. `http-header`'s
 * top-level `RegexValues` is not moved: its config also names the header.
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
  // The echo drop is the update patch's own (`conditionsToSend`).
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

/** A plain object (a non-plain one, a `Date`, is left by identity, #3121). */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' && value !== null && !Array.isArray(value) && hasPlainPrototype(value)
  );
}
