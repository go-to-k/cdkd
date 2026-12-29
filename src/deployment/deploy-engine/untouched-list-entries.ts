/**
 * List members whose update applies only the difference between the previous and the new template:
 * an entry in neither (added outside cdkd, or kept with `drift --accept`) is never written.
 */
import { isTagListKey } from '../../cli/commands/drift/revert-merge.js';
import { tagMap } from '../expected-baseline.js';
import { mapNestedTagHolders, nestedTagHolders } from '../nested-tags.js';
import { sgRemovalRuleKey, sgRulesAreDeclared } from '../../provisioning/sg-own-write-rules.js';
import {
  declaredInlinePolicies,
  declaredStringList,
  inlinePoliciesAreDeclared,
  stringListIsDeclared,
} from '../../provisioning/settle-own-write-members.js';
import { declaresEgressRules } from '../../provisioning/sg-rule-identity.js';
import {
  DEFAULT_EGRESS_FAMILIES,
  defaultEgressRule,
} from '../../provisioning/sg-egress-holders.js';

type EntryKey = (entry: unknown) => string | undefined;

const principalName: EntryKey = (entry) =>
  typeof entry === 'string' ? entry.toLowerCase() : undefined;

const inlinePolicyName: EntryKey = (entry) => {
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return undefined;
  const name = (entry as Record<string, unknown>)['PolicyName'];
  return typeof name === 'string' && name !== '' ? name.toLowerCase() : undefined;
};

const sgRule =
  (direction: 'ingress' | 'egress'): EntryKey =>
  (entry) =>
    typeof entry === 'object' && entry !== null && !Array.isArray(entry)
      ? sgRemovalRuleKey(entry as Record<string, unknown>, direction)
      : undefined;

const DIFF_APPLIED_LISTS: ReadonlyMap<string, Readonly<Record<string, EntryKey>>> = new Map(
  Object.entries<Readonly<Record<string, EntryKey>>>({
    'AWS::IAM::Role': { ManagedPolicyArns: principalName, Policies: inlinePolicyName },
    'AWS::IAM::User': {
      ManagedPolicyArns: principalName,
      Groups: principalName,
      Policies: inlinePolicyName,
    },
    'AWS::IAM::Group': { ManagedPolicyArns: principalName, Policies: inlinePolicyName },
    'AWS::IAM::ManagedPolicy': {
      Roles: principalName,
      Users: principalName,
      Groups: principalName,
    },
    'AWS::IAM::InstanceProfile': { Roles: principalName },
    'AWS::EC2::SecurityGroup': {
      SecurityGroupIngress: sgRule('ingress'),
      SecurityGroupEgress: sgRule('egress'),
    },
  })
);

export function diffAppliedListKeys(resourceType: string): readonly string[] {
  return Object.keys(DIFF_APPLIED_LISTS.get(resourceType) ?? {});
}

/** The baseline holds exactly the template's entries, so a revert sends what the deploy did. */
export function baselineIsTemplateList(
  resourceType: string,
  key: string,
  baseline: Record<string, unknown> | undefined,
  properties: Record<string, unknown> | undefined
): boolean {
  if (baseline === undefined || properties === undefined) return false;
  if (!diffAppliedListKeys(resourceType).includes(key)) return false;
  if (key === 'SecurityGroupIngress' || key === 'SecurityGroupEgress') {
    return sgRulesAreDeclared(
      baseline[key],
      properties[key],
      key === 'SecurityGroupIngress' ? 'ingress' : 'egress'
    );
  }
  if (key === 'Policies') {
    const declared = declaredInlinePolicies(properties[key]);
    return declared !== undefined && inlinePoliciesAreDeclared(baseline[key], declared);
  }
  const declared = declaredStringList(properties[key]);
  return declared !== undefined && stringListIsDeclared(baseline[key], declared);
}

/**
 * The read with `key`'s entries that neither template names left out. Unchanged when an entry of
 * either template has no identity, since the read may spell it under another one.
 */
export function withoutUntouchedListEntries(
  resourceType: string,
  key: string,
  read: Record<string, unknown>,
  previous: Record<string, unknown>,
  current: Record<string, unknown>
): Record<string, unknown> {
  const keyOf = DIFF_APPLIED_LISTS.get(resourceType)?.[key];
  const live = read[key];
  if (keyOf === undefined || !Array.isArray(live)) return read;
  const written: unknown[] = [];
  for (const side of [previous[key], current[key]]) {
    if (side === undefined || side === null) continue;
    if (!Array.isArray(side)) return read;
    written.push(...(side as unknown[]));
  }
  // Declaring egress for the first time revokes AWS's default allow-all rules.
  if (
    key === 'SecurityGroupEgress' &&
    declaresEgressRules(current[key]) &&
    !declaresEgressRules(previous[key])
  ) {
    written.push(...DEFAULT_EGRESS_FAMILIES.map(defaultEgressRule));
  }
  const touched = new Set<string>();
  for (const entry of written) {
    const id = keyOf(entry);
    if (id === undefined) return read;
    touched.add(id);
  }
  const kept = (live as unknown[]).filter((entry) => {
    const id = keyOf(entry);
    return id === undefined || touched.has(id);
  });
  return kept.length === live.length ? read : { ...read, [key]: kept };
}

/**
 * Narrows bags to `key`'s tags that the write from `previous` to `current` sent or removed. Only a
 * provider's own note of the declared tags it did not send says which: some send every tag again.
 */
export function sentTagsOnly(
  key: string,
  previous: Record<string, unknown>,
  current: Record<string, unknown>,
  notSent: ReadonlySet<string> | undefined
): (bag: Record<string, unknown>) => Record<string, unknown> {
  const [was, now] = [tagMap(previous[key]), tagMap(current[key])];
  if (notSent === undefined || !isTagListKey(key) || was === undefined || now === undefined) {
    return (bag) => bag;
  }
  const isSent = (name: unknown): boolean =>
    typeof name === 'string' && (was.has(name) || now.has(name)) && !notSent.has(name);
  return (bag) => {
    const tags = bag[key];
    if (typeof tags !== 'object' || tags === null) return bag;
    const kept = Array.isArray(tags)
      ? tags.filter((tag) => isSent((tag as { Key?: unknown } | null)?.Key))
      : Object.fromEntries(Object.entries(tags).filter(([name]) => isSent(name)));
    return { ...bag, [key]: kept };
  };
}

/** The same for the tags of each part of the resource that `key` holds. */
export function sentNestedTagsOnly(
  resourceType: string,
  key: string,
  previous: Record<string, unknown>,
  current: Record<string, unknown>,
  notSentOf: (holder: string, declared: unknown) => ReadonlySet<string> | undefined
): (bag: Record<string, unknown>) => Record<string, unknown> {
  const [was, now] = [previous, current].map((bag) => nestedTagHolders(resourceType, key, bag));
  if (now!.size === 0) return (bag) => bag;
  return (bag) =>
    mapNestedTagHolders(resourceType, key, bag, (holder, address) => {
      // A part the template names for the first time can hold tags from outside too.
      const [before, after] = [was!.get(address) ?? {}, now!.get(address)];
      if (after === undefined) return holder;
      return sentTagsOnly('Tags', before, after, notSentOf(address, after['Tags']))(holder);
    });
}
