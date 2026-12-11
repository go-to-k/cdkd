/**
 * Pre-flight rule: a resource must declare every top-level property its
 * schema lists as `required` (issue
 * [#7571](https://github.com/go-to-k/cdkd/issues/7571)).
 *
 * CloudFormation refuses such a template at change-set creation, before any
 * handler runs (`Required property [AuthType] not found`). cdkd forwarded it
 * and the provider filled in a default: an `AWS::Lambda::Url` without
 * `AuthType` became a PUBLIC function URL (and an update removing it flipped
 * an `AWS_IAM` URL to public); an `AWS::IAM::InstanceProfile` without `Roles`
 * detached the role from running instances. The sibling of
 * {@link ./nested-required}, at the same layer for the same reasons: it runs
 * on every deploy, NO_CHANGE resources included, before anything is written.
 *
 * cfn-verdict: top-level-required-types (dated in scripts/cfn-verdicts.ts, #8006)
 *
 * ## Refuse only what CloudFormation refuses
 *
 * - A property is ABSENT when its key is missing, or when its value is
 *   `{ Ref: AWS::NoValue }`, or an `Fn::If` whose branch selected by THIS
 *   deploy's condition values is absent (recursively). Conditions are already
 *   evaluated when pre-flight runs (they pruned the resource set), and
 *   CloudFormation applies its check to the same resolved template.
 * - Every other value is PRESENT: a literal of any kind (`null` and `''`
 *   included — the provider's own value checks own those), any other
 *   intrinsic, and an `Fn::If` naming a condition this deploy has no value
 *   for. Every doubt passes through: a false refusal blocks a valid deploy
 *   with no escape hatch, a missed one reaches the provider as before.
 * - A `Properties` block that is itself an intrinsic is skipped; an ABSENT
 *   `Properties` block lacks every required property.
 * - Custom resources and types the registry snapshot does not hold have no
 *   table entry and are never checked.
 * - A required NAME property cdkd generates itself (a top-level
 *   `FALLBACK_NAME_RULES` entry, go-to-k/cdkd#5095: `AWS::CodeCommit::Repository`
 *   `RepositoryName`, `AWS::IAM::Policy` `PolicyName`, ...) is never missing.
 *   CloudFormation refuses such a template, but cdkd names the resource on both
 *   routes on purpose; refusing it would break deployments that work today
 *   (no-regression over parity, recorded here).
 * - {@link enforcedTopLevelRequired} gates the check per property: a schema's
 *   `required` list is not evidence CloudFormation enforces it (the nested
 *   check measured two types where it did not).
 *
 * ## No override flag, by design
 *
 * The violation is in the TEMPLATE, CloudFormation rejects it too, and the
 * remedy (declare the property) is always available.
 *
 * cfn-verdict: top-level-required-types (dated in scripts/cfn-verdicts.ts, #8006)
 */
import { hasOwnKey } from '../utils/own-keys.js';
import { FALLBACK_NAME_RULES } from './resource-name/fallback-rules.js';
import {
  CFN_REFUSED_TOP_LEVEL_REQUIRED,
  TOP_LEVEL_REQUIRED,
} from './top-level-required.generated.js';

/**
 * Types refused at EXECUTION rather than at the change set (us-east-1,
 * 2026-12-02): an UPDATE change set removing each listed property from a
 * deployed resource was created, but executing it failed in the handler
 * ("Property X cannot be empty.", "Model validation failed (#: required key
 * [X] not found)", a service error) and the stack rolled back: ApiGateway
 * Method, EC2 SecurityGroup + SecurityGroupIngress, IAM AccessKey +
 * UserToGroupAddition, KMS Alias, Lambda EventSourceMapping, Step Functions
 * StateMachine, and (go-to-k/cdkd#7538, 2026-12-03: `Properties validation
 * failed ... required key [InstanceCount] not found`, the task group kept its
 * instance) EMR InstanceGroupConfig, whose other three required keys were not
 * measured: they are create-only and `AddInstanceGroups` requires them, and
 * EMR Cluster (go-to-k/cdkd#7538, 2026-12-03: each of `Instances`,
 * `JobFlowRole`, `Name` and `ServiceRole` removed alone failed `Properties
 * validation failed ... required key [X] not found`, the cluster kept
 * WAITING). cdkd refuses earlier than CloudFormation with the same net
 * outcome: nothing changes. Each is checked for its whole schema list.
 *
 * cfn-verdict: top-level-required-types (dated in scripts/cfn-verdicts.ts, #8006)
 */
