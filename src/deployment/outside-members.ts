/**
 * An update of a list of grants may send only its own changes, so the read after it can hold a
 * member attached outside cdkd. Such a member stays out of the baseline, whatever was sent.
 */
import {
  grantMemberIdentity,
  isUndeclaredGrantScalarKey,
  undeclaredGrantDriftKeys,
} from '../analyzer/drift-undeclared-grants.js';
import {
  siblingOwnedSgRuleIdentities,
  sgRuleOwnershipIdentity,
} from '../provisioning/sg-sibling-rules.js';
import {
  stripSiblingOwnedParentMembers,
  undeclaredGrantSiblingMembers,
} from '../provisioning/sibling-owned-members.js';
import { isStoredExpression } from '../provisioning/iam-sibling-managed-policies.js';
import type { ReadCurrentStateContext } from '../types/resource.js';
import type { ResourceState } from '../types/state.js';
import { defineOwnKey, hasOwnKey } from '../utils/own-keys.js';

type Bag = Record<string, unknown>;
type IdentityOf = (member: unknown) => string | undefined;

const listAt = (bag: Bag, key: string): unknown[] => {
  const value = hasOwnKey(bag, key) ? bag[key] : undefined;
  return Array.isArray(value) ? (value as unknown[]) : [];
};

/** `undefined` where a member is hidden or unresolved, so it may be any of AWS's. */
function identitiesOf(members: readonly unknown[], identityOf: IdentityOf): string[] | undefined {
  const ids = members.map(identityOf);
  return ids.every((id): id is string => id !== undefined && !isStoredExpression(id))
    ? ids
    : undefined;
}

/** `baseline` without the members no template, earlier baseline or other resource accounts for. */
export function withoutUnexplainedMembers(
  record: Pick<ResourceState, 'resourceType' | 'physicalId' | 'properties'>,
  baseline: Bag,
  earlier: Bag,
  context: ReadCurrentStateContext | undefined
): Bag {
  const { resourceType, physicalId } = record;
  const declared = record.properties ?? {};
  const grants = undeclaredGrantDriftKeys(resourceType, {}).filter(
    (key) => !isUndeclaredGrantScalarKey(key)
  );
  const lists: [string, IdentityOf][] = grants.map((key) => [
    key,
    (member) => grantMemberIdentity(key, member),
  ]);
  if (resourceType === 'AWS::EC2::SecurityGroup') {
    lists.push(
      ['SecurityGroupIngress', (rule) => sgRuleOwnershipIdentity(rule, 'ingress')],
      ['SecurityGroupEgress', (rule) => sgRuleOwnershipIdentity(rule, 'egress')]
    );
  }
  let out = baseline;
  for (const [key, identityOf] of lists) {
    const live = listAt(baseline, key);
    if (live.length === 0) continue;
    const own = identitiesOf(listAt(declared, key), identityOf);
    const recorded = identitiesOf(listAt(earlier, key), identityOf);
    if (own === undefined || recorded === undefined) continue;
    if (!grants.includes(key)) {
      // EC2 may spell a declared rule otherwise, and adds default rules where none is declared.
      const held = new Set(live.map(identityOf));
      if (own.length === 0 || own.some((id) => !held.has(id))) continue;
    }
    const explained = new Set([...own, ...recorded]);
    if (live.every((member) => explained.has(identityOf(member) ?? ''))) continue;
    if (!grants.includes(key)) {
      const direction = key === 'SecurityGroupIngress' ? 'ingress' : 'egress';
      const rules = siblingOwnedSgRuleIdentities(physicalId, direction, declared, context);
      for (const id of rules) explained.add(id);
    }
    const written = undeclaredGrantSiblingMembers(
      resourceType,
      physicalId,
      grants.includes(key) ? [key] : [],
      declared,
      context
    );
    for (const member of written[key] ?? []) explained.add(identityOf(member) ?? '');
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
    if (kept.length === 0 && !hasOwnKey(declared, key) && !hasOwnKey(earlier, key)) delete out[key];
    else defineOwnKey(out, key, kept);
  }
  return out;
}
