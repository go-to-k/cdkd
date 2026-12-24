/**
 * An update of a list of grants may send only its own changes, so the read after it can hold a
 * member attached outside cdkd. Such a member stays out of the baseline, whatever was sent.
 */
import {
  grantMemberIdentity,
  isUndeclaredGrantScalarKey,
  undeclaredGrantDriftKeys,
} from '../analyzer/drift-undeclared-grants.js';
import { sgRemovalRuleKey } from '../provisioning/sg-own-write-rules.js';
import {
  SG_LIST_KEY,
  SG_RULE_TYPE,
  type SgDirection,
  sgRuleOwnershipIdentity,
} from '../provisioning/sg-sibling-rules.js';
import { undeclaredIngressIsAttributable } from '../provisioning/sg-undeclared-ingress.js';
import {
  unattributableArchiveRulesKeys,
  undeclaredArchiveRulesComparedKeys,
  withoutAddedArchiveRules,
} from '../provisioning/undeclared-archive-rules.js';
import { withoutAddedBusStatements } from '../provisioning/event-bus-statements.js';
import { stripSiblingOwnedParentMembers } from '../provisioning/sibling-owned-members.js';
import {
  isStoredExpression,
  previousMaySurvive,
  type TemplatePolicies,
} from '../provisioning/iam-sibling-managed-policies.js';
import { isReadableResourceEntry } from '../state/malformed-resources-bag.js';
import type { ReadCurrentStateContext } from '../types/resource.js';
import type { ResourceState, StackState } from '../types/state.js';
import { defineOwnKey, hasOwnKey } from '../utils/own-keys.js';
import { goneRecords } from './sibling-redacted-baselines.js';

type Bag = Record<string, unknown>;
type Resources = Readonly<Record<string, ResourceState>>;
type Dropped = Partial<Pick<StackState, 'orphans' | 'supersededResources'>>;

interface MemberList {
  key: string;
  identityOf: (member: unknown) => string | undefined;
  direction?: SgDirection;
}

/** AWS compares the names and ARNs of all of these ignoring case. */
const grantList = (key: string): MemberList => ({
  key,
  identityOf: (member) => grantMemberIdentity(key, member),
});

const ruleList = (direction: SgDirection): MemberList => ({
  key: SG_LIST_KEY[direction],
  direction,
  identityOf: (rule) =>
    sgRuleOwnershipIdentity(rule, direction) === undefined
      ? undefined
      : sgRemovalRuleKey(rule as Bag, direction),
});

function memberListsOf(resourceType: string, declared: Bag): MemberList[] {
  if (resourceType === 'AWS::EC2::SecurityGroup') return [ruleList('ingress'), ruleList('egress')];
  // Drift compares the principals of a managed policy only where the template lists them.
  if (resourceType === 'AWS::IAM::ManagedPolicy') {
    return ['Roles', 'Users', 'Groups'].filter((key) => hasOwnKey(declared, key)).map(grantList);
  }
  return undeclaredGrantDriftKeys(resourceType, {})
    .filter((key) => !isUndeclaredGrantScalarKey(key))
    .map(grantList);
}

const listAt = (bag: Bag, key: string): unknown[] => {
  const value = hasOwnKey(bag, key) ? bag[key] : undefined;
  return Array.isArray(value) ? (value as unknown[]) : [];
};

/** `undefined` where a member is hidden or unresolved, so it may be any of AWS's. */
function identitiesOf(
  members: readonly unknown[],
  { identityOf }: MemberList
): string[] | undefined {
  const ids = members.map(identityOf);
  return ids.every((id): id is string => id !== undefined && !isStoredExpression(id))
    ? ids
    : undefined;
}

/** The rules other resources write on this group. */
function siblingRules(
  groupId: string,
  direction: SgDirection,
  context: ReadCurrentStateContext | undefined
): unknown[] {
  return Object.values(context?.siblings ?? {})
    .filter(
      ({ resourceType, properties }) =>
        resourceType === SG_RULE_TYPE[direction] && properties['GroupId'] === groupId
    )
    .map(({ properties }) => properties);
}

/**
 * `withoutOutsideMembers` for the members other resources write by id: bus statements and archive
 * rules. A comparison skips such a key where a hidden record may own any member.
 */
