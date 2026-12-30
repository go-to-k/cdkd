import { cdkdRemedy, proseQuoted } from '../utils/pasteable-command.js';
import { canonicalizeIpv6Cidr } from '../utils/ipv6-cidr.js';
import { safeMsg } from '../utils/display-safe.js';
import { scalarText } from './comparable-scalars.js';
import { isRedactedRecordedValue } from './redacted-delete-address.js';
import { holderShown, otherSurvivingRecordsOfType } from './surviving-holders.js';

type Bag = Readonly<Record<string, unknown>>;
type Match = 'same' | 'other' | 'unreadable';

export interface InlineParentRule {
  readonly parent: string;
  readonly key: string;
  /** The child property naming the parent; the first one set wins. */
  readonly parentRefs: readonly string[];
  readonly parentIds: (physicalId: string) => readonly string[];
  /** The child properties `match` reads. */
  readonly compared: readonly string[];
  /** Child properties its physical id spells, for a record that has them redacted. */
  readonly fromPhysicalId?: (physicalId: string) => Bag;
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
    compared: ['Protocol', 'Endpoint'],
    fromPhysicalId: (arn) => {
      const parts = arn.split(':');
      return parts.length === 7 ? { TopicArn: parts.slice(0, 6).join(':') } : {};
    },
    match: (child, member, dropped) =>
      matchAny(dropped ? [member] : member, (entry) => {
        const protocol = matchSlot(child['Protocol'], entry['Protocol'], dropped);
        const endpoint = matchSlot(child['Endpoint'], entry['Endpoint'], dropped);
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
    compared: ['InstanceId'],
    match: matchAddress,
    occupies: ['AllocationId', 'EIP'],
  },
  'AWS::EC2::SubnetCidrBlock': {
    parent: 'AWS::EC2::Subnet',
    key: 'Ipv6CidrBlock',
    parentRefs: ['SubnetId'],
    parentIds: wholeId,
    compared: ['Ipv6CidrBlock'],
    // A block from a pool is not recorded, so only the live association names it.
    match: (child, member, dropped) =>
      !isUnset(member) && isUnset(child['Ipv6CidrBlock'])
        ? 'unreadable'
        : matchSlot(child['Ipv6CidrBlock'], member, dropped, ipv6Spelling),
    occupies: ['SubnetId'],
  },
  // Device is not compared: an instance holds a volume once, whatever the device name.
  'AWS::EC2::VolumeAttachment': {
    parent: 'AWS::EC2::Instance',
    key: 'Volumes',
    parentRefs: ['InstanceId'],
    parentIds: wholeId,
    compared: ['VolumeId'],
    fromPhysicalId: (id) => {
      const [volume, instance, ...more] = id.split('|');
      return instance === undefined || more.length > 0
        ? {}
        : { VolumeId: volume, InstanceId: instance };
    },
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

function withPhysicalIdParts(rule: InlineParentRule, child: Bag, physicalId: string): Bag {
  const parts = Object.entries(rule.fromPhysicalId?.(physicalId) ?? {}).filter(([key]) =>
    isRedactedRecordedValue(child[key])
  );
  return parts.length === 0 ? child : { ...child, ...Object.fromEntries(parts) };
}

function matchParent(rule: InlineParentRule, child: Bag, parentPhysicalId: unknown): Match {
  const ref = rule.parentRefs.map((key) => child[key]).find((value) => !isUnset(value));
  if (typeof ref !== 'string' || typeof parentPhysicalId !== 'string') return 'other';
  if (isRedactedRecordedValue(ref)) return 'unreadable';
  return rule.parentIds(parentPhysicalId).includes(ref) ? 'same' : 'other';
}

function matchBoth(
  rule: InlineParentRule,
  child: Bag,
  parentPhysicalId: unknown,
  member: unknown,
  dropped: boolean
): Match {
  const parent = matchParent(rule, child, parentPhysicalId);
  if (parent === 'other') return 'other';
  const object = rule.match(child, member, dropped);
  return object === 'same' ? parent : object;
}

export type InlineParentHold =
  | { readonly kind: 'none' }
  | { readonly kind: 'held'; readonly holder: string }
  | {
      readonly kind: 'unreadable';
      readonly holder: string;
      /** The child's own record is what does not tell, so its live object can. */
      readonly liveChildTells: boolean;
    };

/** Whether a record that outlives this delete holds the child's object in its parent property. */
export function inlineParentHold(
  childType: string,
  logicalId: string,
  physicalId: string,
  recorded: Bag | undefined,
  recreatedAs?: Bag
): InlineParentHold {
  const rule = ruleOf(childType);
  if (rule === undefined || recorded === undefined) return { kind: 'none' };
  const properties = withPhysicalIdParts(rule, recorded, physicalId);
  if (
    recreatedAs !== undefined &&
    rule.occupies.every((key) => scalarText(recreatedAs[key]) === scalarText(properties[key]))
  ) {
    return { kind: 'none' };
  }
  let unreadable: string | undefined;
  for (const [holder, record] of otherSurvivingRecordsOfType(rule.parent, logicalId)) {
    const verdict = matchBoth(
      rule,
      properties,
      record.physicalId,
      record.properties?.[rule.key],
      false
    );
    if (verdict === 'same') return { kind: 'held', holder };
    if (verdict === 'unreadable') unreadable ??= holder;
  }
  if (unreadable === undefined) return { kind: 'none' };
  const liveChildTells =
    [...rule.parentRefs, ...rule.compared].some((key) =>
      isRedactedRecordedValue(properties[key])
    ) ||
    rule.compared.some((key) => isUnset(properties[key])) ||
    !isUnset(properties['NetworkInterfaceId']);
  return { kind: 'unreadable', holder: unreadable, liveChildTells };
}

/** Logs logical ids only: an endpoint can be a secret. */
export function leftToInlineParent(
  childType: string,
  logicalId: string,
  physicalId: string,
  properties: Bag | undefined,
  recreatedAs: Bag | undefined,
  logger: { info(message: string): void; warn(message: string): void }
): boolean {
  const hold = inlineParentHold(childType, logicalId, physicalId, properties, recreatedAs);
  if (hold.kind === 'none') return false;
  const { parent, key } = INLINE_PARENT_RULES[childType]!;
  if (hold.kind === 'held') {
    logger.info(
      safeMsg`  ${logicalId}: ${holderShown(hold.holder)} holds the same object in its ${key}, so it was left in place`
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
  /** False when the child's reference to its parent is redacted and its id does not spell it. */
  readonly namesParent: boolean;
  readonly physicalId: string;
  readonly properties: Bag;
  /** The live association or interface ids that prove an unreadable child holds the object. */
  readonly evidence: readonly string[];
}

/**
 * The surviving child records that hold, or may hold, what a parent update drops: `member` is the
 * dropped value or list entry. A rolled-back move into the parent still has that record.
 */
export function inlineChildHolds(
  childType: string,
  parentLogicalId: string,
  parentPhysicalId: string,
  member: unknown
): InlineChildHold[] {
  const rule = ruleOf(childType);
  if (rule === undefined) return [];
  const holds: InlineChildHold[] = [];
  for (const [holder, record] of otherSurvivingRecordsOfType(childType, parentLogicalId)) {
    const { physicalId } = record;
    if (!isBag(record.properties)) continue;
    const properties = withPhysicalIdParts(rule, record.properties, physicalId);
    const verdict = matchBoth(rule, properties, parentPhysicalId, member, true);
    if (verdict === 'other') continue;
    const namesParent = matchParent(rule, properties, parentPhysicalId) === 'same';
    // An interface can hold several addresses, so it proves nothing unless the address is named.
    const evidence = [
      physicalId,
      namesParent ? properties['NetworkInterfaceId'] : undefined,
    ].filter((id): id is string => typeof id === 'string' && !isUnset(id));
    const kind = verdict === 'same' ? 'held' : 'unreadable';
    holds.push({ kind, holder, namesParent, physicalId, properties, evidence });
  }
  return holds;
}

/** `live` is what AWS answered for the parent; without it, only a readable match counts. */
export function leftToInlineChild(
  childType: string,
  parentLogicalId: string,
  holds: readonly InlineChildHold[],
  logger: { info(message: string): void },
  live: readonly (string | undefined)[] = []
): boolean {
  const hold = holds.find(
    ({ kind, evidence }) => kind === 'held' || evidence.some((id) => live.includes(id))
  );
  if (hold === undefined) return false;
  logger.info(
    safeMsg`  ${parentLogicalId}: ${hold.holder} of this stack holds what its ${INLINE_PARENT_RULES[childType]!.key} dropped, so it was left in place`
  );
  return true;
}

/** For a parent update that removes what a child may hold, as AWS could not be asked. */
export function warnUntoldChild(
  childType: string,
  parentLogicalId: string,
  holder: string,
  logger: { warn(message: string): void }
): void {
  const { parent, key } = INLINE_PARENT_RULES[childType]!;
  logger.warn(
    safeMsg`${parentLogicalId} (${parent}): its ${key} changes although cdkd could not tell whether that removes what ${holder} (${childType}) holds. If it does, run ${proseQuoted(cdkdRemedy('cdkd drift'))} to see it missing and add it back.`
  );
}
