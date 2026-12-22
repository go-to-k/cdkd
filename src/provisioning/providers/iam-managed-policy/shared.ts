import type { Policy } from '@aws-sdk/client-iam';
import { definedAttributes } from '../../attribute-map.js';
import { isoTimestampAttribute } from '../../attribute-timestamp.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { readPrincipalLists } from '../../iam-policy-targets.js';

/**
 * Attributes missing from the response stay absent so the resolver re-reads; pass the policy as
 * read AFTER attach/detach calls.
 */
export function managedPolicyAttributes(
  policyArn: string,
  policy: ManagedPolicyReadBack | undefined
): Record<string, unknown> {
  return definedAttributes({
    PolicyArn: policyArn,
    PolicyId: policyIdentityToken(policy?.PolicyId),
    DefaultVersionId:
      typeof policy?.DefaultVersionId === 'string' && policy.DefaultVersionId !== ''
        ? policy.DefaultVersionId
        : undefined,
    AttachmentCount: countOrUndefined(policy?.AttachmentCount),
    PermissionsBoundaryUsageCount: countOrUndefined(policy?.PermissionsBoundaryUsageCount),
    IsAttachable: typeof policy?.IsAttachable === 'boolean' ? policy.IsAttachable : undefined,
    CreateDate: isoTimestampAttribute(policy?.CreateDate),
    UpdateDate: isoTimestampAttribute(policy?.UpdateDate),
  });
}

export type ManagedPolicyReadBack = Pick<
  Policy,
  | 'PolicyId'
  | 'DefaultVersionId'
  | 'AttachmentCount'
  | 'PermissionsBoundaryUsageCount'
  | 'IsAttachable'
  | 'CreateDate'
  | 'UpdateDate'
>;

export const MANAGED_POLICY_READ_BACK_KEYS = [
  'PolicyId',
  'DefaultVersionId',
  'AttachmentCount',
  'PermissionsBoundaryUsageCount',
  'IsAttachable',
  'CreateDate',
  'UpdateDate',
] as const;

const countOrUndefined = (value: number | undefined): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined;

export const principalsOf = (bag: Record<string, unknown>) =>
  readPrincipalLists({ Groups: bag['Groups'], Roles: bag['Roles'], Users: bag['Users'] });
export const PRINCIPAL_NAMES = 'group / role / user names';

export type DeclaredPrincipals = Readonly<
  Record<'Groups' | 'Roles' | 'Users', ReadonlySet<string>>
>;

export interface UndeclaredPrincipal {
  readonly kind: keyof DeclaredPrincipals;
  readonly name: string;
}

/**
 * undefined (no bag, or a list is unreadable or redacted) means own principals are unknown, so
 * delete detaches every one; an absent list declares none.
 */
export function declaredPrincipalsOf(
  bag: Record<string, unknown> | undefined
): DeclaredPrincipals | undefined {
  if (!bag) return undefined;
  const read = principalsOf(bag);
  if ('malformed' in read) return undefined;
  const set = (names: string[] | undefined) =>
    new Set((names ?? []).map((name) => name.toLowerCase()));
  return {
    Groups: set(read.lists.Groups),
    Roles: set(read.lists.Roles),
    Users: set(read.lists.Users),
  };
}

export function policyIdentityToken(id: string | undefined): string | undefined {
  return typeof id === 'string' && id !== '' ? id : undefined;
}

export async function policyAfterWiring(
  getPolicy: (policyArn: string) => Promise<Policy | undefined>,
  policyArn: string,
  fallback: ManagedPolicyReadBack | undefined,
  stale: readonly ('AttachmentCount' | 'UpdateDate')[],
  debug: (message: string) => void
): Promise<ManagedPolicyReadBack | undefined> {
  try {
    const live = await getPolicy(policyArn);
    if (live?.Arn === policyArn) return live;
    debug('GetPolicy answered for another managed policy than the one asked for');
  } catch (error) {
    debug(
      `Could not re-read the managed policy after its attachments: ${describeAwsFailure(error).detail}`
    );
  }
  if (fallback === undefined) return undefined;
  const kept: ManagedPolicyReadBack = { ...fallback };
  for (const key of stale) kept[key] = undefined;
  return kept;
}