export function withoutAddedIdMembers(
  record: Pick<ResourceState, 'resourceType' | 'physicalId' | 'properties'>,
  baseline: Bag,
  earlier: Bag,
  context: ReadCurrentStateContext | undefined
): Bag {
  const { resourceType, physicalId } = record;
  const declared = record.properties ?? {};
  if (undeclaredArchiveRulesComparedKeys(resourceType, physicalId, declared, context).length > 0) {
    const { aws } = stripSiblingOwnedParentMembers(
      resourceType,
      physicalId,
      {},
      baseline,
      declared,
      context
    );
    return withoutAddedArchiveRules(baseline, earlier, aws);
  }
  if (unattributableArchiveRulesKeys(resourceType, physicalId, declared, context).length > 0) {
    return withoutAddedArchiveRules(baseline, earlier, baseline);
  }
  return withoutAddedBusStatements(record, baseline, earlier, context);
}

/** `baseline` without the members no template, earlier baseline or other resource accounts for. */
export function withoutOutsideMembers(
  record: Pick<ResourceState, 'resourceType' | 'physicalId' | 'properties'>,
  baseline: Bag,
  earlier: Bag,
  context: ReadCurrentStateContext | undefined
): Bag {
  const { resourceType, physicalId } = record;
  const declared = record.properties ?? {};
  let out = withoutAddedIdMembers(record, baseline, earlier, context);
  for (const list of memberListsOf(resourceType, declared)) {
    const { key, identityOf, direction } = list;
    const live = listAt(baseline, key);
    if (live.length === 0) continue;
    const own = identitiesOf(listAt(declared, key), list);
    const recorded = identitiesOf(listAt(earlier, key), list);
    if (own === undefined || recorded === undefined) continue;
    const explained = new Set([...own, ...recorded]);
    if (direction !== undefined) {
      // EC2 may spell a declared rule otherwise, and adds default egress where none is declared.
      const held = new Set(live.map(identityOf));
      if (own.some((id) => !held.has(id))) continue;
      const group = { physicalId, groupName: baseline['GroupName'] };
      if (
        own.length === 0 &&
        (direction === 'egress' || !undeclaredIngressIsAttributable(group, context))
      ) {
        continue;
      }
      const others = identitiesOf(siblingRules(physicalId, direction, context), list);
      if (others === undefined) continue;
      for (const id of others) explained.add(id);
    }
    if (live.every((member) => explained.has(identityOf(member) ?? ''))) continue;
    const unowned = stripSiblingOwnedParentMembers(
      resourceType,
      physicalId,
      {},
      { [key]: live },
      declared,
      context
    ).aws;
    const strangers = new Set(listAt(unowned, key).map(identityOf));
    const kept = live.filter((member) => {
      const id = identityOf(member);
      return id === undefined || explained.has(id) || !strangers.has(id);
    });
    if (kept.length === live.length) continue;
    if (out === baseline) out = { ...baseline };
    defineOwnKey(out, key, kept);
  }
  return out;
}

/** The records this run dropped while their object stays in AWS, so what they wrote stays too. */
export function keptInAws(
  previous: Resources,
  next: Resources,
  oldMaySurvive: (logicalId: string) => boolean,
  templatePolicies: TemplatePolicies
): ResourceState[] {
  return Object.entries(goneRecords(previous, next))
    .filter(
      ([logicalId, record]) =>
        isReadableResourceEntry(record) &&
        previousMaySurvive(logicalId, record, next, oldMaySurvive, templatePolicies)
    )
    .map(([, record]) => record);
}

/** The records a state lists as no longer managed, which cdkd left in AWS. */
export function listedAsKept({ orphans, supersededResources }: Dropped = {}): ResourceState[] {
  return [orphans, supersededResources].flatMap((rows) =>
    Array.isArray(rows) ? rows.map((row) => row?.state).filter(isReadableResourceEntry) : []
  );
}

export function withKeptSiblings(
  context: ReadCurrentStateContext,
  kept: readonly ResourceState[]
): ReadCurrentStateContext {
  if (kept.length === 0) return context;
  const siblings = Object.fromEntries(
    kept.map(({ resourceType, physicalId, properties, attributes }, i) => [
      `(kept ${i})`,
      { resourceType, physicalId, properties: properties ?? {}, attributes: attributes ?? {} },
    ])
  );
  return { ...context, siblings: { ...siblings, ...context.siblings } };
}
