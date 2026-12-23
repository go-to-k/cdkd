/**
 * Refuse only what CloudFormation refuses: there is no override, so every doubt passes through.
 * cfn-verdict: top-level-required-types (dated in scripts/cfn-verdicts.ts, #8006)
 * cfn-verdict: top-level-required-types (dated in scripts/cfn-verdicts.ts, #8006)
 */
import { hasOwnKey } from '../utils/own-keys.js';
import { FALLBACK_NAME_RULES } from './resource-name/fallback-rules.js';
import {
  CFN_REFUSED_TOP_LEVEL_REQUIRED,
  TOP_LEVEL_REQUIRED,
} from './top-level-required.generated.js';

/**
 * CloudFormation refuses these only at execution (the change set is created), not at change-set
 * creation.
 * cfn-verdict: top-level-required-types (dated in scripts/cfn-verdicts.ts, #8006)
 */
export const EXECUTION_ENFORCED_TOP_LEVEL_TYPES: ReadonlySet<string> = new Set([
  'AWS::ApiGateway::Method',
  'AWS::EC2::SecurityGroup',
  'AWS::EC2::SecurityGroupIngress',
  'AWS::EMR::Cluster',
  'AWS::EMR::InstanceGroupConfig',
  'AWS::GameLift::GameServerGroup',
  'AWS::IAM::AccessKey',
  'AWS::IAM::UserToGroupAddition',
  'AWS::KMS::Alias',
  'AWS::Lambda::EventSourceMapping',
  'AWS::StepFunctions::StateMachine',
]);

/**
 * CloudFormation refuses these too; unchecked on purpose so templates that deploy through cdkd
 * today keep working.
 */
export const UNCHECKED_TOP_LEVEL_REQUIRED_TYPES: ReadonlyMap<string, string> = new Map([
  [
    'AWS::Lambda::MicrovmImage',
    'cdkd fixtures deploy it without five required build properties (#7571, #7538)',
  ],
]);

/**
 * A schema's `required` list is not proof CloudFormation enforces it: check only measured types.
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

export const CFN_ENFORCED_TOP_LEVEL_TYPES: ReadonlySet<string> = new Set(
  [...CFN_REFUSED_TOP_LEVEL_REQUIRED.keys(), ...EXECUTION_ENFORCED_TOP_LEVEL_TYPES]
    .filter((type) => enforcedTopLevelRequired(type) !== undefined)
    .sort()
);

export interface TopLevelRequiredViolation {
  readonly resourceType: string;
  readonly missing: readonly string[];
}

function isUnresolvedIntrinsic(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return keys.length === 1 && (keys[0] === 'Ref' || keys[0]!.startsWith('Fn::'));
}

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

function isGeneratedName(resourceType: string, property: string): boolean {
  const rule = hasOwnKey(FALLBACK_NAME_RULES, resourceType)
    ? FALLBACK_NAME_RULES[resourceType]
    : undefined;
  return rule !== undefined && rule.nestedIn === undefined && rule.nameProperty === property;
}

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

export function buildTopLevelRequiredMessage(
  logicalId: string,
  violation: TopLevelRequiredViolation
): string {
  return (
    `  - ${logicalId} (${violation.resourceType}): missing required ` +
    `${violation.missing.length === 1 ? 'property' : 'properties'} ${violation.missing.join(', ')}`
  );
}
