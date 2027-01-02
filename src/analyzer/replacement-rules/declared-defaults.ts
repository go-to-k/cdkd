import { isDeepStrictEqual } from 'node:util';
import { coerceCfnBoolean } from '../../provisioning/config-shape.js';
import { withoutRefusedEmptyLists } from '../../provisioning/refused-empty-lists.js';
import type { ReplacementSiblings } from './types.js';

export interface DeclaredDefault {
  /** What AWS uses when the property is not declared. */
  readonly value: string | boolean;
  readonly refs: readonly number[];
  readonly evidence: string;
  /** Folds spellings of one value; must return its input whenever it cannot tell. */
  readonly spelling?: (value: unknown, siblings: ReplacementSiblings | undefined) => unknown;
}

const RULE_ARN = /^arn:([^:]+):events:([^:]+):([^:]+):rule\//;
const BUS_ARN = /^arn:([^:]+):events:([^:]+):([^:]+):event-bus\/(.+)$/;

/** Only the rule's own account and region: another account's bus of the same name is another bus. */
function busName(value: unknown, siblings: ReplacementSiblings | undefined): unknown {
  if (typeof value !== 'string') return value;
  const rule = RULE_ARN.exec(siblings?.physicalId ?? '');
  const bus = BUS_ARN.exec(value);
  if (rule === null || bus === null) return value;
  return isDeepStrictEqual(rule.slice(1, 4), bus.slice(1, 4)) ? bus[4] : value;
}

const boolean = (value: unknown): unknown => coerceCfnBoolean(value) ?? value;

/**
 * Create-time properties whose declaration with the AWS default changes nothing on AWS, keyed
 * `Type#Property`. A property CloudFormation replaces for does not belong here unless its
 * replacement fails. A read must report another live value even when the template declares none.
 */
export const DECLARED_DEFAULTS: ReadonlyMap<string, DeclaredDefault> = new Map<
  string,
  DeclaredDefault
>([
  [
    'AWS::Events::Rule#EventBusName',
    {
      value: 'default',
      refs: [9339],
      evidence:
        'CloudFormation kept the rule when `default` was added or removed, and when a bus name became its ARN',
      spelling: busName,
    },
  ],
  [
    'AWS::AppSync::GraphQLApi#ApiType',
    { value: 'GRAPHQL', refs: [9339], evidence: 'CloudFormation kept the API' },
  ],
  [
    'AWS::AppSync::GraphQLApi#Visibility',
    { value: 'GLOBAL', refs: [9339], evidence: 'CloudFormation kept the API' },
  ],
  [
    'AWS::AppConfig::ConfigurationProfile#Type',
    { value: 'AWS.Freeform', refs: [9339], evidence: 'CloudFormation kept the profile' },
  ],
  [
    'AWS::EC2::NetworkAclEntry#Egress',
    {
      value: false,
      refs: [9339],
      evidence:
        'CloudFormation replaces the entry, and its cleanup deletes the new one too, because both have the same key',
      spelling: boolean,
    },
  ],
  [
    'AWS::IAM::ManagedPolicy#Path',
    { value: '/', refs: [9339], evidence: 'CloudFormation keeps the policy ARN when it is added' },
  ],
  [
    'AWS::RDS::DBProxyEndpoint#TargetRole',
    {
      value: 'READ_WRITE',
      refs: [9339],
      evidence: 'the documented default; CloudFormation unmeasured (needs a database proxy)',
    },
  ],
]);

/** Create sends nothing for either side. CloudFormation kept a cache when `SnapshotArns: []` went. */
function bothSentAsOmitted(type: string, key: string, a: unknown, b: unknown): boolean {
  const sent = (value: unknown): unknown =>
    withoutRefusedEmptyLists(type, { [key]: value }, 'create')[key];
  return isDeepStrictEqual(sent(a), sent(b));
}

/**
 * Whether two different texts of a property name the value AWS already holds. False for two equal
 * ones: that is the probe of a moved reference or of two masked values.
 */
export function namesSameCreateTimeValue(
  resourceType: string,
  key: string,
  oldValue: unknown,
  newValue: unknown,
  siblings?: ReplacementSiblings
): boolean {
  if (isDeepStrictEqual(oldValue, newValue)) return false;
  if (bothSentAsOmitted(resourceType, key, oldValue, newValue)) return true;
  const row = DECLARED_DEFAULTS.get(`${resourceType}#${key}`);
  if (row === undefined) return false;
  const fold = (value: unknown): unknown =>
    value === undefined ? row.value : row.spelling ? row.spelling(value, siblings) : value;
  if (!isDeepStrictEqual(fold(oldValue), fold(newValue))) return false;
  if (oldValue !== undefined && newValue !== undefined) return true;
  // The default is an assumption where a side declares nothing; AWS may hold another value.
  const observed = siblings?.observed?.[key];
  return observed === undefined || isDeepStrictEqual(fold(observed), row.value);
}
