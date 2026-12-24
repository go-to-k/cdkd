import type { ReadCurrentStateContext } from '../types/resource.js';
import { hasOwnKey } from '../utils/own-keys.js';
import { isRedactedRecordedValue } from './redacted-delete-address.js';
import { SG_RULE_TYPE, sgRuleOwnershipIdentity } from './sg-sibling-rules.js';

const SG_TYPE = 'AWS::EC2::SecurityGroup';
const INGRESS_KEY = 'SecurityGroupIngress';

/** EMR adds its own rules to the groups a cluster names here. */
const EMR_WRITTEN_GROUPS = [
  'EmrManagedMasterSecurityGroup',
  'EmrManagedSlaveSecurityGroup',
  'ServiceAccessSecurityGroup',
] as const;

type Sibling = NonNullable<ReadCurrentStateContext['siblings']>[string];

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Whether a recorded value is, or may be, `name`. */
const mayName = (value: unknown, name: unknown): boolean =>
  value != null &&
  (typeof value !== 'string' ||
    isRedactedRecordedValue(value) ||
    typeof name !== 'string' ||
    value === name);

function hidesItsRule(props: unknown, groupId: string, groupName: unknown): boolean {
  if (!isPlainRecord(props)) return true;
  if (props['GroupId'] !== groupId) {
    // Rules are matched to their group by id, so one that names it otherwise looks foreign.
    return props['GroupId'] == null
      ? props['GroupName'] == null || mayName(props['GroupName'], groupName)
      : mayName(props['GroupId'], groupId);
  }
  // AWS reads the peer back by id.
  if (props['SourceSecurityGroupName'] != null && props['SourceSecurityGroupId'] == null) {
    return true;
  }
  // The comparison itself leaves out what may be a redacted rule's; no other unreadable one.
  return sgRuleOwnershipIdentity(props, 'ingress') === undefined && !isRedactedRecordedValue(props);
}

function mayHoldEmrRules(props: unknown, groupId: string): boolean {
  const instances = isPlainRecord(props) ? props['Instances'] : undefined;
  if (!isPlainRecord(instances)) return true;
  return EMR_WRITTEN_GROUPS.some((key) => mayName(instances[key], groupId));
}

/**
 * Whether every ingress rule another resource writes on this group can be told from one added
 * outside cdkd. Drift and the baseline a deploy or rollback stores must both ask this, or the next
 * deploy records the rule drift reported.
 */
export function undeclaredIngressIsAttributable(
  group: { physicalId: string | undefined; groupName: unknown },
  context: ReadCurrentStateContext | undefined
): boolean {
  const { physicalId, groupName } = group;
  if (context?.siblings === undefined || !physicalId) return false;
  return Object.values(context.siblings).every(({ resourceType, properties }: Sibling) => {
    if (resourceType === SG_RULE_TYPE.ingress) {
      return !hidesItsRule(properties, physicalId, groupName);
    }
    return resourceType !== 'AWS::EMR::Cluster' || !mayHoldEmrRules(properties, physicalId);
  });
}

/** Compared although recorded empty: AWS never adds an ingress rule to a group by itself. */
export function undeclaredIngressComparedKeys(
  resourceType: string,
  physicalId: string | undefined,
  properties: Record<string, unknown> | undefined,
  aws: Record<string, unknown>,
  context: ReadCurrentStateContext | undefined
): readonly string[] {
  if (resourceType !== SG_TYPE || hasOwnKey(properties ?? {}, INGRESS_KEY)) return [];
  const group = { physicalId, groupName: aws['GroupName'] };
  return undeclaredIngressIsAttributable(group, context) ? [INGRESS_KEY] : [];
}
