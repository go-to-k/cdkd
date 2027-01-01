import type { ResourceState } from '../../../types/state.js';
import { policyPrincipalsOf, sameIamName } from '../../inline-policy-claims/names.js';

const ROLE_TYPE = 'AWS::IAM::Role';

type OldRecord = (id: string) => ResourceState | undefined;

/** The names of the roles a policy record grants to. */
function rolesGrantedBy(record: ResourceState): unknown[] {
  switch (record.resourceType) {
    case 'AWS::IAM::Policy':
      return policyPrincipalsOf(record, 'role');
    case 'AWS::IAM::ManagedPolicy': {
      const roles = record.properties?.['Roles'];
      return Array.isArray(roles) ? roles : [];
    }
    case 'AWS::IAM::RolePolicy':
      return [record.properties?.['RoleName']];
    default:
      return [];
  }
}

/**
 * For each reader, those of `restored` that are policies of a role its old record reaches. No
 * record orders the two: the policy names the role, and the reader reaches only the role.
 */
export function rolePoliciesBehind(
  readers: Iterable<string>,
  restored: readonly string[],
  ids: Iterable<string>,
  oldRecord: OldRecord
): Map<string, ReadonlySet<string>> {
  const out = new Map<string, ReadonlySet<string>>();
  const grants = restored.flatMap((id) => {
    const record = oldRecord(id);
    return (record === undefined ? [] : rolesGrantedBy(record)).map((role) => ({ id, role }));
  });
  if (grants.length === 0) return out;
  const policiesOf = new Map<string, string[]>();
  for (const id of new Set(ids)) {
    const record = oldRecord(id);
    if (record?.resourceType !== ROLE_TYPE || typeof record.physicalId !== 'string') continue;
    const own = grants.filter(({ role }) => sameIamName(role, record.physicalId));
    if (own.length > 0)
      policiesOf.set(
        id,
        own.map((grant) => grant.id)
      );
  }
  if (policiesOf.size === 0) return out;
  for (const reader of readers) {
    // IAM accepts a write whatever the role is granted.
    const record = oldRecord(reader);
    // A journal may hold a previous record without its type.
    const type: unknown = record?.resourceType;
    if (record === undefined || (typeof type === 'string' && type.startsWith('AWS::IAM::'))) {
      continue;
    }
    const found = new Set<string>();
    const reached = new Set([reader]);
    for (const id of reached) {
      for (const policy of policiesOf.get(id) ?? []) found.add(policy);
      const dependencies: unknown = oldRecord(id)?.dependencies;
      if (!Array.isArray(dependencies)) continue;
      for (const dependency of dependencies) {
        if (typeof dependency === 'string') reached.add(dependency);
      }
    }
    if (found.size > 0) out.set(reader, found);
  }
  return out;
}