export const EXECUTION_ENFORCED_TOP_LEVEL_TYPES: ReadonlySet<string> = new Set([
  'AWS::ApiGateway::Method',
  'AWS::EC2::SecurityGroup',
  'AWS::EC2::SecurityGroupIngress',
  'AWS::EMR::Cluster',
  'AWS::EMR::InstanceGroupConfig',
  'AWS::IAM::AccessKey',
  'AWS::IAM::UserToGroupAddition',
  'AWS::KMS::Alias',
  'AWS::Lambda::EventSourceMapping',
  'AWS::StepFunctions::StateMachine',
]);

/**
 * Types CloudFormation refuses but cdkd deliberately does not check
 * (no-regression over parity), each with its reason. Keys are matched exactly.
 *
 * - `AWS::Lambda::MicrovmImage` lists 13 required properties, and the
 *   `lambda-microvm-image` / `local-start-microvm-from-state` fixtures deploy
 *   through cdkd today without five of them (`AdditionalOsCapabilities`,
 *   `BaseImageVersion`, `EgressNetworkConnectors`, `Hooks`, `Logging`).
 *   The same holds for an UPDATE removing one (go-to-k/cdkd#7538, 2026-12-04:
 *   each of the nine required build properties removed alone failed `Required
 *   property [X] not found` before any build): cdkd rebuilds with the property
 *   omitted. A version is built from what the call sends (a removed
 *   KmsKeyIdentifier was measured to fall back to the AWS owned key), so this
 *   reaches the state a fresh deploy of that template reaches.
 */
export const UNCHECKED_TOP_LEVEL_REQUIRED_TYPES: ReadonlyMap<string, string> = new Map([
  [
    'AWS::Lambda::MicrovmImage',
    'cdkd fixtures deploy it without five required build properties (#7571, #7538)',
  ],
]);

/**
 * The required top-level properties cdkd refuses to see missing for
 * `resourceType`, sorted, or `undefined` when none: the change-set-measured
 * ones, plus the whole schema list of an execution-measured type, minus an
 * unchecked type.
 *
 * The early-validation measurement (go-to-k/cdkd#8082, extending #7571's
 * 88-type run to the whole registry): per type, a CREATE change set of a
 * template declaring it with `Properties: {}` FAILED with
 * `Required property [X] not found` for each X of
 * `CFN_REFUSED_TOP_LEVEL_REQUIRED` (generated from
 * `tests/fixtures/cfn-top-level-required-measured.json`, written by
 * `scripts/measure-top-level-required.ts`). The change set is never executed,
 * so the whole population is measured in one run. Until #8082 the check read
 * only the 154 types with a schema fixture, so every other type, the Cloud
 * Control population included, reached AWS with the property missing: an
 * `AWS::ElasticLoadBalancingV2::ListenerRule` whose `Actions` was removed
 * deployed with exit 0 while AWS kept the old actions.
 *
 * A type whose change set did not name a property is not checked for it: a
 * schema's `required` list is not evidence CloudFormation enforces it (the
 * nested check measured two types where it did not; at the top level
 * #7571 measured, among others, Budgets Budget, CloudFormation Stack, EFS
 * AccessPoint, EMR InstanceFleetConfig, ELBv2 Listener + ListenerCertificate,
 * FSx FileSystem, GameLift GameServerGroup, RDS DBProxy + DBProxyTargetGroup
 * and WAFv2 WebACL passing the change set). A type a registry refresh adds,
 * or whose list a refresh changes, fails
 * `top-level-required-population.test.ts` until it is measured.
 *
 * One known gap from parity, kept on purpose: a template that also
 * declares a type CloudFormation does not validate early has early
 * validation turned off for the WHOLE template (measured 2026-12-11), so
 * CloudFormation accepts such a mixed template up to the handler, which
 * may tolerate the missing property (the ListenerRule handler does). cdkd
 * refuses it regardless, since the property is still required.
 *
 * cfn-verdict: top-level-required-types (dated in scripts/cfn-verdicts.ts, #8006)
 */
