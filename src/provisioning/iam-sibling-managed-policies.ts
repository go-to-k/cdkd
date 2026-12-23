/**
 * Sibling-attached policy ARNs are excluded on both drift sides, or `drift --revert` detaches
 * them; ARNs the principal itself declares stay compared.
 */
import { injectiveKey } from '../state/record-keys.js';
import type { ReadCurrentStateContext } from '../types/resource.js';

const ATTACHMENT_FIELD: Readonly<Record<string, 'Roles' | 'Users' | 'Groups'>> = {
  'AWS::IAM::Role': 'Roles',
  'AWS::IAM::User': 'Users',
  'AWS::IAM::Group': 'Groups',
};

/** IAM compares names and ARNs ignoring case. */
const sameIamName = (a: unknown, b: string): boolean =>
  typeof a === 'string' && a.toLowerCase() === b.toLowerCase();

export function managedPolicyAttachmentField(
  resourceType: string
): 'Roles' | 'Users' | 'Groups' | undefined {
  return ATTACHMENT_FIELD[resourceType];
}

export function collectManagedPolicyArnsAttachedBySiblings(
  targetPhysicalId: string,
  context: ReadCurrentStateContext | undefined,
  attachmentField: 'Roles' | 'Users' | 'Groups'
): Set<string> {
  const result = new Set<string>();
  for (const sibling of Object.values(context?.siblings ?? {})) {
    if (sibling.resourceType !== 'AWS::IAM::ManagedPolicy') continue;
    const arn = sibling.physicalId;
    if (typeof arn !== 'string' || arn === '') continue;
    const attachments = sibling.properties[attachmentField];
    if (!Array.isArray(attachments)) continue;
    if (attachments.some((a) => sameIamName(a, targetPhysicalId))) result.add(arn);
  }
  return result;
}

export function managedPoliciesDeclaringAttachments(
  resourceType: string,
  context: ReadCurrentStateContext | undefined,
  notCompared: ReadonlySet<string> = new Set()
): string[] {
  const field = ATTACHMENT_FIELD[resourceType];
  if (field === undefined) return [];
  const out: string[] = [];
  for (const sibling of Object.values(context?.siblings ?? {})) {
    if (sibling.resourceType !== 'AWS::IAM::ManagedPolicy') continue;
    const arn = sibling.physicalId;
    if (typeof arn !== 'string' || arn === '' || notCompared.has(arn)) continue;
    // Only plain-string names: an expression or mask makes the policy's update ADD-only, so the
    // principal must keep reporting.
    const list = Object.prototype.hasOwnProperty.call(sibling.properties, field)
      ? sibling.properties[field]
      : undefined;
    if (
      Array.isArray(list) &&
      list.every((m) => typeof m === 'string' && m !== '' && !isStoredExpression(m))
    ) {
      out.push(arn);
    }
  }
  return out;
}

export function withoutSiblingAttachedArns(
  arns: readonly string[],
  siblingArns: ReadonlySet<string>,
  properties: Record<string, unknown> | undefined
): string[] {
  return withoutSiblingOwned(arns, siblingArns, properties, 'ManagedPolicyArns');
}

export function withoutSiblingOwned(
  members: readonly string[],
  owned: ReadonlySet<string>,
  properties: Record<string, unknown> | undefined,
  key: string,
  foldCase = false
): string[] {
  if (owned.size === 0) return [...members];
  const declared = properties?.[key];
  const own = new Set(Array.isArray(declared) ? declared : []);
  if (!foldCase) return members.filter((m) => !owned.has(m) || own.has(m));
  const fold = (v: unknown): unknown => (typeof v === 'string' ? v.toLowerCase() : v);
  const ownedFolded = new Set([...owned].map(fold));
  const ownFolded = new Set([...own].map(fold));
  return members.filter((m) => !ownedFolded.has(fold(m)) || ownFolded.has(fold(m)));
}

export function collectGroupsAddedBySiblings(
  userName: string,
  context: ReadCurrentStateContext | undefined
): Set<string> {
  const result = new Set<string>();
  for (const sibling of Object.values(context?.siblings ?? {})) {
    if (sibling.resourceType !== 'AWS::IAM::UserToGroupAddition') continue;
    const group = sibling.properties['GroupName'];
    const users = sibling.properties['Users'];
    if (typeof group !== 'string' || group === '' || !Array.isArray(users)) continue;
    const name = userName.toLowerCase();
    if (users.some((u) => typeof u === 'string' && u.toLowerCase() === name)) result.add(group);
  }
  return result;
}

