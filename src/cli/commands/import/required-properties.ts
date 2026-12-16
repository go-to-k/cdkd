// cfn-verdict: import-required-properties (dated in scripts/cfn-verdicts.ts, #8006)
/**
 * `cdkd import`'s top-level `required` pre-flight (go-to-k/cdkd#7580), the
 * deploy pre-flight's rule (`top-level-required.ts`, #7571) applied to the
 * definitions an import records.
 *
 * CloudFormation's IMPORT change set refuses the same template (measured,
 * us-east-1, 2026-12-02: an `AWS::IAM::InstanceProfile` without `Roles` FAILED
 * with `Required property [Roles] not found`; the same template with `Roles`
 * was created). Without this, the record was written without the property and
 * became the DESIRED side of a later rollback revert, where the provider read
 * the absence as a value: an instance profile's roles were detached.
 *
 * Two passes, so the common case refuses before anything happens:
 *
 * - {@link refuseImportMissingRequired} with NO conditions, before the
 *   dispatch reads AWS: a missing key and `{ Ref: AWS::NoValue }` refuse; an
 *   `Fn::If` is PRESENT there, since nothing has decided its condition yet.
 * - again with the conditions the import's property resolution EVALUATED
 *   (`importConditionVerdictsOf`), before the state write: an `Fn::If` whose
 *   selected branch is `AWS::NoValue` refuses too. Conditions that could not
 *   be evaluated leave every `Fn::If` PRESENT, as the deploy pre-flight does.
 *
 * Only the resources this run records are checked: an out-of-scope row of a
 * selective import is not written, so it is not this import's to refuse. A
 * migration's nested children are checked at the same two points, before the
 * root's state write (`nested-preflight.ts`, go-to-k/cdkd#7592).
 *
 * The same two passes run the deploy pre-flight's undeclared-property rule
 * (`undeclared-properties.ts`, #7573; go-to-k/cdkd#7590): CloudFormation's
 * resource import refuses a key the type does not have, and a recorded one
 * makes the next `cdkd deploy` of the template refuse. Its live `DescribeType`
 * confirmation is included (a call only for a type holding such a key), and
 * `cdkd import`'s `--prefer-sdk-route` decides its route only (go-to-k/cdkd#8468), so no key is exempted. Here an
 * `Fn::If` falls on the lenient side the other way round: an undeclared key
 * behind an `Fn::If` whose condition is not decided (before the dispatch, or
 * a condition the resolution could not evaluate, e.g. one reading a parameter
 * import has no value for) is NOT refused, since a condition selecting
 * `AWS::NoValue` makes the key absent, which CloudFormation accepts.
 */
import type { TemplateResource } from '../../../types/resource.js';
import { hasOwnKey } from '../../../utils/own-keys.js';
import { logicalIdShown } from '../../../provisioning/composite-id.js';
import { validateTopLevelRequiredProperties } from '../../../provisioning/provider-registry/validate.js';
import { validateUndeclaredProperties } from '../../../provisioning/undeclared-properties.js';

/**
 * Refuse, naming each resource, when one lacks a property its type requires
 * or declares one its type does not have. `conditions` is `undefined` on the
 * first pass (nothing evaluated yet) and the evaluated verdicts on the second.
 * `stackShown` (display-safe) prefixes each logical id of a nested child
 * (go-to-k/cdkd#7592); the root's are printed bare.
 */
export async function refuseImportPropertyViolations(
  resources: Iterable<{ logicalId: string; resource: TemplateResource }>,
  conditions: Readonly<Record<string, boolean>> | undefined,
  outcome: string,
  stackShown?: string
): Promise<void> {
  const shown = [...resources]
    // A resource behind a `Condition` the conditions do not decide true may
    // not exist on this template, and `cdkd deploy` checks only the resources
    // its conditions keep (`filterResourcesByCondition`).
    .filter(
      ({ resource }) =>
        typeof resource.Condition !== 'string' || conditions?.[resource.Condition] === true
    )
    .map(({ logicalId, resource }) => ({
      // Displayed only: a template id that is not a plain identifier is
      // described rather than printed (go-to-k/cdkd#4107).
      logicalId:
        stackShown === undefined
          ? logicalIdShown(logicalId)
          : `${stackShown}/${logicalIdShown(logicalId)}`,
      resourceType: resource.Type,
      properties: resource.Properties,
    }));
  validateTopLevelRequiredProperties(shown, conditions, outcome);
  await validateUndeclaredProperties(
    shown.map((r) => ({ ...r, properties: withoutUndecidedKeys(r.properties, conditions) })),
    conditions,
    new Set(),
    undefined,
    outcome
  );
}

/**
 * `properties` minus each key whose value is an `Fn::If` chain reaching a
 * condition `conditions` does not decide: it may select `AWS::NoValue`.
 */
function withoutUndecidedKeys(
  properties: Record<string, unknown> | undefined,
  conditions: Readonly<Record<string, boolean>> | undefined
): Record<string, unknown> | undefined {
  if (
    typeof properties !== 'object' ||
    properties === null ||
    Array.isArray(properties) ||
    // An intrinsic bag is skipped by the rule itself; dropping its `Fn::If`
    // key would expose the sibling keys it discards.
    Object.keys(properties).some((key) => key === 'Ref' || key.startsWith('Fn::'))
  ) {
    return properties;
  }
  return Object.fromEntries(
    Object.entries(properties).filter(([, value]) => !undecidedIf(value, conditions))
  );
}

/** True when `value` is an `Fn::If` whose selected branch depends on an undecided condition. */
function undecidedIf(
  value: unknown,
  conditions: Readonly<Record<string, boolean>> | undefined
): boolean {
  if (typeof value !== 'object' || value === null || !hasOwnKey(value, 'Fn::If')) return false;
  const args = (value as Record<string, unknown>)['Fn::If'];
  if (!Array.isArray(args) || args.length !== 3 || typeof args[0] !== 'string') return false;
  const verdict =
    conditions !== undefined && hasOwnKey(conditions, args[0]) ? conditions[args[0]] : undefined;
  if (typeof verdict !== 'boolean') return true;
  return undecidedIf(verdict ? args[1] : args[2], conditions);
}
