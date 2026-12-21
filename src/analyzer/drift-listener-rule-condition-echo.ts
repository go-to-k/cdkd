/**
 * go-to-k/cdkd#8827: an `AWS::ElasticLoadBalancingV2::ListenerRule` condition
 * is read back by AWS in two spellings at once: the legacy top-level `Values`
 * beside the `*Config` member (`PathPatternConfig`, `HostHeaderConfig`, ...),
 * the `Values` either empty or holding the config's `Values` in any order
 * (`echoedConditionConfig`, the predicate the Cloud Control update patch uses
 * too, #6663). The template declares one spelling. The other is not
 * configuration: it leaves the condition on both comparison sides, and the
 * declared spelling alone decides, so a condition changed out of band is still
 * drift.
 *
 * Without it, a comparison of the template against a read (a deploy's settle
 * proof after an update, `unsettledAfterUpdate`, and `cdkd drift` on an
 * unsettled key) never matched an untouched rule, so a failed rule update left
 * `Conditions` unsettled forever.
 *
 * The same holds for every member the schema spells both ways
 * ({@link CONDITION_ECHO_MEMBERS}: `RegexValues` too).
 *
 * Decided per LIST, as `drift-zone-id-siblings.ts` decides a zone spelling
 * (#8711): the elements of a list cannot be paired before the comparator's
 * sort, so a spelling any declared condition uses stays compared in every
 * element. An empty echoed `Values` leaves unless a declared condition holds
 * an empty one itself. When nothing is declared (a comparison of two reads)
 * the top-level spelling goes. A config holding more than the echoed member
 * (a `RegexValues` beside `Values`) is never dropped. Synchronous and offline; pure, returning
 * `bag` itself when nothing changes.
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
 * `bag` with each listener-rule condition's undeclared spelling removed (see
 * the module header), for each of {@link CONDITION_ECHO_MEMBERS}. `declared`
 * is the template's properties; any other type returns `bag` itself.
 */
export function stripListenerRuleConditionEcho(
  bag: Record<string, unknown>,
  resourceType: string,
  declared: unknown
): Record<string, unknown> {
  if (resourceType !== LISTENER_RULE_TYPE) return bag;
  const conditions = bag['Conditions'];
  if (!Array.isArray(conditions)) return bag;
  const declaredConditions =
    isPlainObject(declared) && Array.isArray(declared['Conditions'])
      ? (declared['Conditions'] as unknown[]).filter(isPlainObject)
      : [];
  const declares = (member: string): boolean => declaredConditions.some((c) => holds(c, member));
  let out = conditions;
  for (const member of CONDITION_ECHO_MEMBERS) {
    const declaresEmpty = declaredConditions.some(
      (c) => Array.isArray(c[member]) && c[member].length === 0
    );
    let changed = false;
    const next = out.map((condition: unknown) => {
      const config = echoedConditionConfig(condition, member);
      if (config === undefined || !isPlainObject(condition)) return condition;
      const value = condition[member];
      const emptyEcho = Array.isArray(value) && value.length === 0;
      let drop: string | undefined;
      if (emptyEcho ? !declaresEmpty : !declares(member)) drop = member;
      else if (!declares(config) && holdsOnly(condition[config], member)) drop = config;
      if (drop === undefined) return condition;
      changed = true;
      const stripped = { ...condition };
      delete stripped[drop];
      return stripped;
    });
    if (changed) out = next;
  }
  return out === conditions ? bag : { ...bag, Conditions: out };
}

/** Whether `config` holds no defined member but `member`. */
function holdsOnly(config: unknown, member: string): boolean {
  return (
    isPlainObject(config) &&
    Object.keys(config).every((k) => k === member || config[k] === undefined || config[k] === null)
  );
}

function holds(object: Record<string, unknown>, member: string): boolean {
  return Object.hasOwn(object, member) && object[member] !== undefined && object[member] !== null;
}

/** A plain object (a non-plain one, a `Date`, is left by identity, #3121). */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' && value !== null && !Array.isArray(value) && hasPlainPrototype(value)
  );
}
