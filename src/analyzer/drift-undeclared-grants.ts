import { defineOwnKey, hasOwnKey } from '../utils/own-keys.js';

/**
 * Sibling-owned members must be stripped first. Lists compare one way so --revert never re-grants;
 * the boundary both ways.
 */
const UNDECLARED_GRANT_KEYS: Readonly<Record<string, readonly string[]>> = {
  'AWS::IAM::Role': ['ManagedPolicyArns', 'PermissionsBoundary', 'Policies'],
  'AWS::IAM::User': ['Groups', 'ManagedPolicyArns', 'PermissionsBoundary', 'Policies'],
  'AWS::IAM::Group': ['ManagedPolicyArns', 'Policies'],
};

const BOUNDARY_KEY = 'PermissionsBoundary';

const NONE: readonly string[] = [];

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function undeclaredGrantDriftKeys(
  resourceType: string,
  properties: unknown
): readonly string[] {
  if (!hasOwnKey(UNDECLARED_GRANT_KEYS, resourceType)) return NONE;
  if (!isPlainRecord(properties)) return NONE;
  return UNDECLARED_GRANT_KEYS[resourceType]!.filter((key) => !hasOwnKey(properties, key));
}

export function isUndeclaredGrantScalarKey(key: string): boolean {
  return key === BOUNDARY_KEY;
}

export function grantMemberIdentity(key: string, member: unknown): string | undefined {
  if (key === 'Policies') {
    const name = isPlainRecord(member) ? member['PolicyName'] : undefined;
    return typeof name === 'string' ? name.toLowerCase() : undefined;
  }
  if (typeof member !== 'string') return undefined;
  return member.toLowerCase();
}

const NAME_LIST_KEYS: Readonly<Record<string, readonly string[]>> = {
  'AWS::IAM::Role': ['ManagedPolicyArns'],
  'AWS::IAM::User': ['Groups', 'ManagedPolicyArns'],
  'AWS::IAM::Group': ['ManagedPolicyArns'],
  'AWS::IAM::ManagedPolicy': ['Groups', 'Roles', 'Users'],
};

/** IAM takes a name or an ARN in any case and answers in its own, which is what to compare. */
export function withGrantNamesAsAwsSpells(
  resourceType: string,
  baseline: Record<string, unknown>,
  aws: Record<string, unknown>
): Record<string, unknown> {
  if (!hasOwnKey(NAME_LIST_KEYS, resourceType)) return baseline;
  let out = baseline;
  for (const key of NAME_LIST_KEYS[resourceType]!) {
    const [names, live] = [baseline, aws].map((bag) => (hasOwnKey(bag, key) ? bag[key] : []));
    if (!Array.isArray(names) || !Array.isArray(live)) continue;
    const spelled = new Map(live.map((name: unknown) => [grantMemberIdentity(key, name), name]));
    const respelled = names.map((name: unknown) => {
      const id = grantMemberIdentity(key, name);
      return id !== undefined && spelled.has(id) && !live.includes(name) ? spelled.get(id) : name;
    });
    if (respelled.every((name, i) => name === names[i])) continue;
    if (out === baseline) out = { ...baseline };
    defineOwnKey(out, key, respelled);
  }
  return out;
}

function isNoBoundary(value: unknown): boolean {
  return value === undefined || value === null || value === '';
}

/** An inline policy as recorded, under the name AWS holds it by. */
function namedAs(recorded: unknown, live: unknown): unknown {
  if (!isPlainRecord(recorded) || !isPlainRecord(live)) return recorded;
  if (recorded['PolicyName'] === live['PolicyName']) return recorded;
  return { ...recorded, PolicyName: live['PolicyName'] };
}

export function withUndeclaredGrantBaseline(
  baseline: Record<string, unknown>,
  aws: Record<string, unknown>,
  keys: readonly string[],
  siblingRecorded: Readonly<Record<string, readonly unknown[]>> = {}
): Record<string, unknown> {
  let out = baseline;
  const set = (key: string, value: unknown): void => {
    if (out === baseline) out = { ...baseline };
    defineOwnKey(out, key, value);
  };
  for (const key of keys) {
    if (!hasOwnKey(aws, key)) continue;
    if (isUndeclaredGrantScalarKey(key)) {
      if (!hasOwnKey(baseline, key)) set(key, '');
      continue;
    }
    const live = aws[key];
    if (!Array.isArray(live)) continue;
    const recorded = hasOwnKey(baseline, key) ? baseline[key] : [];
    if (!Array.isArray(recorded)) continue;
    const byId = new Map<string, unknown>();
    // Sibling-recorded members go first, so an out-of-band edit is reverted to that document, not
    // deleted.
    for (const member of [...(siblingRecorded[key] ?? []), ...recorded]) {
      const id = grantMemberIdentity(key, member);
      if (id !== undefined && !byId.has(id)) byId.set(id, member);
    }
    const projected: unknown[] = [];
    for (const member of live) {
      const id = grantMemberIdentity(key, member);
      if (id === undefined || !byId.has(id)) continue;
      // Send names as AWS spells them: a case-differing group name makes the update add, then
      // remove, the same group.
      projected.push(typeof member === 'string' ? member : namedAs(byId.get(id), member));
      byId.delete(id);
    }
    const same =
      hasOwnKey(baseline, key) &&
      projected.length === recorded.length &&
      projected.every((m, i) => m === recorded[i]);
    if (!same) set(key, projected);
  }
  return out;
}

export function undeclaredGrantIgnorePaths(
  baseline: Record<string, unknown>,
  aws: Record<string, unknown>,
  keys: readonly string[]
): string[] {
  return keys.filter((key) => {
    if (hasOwnKey(aws, key)) return false;
    if (isUndeclaredGrantScalarKey(key)) {
      return !hasOwnKey(baseline, key) || isNoBoundary(baseline[key]);
    }
    return true;
  });
}

export function withoutUndeclaredNoBoundary(
  desired: Record<string, unknown>,
  keys: readonly string[]
): { desired: Record<string, unknown>; absent: string[] } {
  const absent = keys.filter(
    (key) => isUndeclaredGrantScalarKey(key) && isNoBoundary(desired[key])
  );
  if (absent.length === 0) return { desired, absent };
  const out = { ...desired };
  for (const key of absent) delete out[key];
  return { desired: out, absent };
}

export interface RemovedGrantMember {
  key: string;
  member: unknown;
}

export function removedGrantMembers(
  key: string,
  awsValue: unknown,
  stateValue: unknown
): RemovedGrantMember[] {
  if (isUndeclaredGrantScalarKey(key)) {
    return !isNoBoundary(awsValue) && isNoBoundary(stateValue) ? [{ key, member: awsValue }] : [];
  }
  if (!Array.isArray(awsValue)) return [];
  const kept = new Set(
    (Array.isArray(stateValue) ? stateValue : []).map((m) => grantMemberIdentity(key, m))
  );
  const out: RemovedGrantMember[] = [];
  for (const m of awsValue) {
    const id = grantMemberIdentity(key, m);
    if (id !== undefined && kept.has(id)) continue;
    const name = key === 'Policies' && isPlainRecord(m) ? m['PolicyName'] : undefined;
    out.push({ key, member: typeof name === 'string' ? name : m });
  }
  return out;
}
