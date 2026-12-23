import { isRedactedRecordedValue } from '../redacted-delete-address.js';
import { policyDocumentMatchesDeclared } from '../settle-after-own-write.js';
import { SG_PEER_KEYS } from '../sg-sibling-rules.js';
import { type RedactedSiblingSpec, matchMember, memberBag } from './redacted-siblings.js';
import { isPlainRecord, textOf } from './rows.js';

type Bag = Record<string, unknown>;

/** `redacted`: the declaration holds a secret cdkd does not know, so nothing can be said. */
export type DeclaredVerdict = 'equal' | 'differs' | 'redacted';

/** What AWS reports for a member field the template omits. */
const OMITTED_DEFAULTS: Readonly<Record<string, Bag>> = {
  LifecycleHookSpecificationList: { HeartbeatTimeout: 3600, DefaultResult: 'ABANDON' },
  'Instances.TaskInstanceGroups': { Market: 'ON_DEMAND' },
};

/** Where a separate record can hold a secret in a member the parent names too. */
const SECRET_VALUES: Readonly<Record<string, readonly string[]>> = {
  LifecycleHookSpecificationList: ['NotificationMetadata', 'NotificationTargetARN', 'RoleARN'],
  'Instances.TaskInstanceGroups': ['Configurations'],
  'Instances.TaskInstanceFleets': ['Configurations', 'InstanceTypeConfigs.Configurations'],
  Volumes: ['Device'],
  ArchiveRules: ['Filter'],
  Policies: ['PolicyDocument'],
  SecurityGroupIngress: ['Description'],
  SecurityGroupEgress: ['Description'],
};

const isBlank = (value: unknown): boolean =>
  value == null ||
  value === '' ||
  (Array.isArray(value) && value.length === 0) ||
  (isPlainRecord(value) && Object.values(value).every(isBlank));

/** Without blank members, and with each list in one order. */
function comparable(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value
      .map(comparable)
      .map((v) => ({ v, text: textOf(v) }))
      .sort((a, b) => (a.text < b.text ? -1 : a.text > b.text ? 1 : 0))
      .map(({ v }) => v);
  }
  if (!isPlainRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, v]) => !isBlank(v))
      .map(([k, v]) => [k, comparable(v)])
  );
}

function sameValue(name: string, want: unknown, have: unknown): boolean {
  if (isBlank(want) || isBlank(have)) return isBlank(want) && isBlank(have);
  if (name === 'PolicyDocument') return policyDocumentMatchesDeclared(have, want);
  return textOf(comparable(want)) === textOf(comparable(have));
}

const identityKeys = (spec: RedactedSiblingSpec): ReadonlySet<string> =>
  new Set(
    spec.key === 'SecurityGroupIngress' || spec.key === 'SecurityGroupEgress'
      ? [
          'IpProtocol',
          'FromPort',
          'ToPort',
          ...SG_PEER_KEYS[spec.key === 'SecurityGroupIngress' ? 'ingress' : 'egress'],
        ]
      : (spec.fields ?? []).map((f) => f.name)
  );

/** `declared` names the same member as `live`; whether AWS holds every value it declares. */
export function memberVerdict(
  spec: RedactedSiblingSpec,
  declared: Bag,
  live: Bag
): DeclaredVerdict {
  if (isRedactedRecordedValue(declared)) return 'redacted';
  const identity = identityKeys(spec);
  const same = Object.keys({ ...declared, ...live }).every((name) => {
    if (identity.has(name) || sameValue(name, declared[name], live[name])) return true;
    if (!isBlank(declared[name])) return false;
    // The source group's id already says who owns it.
    if (name === 'SourceSecurityGroupOwnerId') return true;
    const omitted = OMITTED_DEFAULTS[spec.key]?.[name];
    return omitted !== undefined && textOf(omitted) === textOf(live[name]);
  });
  return same ? 'equal' : 'differs';
}

export function statementVerdict(declared: unknown, live: unknown): DeclaredVerdict {
  if (isRedactedRecordedValue(declared)) return 'redacted';
  return policyDocumentMatchesDeclared({ Statement: [live] }, { Statement: [declared] })
    ? 'equal'
    : 'differs';
}

function valuesAt(value: unknown, path: readonly string[]): unknown {
  const [head, ...rest] = path;
  if (head === undefined) return value;
  if (Array.isArray(value)) return value.map((v) => valuesAt(v, path));
  return isPlainRecord(value) ? valuesAt(value[head], rest) : undefined;
}

/** Whether nothing in `live` can be the secret of a separate record that names the same member. */
export function declaresTheValues(
  spec: RedactedSiblingSpec,
  declared: Bag,
  live: Bag,
  names: readonly string[] = SECRET_VALUES[spec.key] ?? []
): boolean {
  return names.every((name) => {
    const [want, have] = [declared, live].map((bag) => valuesAt(bag, name.split('.')));
    return isBlank(have) || isRedactedRecordedValue(want) || sameValue(name, want, have);
  });
}

export const bagsOf = (spec: RedactedSiblingSpec, list: unknown): Bag[] =>
  (Array.isArray(list) ? (list as unknown[]) : []).flatMap((entry): Bag[] => {
    const bag = memberBag(spec, entry);
    return bag === undefined ? [] : [bag];
  });

/** The declared members that surely name `live`. */
export const namedBy = (spec: RedactedSiblingSpec, declared: readonly Bag[], live: Bag): Bag[] =>
  declared.filter((entry) => matchMember(spec, entry, undefined, live) === 'yes');