const PRINCIPAL_TYPE: Readonly<Record<'Roles' | 'Users' | 'Groups', string>> = {
  Roles: 'AWS::IAM::Role',
  Users: 'AWS::IAM::User',
  Groups: 'AWS::IAM::Group',
};

export function collectPrincipalsAttachingPolicy(
  policyArn: string,
  context: ReadCurrentStateContext | undefined,
  field: 'Roles' | 'Users' | 'Groups'
): Set<string> {
  const result = new Set<string>();
  for (const sibling of Object.values(context?.siblings ?? {})) {
    if (sibling.resourceType !== PRINCIPAL_TYPE[field]) continue;
    const name = sibling.physicalId;
    const arns = sibling.properties['ManagedPolicyArns'];
    if (typeof name !== 'string' || name === '' || !Array.isArray(arns)) continue;
    if (arns.some((a) => sameIamName(a, policyArn))) result.add(name);
  }
  return result;
}

function stringsAt(bag: Record<string, unknown>, key: string): string[] | undefined {
  const value = bag[key];
  return Array.isArray(value) && value.every((v): v is string => typeof v === 'string')
    ? value
    : undefined;
}

function siblingOwnedMembers(
  resourceType: string,
  physicalId: string,
  context: ReadCurrentStateContext | undefined
): Array<[string, Set<string>, boolean]> {
  const out: Array<[string, Set<string>, boolean]> = [];
  const field = managedPolicyAttachmentField(resourceType);
  if (field !== undefined) {
    out.push([
      'ManagedPolicyArns',
      collectManagedPolicyArnsAttachedBySiblings(physicalId, context, field),
      false,
    ]);
  }
  if (resourceType === 'AWS::IAM::User') {
    out.push(['Groups', collectGroupsAddedBySiblings(physicalId, context), true]);
  }
  if (resourceType === 'AWS::IAM::ManagedPolicy') {
    for (const key of ['Roles', 'Users', 'Groups'] as const) {
      out.push([key, collectPrincipalsAttachingPolicy(physicalId, context, key), false]);
    }
  }
  return out.filter(([, owned]) => owned.size > 0);
}

export function stripSiblingOwnedMembers(
  resourceType: string,
  physicalId: string | undefined,
  baseline: Record<string, unknown>,
  aws: Record<string, unknown>,
  properties: Record<string, unknown> | undefined,
  context: ReadCurrentStateContext | undefined
): { baseline: Record<string, unknown>; aws: Record<string, unknown> } {
  if (physicalId === undefined) return { baseline, aws };
  const owned = siblingOwnedMembers(resourceType, physicalId, context);
  if (owned.length === 0) return { baseline, aws };
  const strip = (bag: Record<string, unknown>): Record<string, unknown> => {
    let out = bag;
    for (const [key, members, foldCase] of owned) {
      const list = stringsAt(bag, key);
      if (list === undefined) continue;
      const kept = withoutSiblingOwned(list, members, properties, key, foldCase);
      if (kept.length !== list.length) out = { ...out, [key]: kept };
    }
    return out;
  };
  return { baseline: strip(baseline), aws: strip(aws) };
}

export interface StoppedSiblingMembers {
  key: string;
  members: Set<string>;
  foldCase: boolean;
}

export interface WriterRecord {
  resourceType: string;
  physicalId?: string;
  properties?: Record<string, unknown>;
  deletionPolicy?: string | undefined;
  updateReplacePolicy?: string | undefined;
}

const RETAINS: ReadonlySet<unknown> = new Set(['Retain', 'RetainExceptOnCreate']);

export function previousMaySurvive(
  logicalId: string,
  record: WriterRecord,
  next: Readonly<Record<string, WriterRecord>>,
  oldMaySurvive: (logicalId: string) => boolean,
  templatePolicies: TemplatePolicies | undefined
): boolean {
  // Records without a policy (pre schema v5) fall back to the template's, as delete.ts does.
  const policies = templatePolicies?.(logicalId);
  const now = next[logicalId];
  if (now === undefined) {
    return RETAINS.has(record.deletionPolicy ?? policies?.deletionPolicy);
  }
  if (now.physicalId === record.physicalId) return false;
  return (
    RETAINS.has(record.updateReplacePolicy ?? policies?.updateReplacePolicy) ||
    oldMaySurvive(logicalId)
  );
}

