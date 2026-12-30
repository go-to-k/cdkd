import type { InlinePolicyClaimed, InlinePolicyPrincipalKind } from '../../types/resource.js';
import type { ResourceChange } from '../../types/state.js';

export function sameIamName(a: unknown, b: string): boolean {
  return typeof a === 'string' && IAM_NAME.test(a) && a.toLowerCase() === b.toLowerCase();
}

/** An older record's id is `<policy>:<principal>`; an IAM name holds no colon. */
export function policyNameOfId(physicalId: unknown): unknown {
  return typeof physicalId === 'string' ? physicalId.split(':')[0] : physicalId;
}

/** The principals of one kind that an `AWS::IAM::Policy` record lists, or an older id names. */
export function policyPrincipalsOf(
  record: { readonly physicalId?: unknown; readonly properties?: Record<string, unknown> },
  kind: InlinePolicyPrincipalKind
): unknown[] {
  const props = record.properties ?? {};
  const listed = props[POLICY_LIST_FIELDS[kind]];
  if (Array.isArray(listed)) return listed as unknown[];
  const { physicalId } = record;
  if (kind !== 'role' || typeof physicalId !== 'string' || !physicalId.includes(':')) return [];
  const listless = Object.values(POLICY_LIST_FIELDS).every(
    (key) => (props[key] ?? undefined) === undefined
  );
  return listless ? [physicalId.split(':')[1]] : [];
}

export function removalKey(
  kind: InlinePolicyPrincipalKind,
  principal: string,
  policyName: string
): string {
  return JSON.stringify([kind, principal.toLowerCase(), policyName.toLowerCase()]);
}

export const IAM_NAME = /^[\w+=,.@-]+$/;

export const POLICY_LIST_FIELDS: Record<InlinePolicyPrincipalKind, string> = {
  role: 'Roles',
  group: 'Groups',
  user: 'Users',
};

export const PRINCIPAL_KINDS: Record<string, InlinePolicyPrincipalKind> = {
  'AWS::IAM::Role': 'role',
  'AWS::IAM::Group': 'group',
  'AWS::IAM::User': 'user',
};

const STANDALONE_POLICY_KINDS: Record<string, InlinePolicyPrincipalKind> = {
  'AWS::IAM::RolePolicy': 'role',
  'AWS::IAM::GroupPolicy': 'group',
  'AWS::IAM::UserPolicy': 'user',
};

export function isStandaloneInlinePolicyType(resourceType: string): boolean {
  return Object.hasOwn(STANDALONE_POLICY_KINDS, resourceType);
}

export function standaloneInlinePolicyOf(
  resourceType: string,
  properties: Readonly<Record<string, unknown>> | undefined
): { kind: InlinePolicyPrincipalKind; principal: unknown; policyName: unknown } | undefined {
  if (!isStandaloneInlinePolicyType(resourceType)) return undefined;
  const kind = STANDALONE_POLICY_KINDS[resourceType]!;
  const props = properties ?? {};
  return {
    kind,
    principal: props[PRINCIPAL_NAME_FIELDS[kind]],
    policyName: props['PolicyName'],
  };
}

export function standaloneInlinePolicyHandedOff(
  resourceType: string,
  properties: Readonly<Record<string, unknown>> | undefined,
  claimed: InlinePolicyClaimed | undefined,
  physicalId?: string
): boolean {
  if (claimed === undefined) return false;
  const target = standaloneInlinePolicyOf(resourceType, properties);
  if (target === undefined) return false;
  const { kind, principal, policyName } = target;
  if (typeof principal !== 'string' || !IAM_NAME.test(principal)) return false;
  if (typeof policyName !== 'string' || !IAM_NAME.test(policyName)) return false;
  if (
    physicalId !== undefined &&
    physicalId.toLowerCase() !== `${policyName}|${principal}`.toLowerCase()
  ) {
    return false;
  }
  return claimed(kind, principal, policyName) === true;
}

export function isInlinePolicyPrincipalType(resourceType: string): boolean {
  return Object.hasOwn(PRINCIPAL_KINDS, resourceType);
}

export function principalKindOf(resourceType: string): InlinePolicyPrincipalKind | undefined {
  return Object.hasOwn(PRINCIPAL_KINDS, resourceType) ? PRINCIPAL_KINDS[resourceType] : undefined;
}

export const ANY = '*';

export const PRINCIPAL_NAME_FIELDS: Record<InlinePolicyPrincipalKind, string> = {
  role: 'RoleName',
  group: 'GroupName',
  user: 'UserName',
};

export function nameKey(value: unknown): string {
  return typeof value === 'string' && IAM_NAME.test(value) ? value.toLowerCase() : ANY;
}

export function policiesNames(policies: unknown): string[] {
  if (policies === undefined || policies === null) return [];
  if (!Array.isArray(policies)) return [ANY];
  return policies.map((entry) =>
    typeof entry === 'object' && entry !== null && !Array.isArray(entry)
      ? nameKey((entry as Record<string, unknown>)['PolicyName'])
      : ANY
  );
}

export function ownPoliciesChange(change: ResourceChange | undefined): boolean {
  return (change?.propertyChanges ?? []).some(
    (c) => c.path === 'Policies' && c.inPlacePropagated !== true && c.replacementPropagated !== true
  );
}
