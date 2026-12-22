import { cdkdRemedy, proseQuoted } from '../utils/pasteable-command.js';
import { canonicalizeIpv6Cidr } from '../utils/ipv6-cidr.js';
import { safeMsg } from '../utils/display-safe.js';
import { scalarText } from './comparable-scalars.js';
import { isRedactedRecordedValue } from './redacted-delete-address.js';
import { otherSurvivingRecordsOfType } from './surviving-holders.js';

type Bag = Readonly<Record<string, unknown>>;
type Match = 'same' | 'other' | 'unreadable';

export interface InlineParentRule {
  readonly parent: string;
  readonly key: string;
  /** The child property naming the parent; the first one set wins. */
  readonly parentRefs: readonly string[];
  readonly parentIds: (physicalId: string) => readonly string[];
  /** `dropped`: the parent stopped declaring `member`, instead of declaring it. */
  readonly match: (child: Bag, member: unknown, dropped: boolean) => Match;
  /** What AWS allows once: a re-create of the child under the same key needs the old one gone. */
  readonly occupies: readonly string[];
}

const isBag = (value: unknown): value is Bag =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isUnset = (value: unknown): boolean => value === undefined || value === null || value === '';

function matchValue(a: unknown, b: unknown, spelling = (v: unknown): unknown => v): Match {
  if (isUnset(a) || isUnset(b)) return 'other';
  if (isRedactedRecordedValue(a) || isRedactedRecordedValue(b)) return 'unreadable';
  return spelling(scalarText(a)) === spelling(scalarText(b)) ? 'same' : 'other';
}

function matchAny(list: unknown, one: (entry: Bag) => Match): Match {
  if (!Array.isArray(list)) return 'other';
  const verdicts = list.filter(isBag).map(one);
  if (verdicts.includes('same')) return 'same';
  return verdicts.includes('unreadable') ? 'unreadable' : 'other';
}

/** `dropped`: an unset value on either side leaves open which object the parent dropped. */
function matchSlot(
  child: unknown,
  member: unknown,
  dropped: boolean,
  spelling?: (v: unknown) => unknown
): Match {
  if (dropped && (isUnset(child) || isUnset(member))) return 'unreadable';
  return matchValue(child, member, spelling);
}

/** An association by network interface does not say which instance the interface is on. */
function matchAddress(child: Bag, member: unknown, dropped: boolean): Match {
  if (isUnset(member) && !dropped) return 'other';
  const verdict = isUnset(child['InstanceId'])
    ? 'unreadable'
    : matchSlot(child['InstanceId'], member, dropped);
  return verdict === 'same' && !isUnset(child['NetworkInterfaceId']) ? 'unreadable' : verdict;
}

const ipv6Spelling = (value: unknown): unknown =>
  typeof value === 'string' ? (canonicalizeIpv6Cidr(value) ?? value) : value;

const wholeId = (physicalId: string): readonly string[] => [physicalId];

/** Child types whose object a property of their parent can hold in the child's place. */
export const INLINE_PARENT_RULES: Readonly<Record<string, InlineParentRule>> = {
  'AWS::SNS::Subscription': {
    parent: 'AWS::SNS::Topic',
    key: 'Subscription',
    parentRefs: ['TopicArn'],
    parentIds: wholeId,
    match: (child, member, dropped) =>
      matchAny(dropped ? [member] : member, (entry) => {
        const protocol = matchValue(child['Protocol'], entry['Protocol']);
        const endpoint = matchValue(child['Endpoint'], entry['Endpoint']);
        if (protocol === 'other' || endpoint === 'other') return 'other';
        return protocol === 'same' && endpoint === 'same' ? 'same' : 'unreadable';
      }),
    occupies: ['TopicArn', 'Protocol', 'Endpoint'],
  },
  'AWS::EC2::EIPAssociation': {
    parent: 'AWS::EC2::EIP',
    key: 'InstanceId',
    parentRefs: ['AllocationId', 'EIP'],
    parentIds: (physicalId) => physicalId.split('|'),
    match: matchAddress,
    occupies: ['AllocationId', 'EIP'],
  },
  'AWS::EC2::SubnetCidrBlock': {
    parent: 'AWS::EC2::Subnet',
    key: 'Ipv6CidrBlock',
    parentRefs: ['SubnetId'],
    parentIds: wholeId,
    // A subnet has one block, so a declared one stands for a child that names none.
    match: (child, member, dropped) =>
      !dropped && !isUnset(member) && isUnset(child['Ipv6CidrBlock'])
        ? 'same'
        : matchSlot(child['Ipv6CidrBlock'], member, dropped, ipv6Spelling),
    occupies: ['SubnetId'],
  },
  // Device is not compared: an instance holds a volume once, whatever the device name.
  'AWS::EC2::VolumeAttachment': {
    parent: 'AWS::EC2::Instance',
    key: 'Volumes',
    parentRefs: ['InstanceId'],
    parentIds: wholeId,
    match: (child, member, dropped) =>
      matchAny(dropped ? [member] : member, (entry) =>
        matchValue(child['VolumeId'], entry['VolumeId'])
      ),
    occupies: ['VolumeId'],
  },
};