export function enforcedTopLevelRequired(resourceType: string): readonly string[] | undefined {
  if (UNCHECKED_TOP_LEVEL_REQUIRED_TYPES.has(resourceType)) return undefined;
  const names = new Set(CFN_REFUSED_TOP_LEVEL_REQUIRED.get(resourceType) ?? []);
  if (EXECUTION_ENFORCED_TOP_LEVEL_TYPES.has(resourceType)) {
    for (const name of TOP_LEVEL_REQUIRED.get(resourceType) ?? []) names.add(name);
  }
  return names.size > 0 ? [...names].sort() : undefined;
}

/** Every type {@link enforcedTopLevelRequired} checks. */
export const CFN_ENFORCED_TOP_LEVEL_TYPES: ReadonlySet<string> = new Set(
  [...CFN_REFUSED_TOP_LEVEL_REQUIRED.keys(), ...EXECUTION_ENFORCED_TOP_LEVEL_TYPES]
    .filter((type) => enforcedTopLevelRequired(type) !== undefined)
    .sort()
);

/** One resource missing one or more required top-level properties. */
export interface TopLevelRequiredViolation {
  readonly resourceType: string;
  /** The required properties the resource does not declare, sorted. */
  readonly missing: readonly string[];
}

/** A single-key object whose key is `Ref` or `Fn::*`. */
function isUnresolvedIntrinsic(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return keys.length === 1 && (keys[0] === 'Ref' || keys[0]!.startsWith('Fn::'));
}

/**
 * True when `value` resolves to nothing on this deploy: `AWS::NoValue`, or an
 * `Fn::If` whose selected branch does. An `Fn::If` on a condition missing
 * from `conditions` is not decided here (PRESENT). Shared with the
 * undeclared-property check (`undeclared-properties.ts`, #7573).
 */
export function resolvesToNoValue(
  value: unknown,
  conditions: Readonly<Record<string, boolean>> | undefined
): boolean {
  if (!isUnresolvedIntrinsic(value)) return false;
  if (hasOwnKey(value, 'Ref')) return value['Ref'] === 'AWS::NoValue';
  if (!hasOwnKey(value, 'Fn::If')) return false;
  const args = value['Fn::If'];
  if (!Array.isArray(args) || args.length !== 3 || typeof args[0] !== 'string') return false;
  const name = args[0];
  if (conditions === undefined || !hasOwnKey(conditions, name)) return false;
  const verdict = conditions[name];
  if (typeof verdict !== 'boolean') return false;
  return resolvesToNoValue(verdict ? args[1] : args[2], conditions);
}

/** True for the top-level name property cdkd generates for `resourceType` (#5095). */
function isGeneratedName(resourceType: string, property: string): boolean {
  const rule = hasOwnKey(FALLBACK_NAME_RULES, resourceType)
    ? FALLBACK_NAME_RULES[resourceType]
    : undefined;
  return rule !== undefined && rule.nestedIn === undefined && rule.nameProperty === property;
}

/**
 * The required top-level properties this resource does not declare, or
 * `undefined` when it declares them all (or is not checked). `required`
 * defaults to {@link enforcedTopLevelRequired}; tests pass their own to reach
 * every shape.
 */
export function findTopLevelRequiredViolation(
  resourceType: string,
  templateProperties: unknown,
  conditions: Readonly<Record<string, boolean>> | undefined,
  required: readonly string[] | undefined = enforcedTopLevelRequired(resourceType)
): TopLevelRequiredViolation | undefined {
  if (!required || required.length === 0) return undefined;
  let bag: Record<string, unknown>;
  if (templateProperties === undefined || templateProperties === null) {
    bag = {};
  } else if (
    typeof templateProperties !== 'object' ||
    Array.isArray(templateProperties) ||
    isUnresolvedIntrinsic(templateProperties)
  ) {
    return undefined;
  } else {
    bag = templateProperties as Record<string, unknown>;
  }
  const missing = required
    .filter((name) => !isGeneratedName(resourceType, name))
    .filter((name) => !hasOwnKey(bag, name) || resolvesToNoValue(bag[name], conditions))
    .sort();
  return missing.length > 0 ? { resourceType, missing } : undefined;
}

/** Render one violation as a per-resource error line. */
export function buildTopLevelRequiredMessage(
  logicalId: string,
  violation: TopLevelRequiredViolation
): string {
  return (
    `  - ${logicalId} (${violation.resourceType}): missing required ` +
    `${violation.missing.length === 1 ? 'property' : 'properties'} ${violation.missing.join(', ')}`
  );
}