export type TemplatePolicies = (
  logicalId: string
) => { deletionPolicy?: unknown; updateReplacePolicy?: unknown } | undefined;

export function isStoredExpression(value: string): boolean {
  return value.includes('{{resolve:') || value.includes('***');
}

function siblingWritesOf(record: WriterRecord): Array<[string, string, string, string, boolean]> {
  const out: Array<[string, string, string, string, boolean]> = [];
  const props = record.properties ?? {};
  const id = record.physicalId;
  if (record.resourceType === 'AWS::IAM::ManagedPolicy' && typeof id === 'string' && id !== '') {
    for (const field of ['Roles', 'Users', 'Groups'] as const) {
      for (const name of stringsAt(props, field) ?? []) {
        out.push([PRINCIPAL_TYPE[field], name, 'ManagedPolicyArns', id, false]);
      }
    }
  }
  const field = managedPolicyAttachmentField(record.resourceType);
  if (field !== undefined && typeof id === 'string' && id !== '') {
    for (const arn of stringsAt(props, 'ManagedPolicyArns') ?? []) {
      out.push(['AWS::IAM::ManagedPolicy', arn, field, id, false]);
    }
  }
  if (record.resourceType === 'AWS::IAM::UserToGroupAddition') {
    const group = props['GroupName'];
    if (typeof group === 'string' && group !== '') {
      for (const user of stringsAt(props, 'Users') ?? []) {
        out.push(['AWS::IAM::User', user.toLowerCase(), 'Groups', group.toLowerCase(), true]);
      }
    }
  }
  return out.filter(
    ([, target, , member]) => !isStoredExpression(target) && !isStoredExpression(member)
  );
}

/**
 * Evidence is the sibling's recorded write, never the readback, so an accepted out-of-band detach
 * is untouched.
 */
export function membersSiblingsStoppedWriting(
  previous: Readonly<Record<string, WriterRecord>>,
  next: Readonly<Record<string, WriterRecord>>,
  oldMaySurvive: (logicalId: string) => boolean = () => false,
  templatePolicies?: TemplatePolicies
): Map<string, StoppedSiblingMembers[]> {
  const encode = (w: [string, string, string, string, boolean]): string =>
    injectiveKey(w[0], w[1], w[2], w[3], String(w[4]));
  const stillWritten = new Set<string>();
  for (const record of Object.values(next)) {
    for (const w of siblingWritesOf(record)) stillWritten.add(encode(w));
  }
  const stopped = new Map<string, Map<string, StoppedSiblingMembers>>();
  for (const [logicalId, record] of Object.entries(previous)) {
    const writes = siblingWritesOf(record);
    if (
      writes.length === 0 ||
      previousMaySurvive(logicalId, record, next, oldMaySurvive, templatePolicies)
    ) {
      continue;
    }
    for (const w of writes) {
      if (stillWritten.has(encode(w))) continue;
      const [targetType, targetId, key, member, foldCase] = w;
      const target = injectiveKey(targetType, String(foldCase), targetId);
      let byKey = stopped.get(target);
      if (byKey === undefined) stopped.set(target, (byKey = new Map()));
      let entry = byKey.get(key);
      if (entry === undefined) byKey.set(key, (entry = { key, members: new Set(), foldCase }));
      entry.members.add(member);
    }
  }
  const result = new Map<string, StoppedSiblingMembers[]>();
  if (stopped.size === 0) return result;
  for (const [logicalId, record] of Object.entries(next)) {
    const id = record.physicalId;
    if (typeof id !== 'string' || id === '') continue;
    const entries = [
      ...(stopped.get(injectiveKey(record.resourceType, 'false', id))?.values() ?? []),
      ...(stopped.get(injectiveKey(record.resourceType, 'true', id.toLowerCase()))?.values() ?? []),
    ];
    if (entries.length > 0) result.set(logicalId, entries);
  }
  return result;
}

export function withoutStoppedSiblingMembers(
  bag: Record<string, unknown>,
  stopped: readonly StoppedSiblingMembers[],
  properties: Record<string, unknown> | undefined
): Record<string, unknown> {
  let out = bag;
  for (const { key, members, foldCase } of stopped) {
    const list = stringsAt(out, key);
    if (list === undefined) continue;
    const kept = withoutSiblingOwned(list, members, properties, key, foldCase);
    if (kept.length !== list.length) out = { ...out, [key]: kept };
  }
  return out;
}