function ruleOf(childType: string): InlineParentRule | undefined {
  return Object.hasOwn(INLINE_PARENT_RULES, childType) ? INLINE_PARENT_RULES[childType] : undefined;
}

function namesParent(rule: InlineParentRule, child: Bag, parentPhysicalId: unknown): boolean {
  const ref = rule.parentRefs.map((key) => child[key]).find((value) => !isUnset(value));
  if (typeof ref !== 'string' || typeof parentPhysicalId !== 'string') return false;
  return !isRedactedRecordedValue(ref) && rule.parentIds(parentPhysicalId).includes(ref);
}

export type InlineParentHold =
  | { readonly kind: 'none' }
  | { readonly kind: 'held' | 'unreadable'; readonly holder: string };

/** Whether a record that outlives this delete holds the child's object in its parent property. */
export function inlineParentHold(
  childType: string,
  logicalId: string,
  properties: Bag | undefined,
  recreatedAs?: Bag
): InlineParentHold {
  const rule = ruleOf(childType);
  if (rule === undefined || properties === undefined) return { kind: 'none' };
  if (
    recreatedAs !== undefined &&
    rule.occupies.every((key) => scalarText(recreatedAs[key]) === scalarText(properties[key]))
  ) {
    return { kind: 'none' };
  }
  let unreadable: string | undefined;
  for (const [holder, record] of otherSurvivingRecordsOfType(rule.parent, logicalId)) {
    if (!namesParent(rule, properties, record.physicalId)) continue;
    const verdict = rule.match(properties, record.properties?.[rule.key], false);
    if (verdict === 'same') return { kind: 'held', holder };
    if (verdict === 'unreadable') unreadable ??= holder;
  }
  return unreadable === undefined ? { kind: 'none' } : { kind: 'unreadable', holder: unreadable };
}

/** Logs logical ids only: an endpoint can be a secret. */
export function leftToInlineParent(
  childType: string,
  logicalId: string,
  properties: Bag | undefined,
  recreatedAs: Bag | undefined,
  logger: { info(message: string): void; warn(message: string): void }
): boolean {
  const hold = inlineParentHold(childType, logicalId, properties, recreatedAs);
  if (hold.kind === 'none') return false;
  const { parent, key } = INLINE_PARENT_RULES[childType]!;
  if (hold.kind === 'held') {
    logger.info(
      safeMsg`  ${logicalId}: ${hold.holder} of this stack holds the same object in its ${key}, so it was left in place`
    );
    return true;
  }
  logger.warn(
    safeMsg`${logicalId} (${childType}) is deleted although cdkd could not tell whether ${hold.holder} (${parent}) holds the same object in its ${key}. If it does, run ${proseQuoted(cdkdRemedy('cdkd drift'))} to see it missing and add it back.`
  );
  return false;
}

/** For a delete that is followed by a create of the same logical id. */
export function recreatedAsContext(childType: string, properties: Bag): { recreatedAs?: Bag } {
  return ruleOf(childType) === undefined ? {} : { recreatedAs: properties };
}

export interface InlineChildHold {
  readonly kind: 'held' | 'unreadable';
  readonly holder: string;
  /** The live association or interface ids that prove an unreadable child holds the object. */
  readonly evidence: readonly string[];
}

/**
 * The surviving child record that holds, or may hold, what a parent update drops: `member` is the
 * dropped value or list entry. A rolled-back move into the parent still has that record.
 */
export function inlineChildHold(
  childType: string,
  parentLogicalId: string,
  parentPhysicalId: string,
  member: unknown
): InlineChildHold | undefined {
  const rule = ruleOf(childType);
  if (rule === undefined) return undefined;
  let unreadable: InlineChildHold | undefined;
  for (const [holder, record] of otherSurvivingRecordsOfType(childType, parentLogicalId)) {
    const { properties, physicalId } = record;
    if (!isBag(properties) || !namesParent(rule, properties, parentPhysicalId)) continue;
    const verdict = rule.match(properties, member, true);
    if (verdict === 'other') continue;
    const evidence = [physicalId, properties['NetworkInterfaceId']].filter(
      (id): id is string => typeof id === 'string' && !isUnset(id)
    );
    if (verdict === 'same') return { kind: 'held', holder, evidence };
    unreadable ??= { kind: 'unreadable', holder, evidence };
  }
  return unreadable;
}

/** `live` is what AWS answered for the parent; without it, only a readable match counts. */
export function leftToInlineChild(
  childType: string,
  parentLogicalId: string,
  hold: InlineChildHold | undefined,
  logger: { info(message: string): void },
  live: readonly (string | undefined)[] = []
): boolean {
  if (hold === undefined) return false;
  if (hold.kind === 'unreadable' && !hold.evidence.some((id) => live.includes(id))) return false;
  logger.info(
    safeMsg`  ${parentLogicalId}: ${hold.holder} of this stack holds what its ${INLINE_PARENT_RULES[childType]!.key} dropped, so it was left in place`
  );
  return true;
}
