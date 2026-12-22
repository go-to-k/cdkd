import type { IAMRoleProvider } from '../iam-role-provider.js';
import {
  GetRoleCommand,
  GetRolePolicyCommand,
  ListRolePoliciesCommand,
  ListAttachedRolePoliciesCommand,
  ListRoleTagsCommand,
  NoSuchEntityException,
} from '@aws-sdk/client-iam';
import { definedAttributes } from '../../attribute-map.js';
import { normalizeAwsTagsToCfn, resolveExplicitPhysicalId } from '../../import-helpers.js';
import {
  type ResourceImportInput,
  type ResourceImportResult,
  type ResourceNotFound,
  type ResourceIdentityVerdict,
  RESOURCE_NOT_FOUND,
} from '../../../types/resource.js';
import { collectInlinePolicyNamesManagedBySiblings } from '../iam-role-provider.js';
import {
  collectManagedPolicyArnsAttachedBySiblings,
  withoutSiblingAttachedArns,
} from '../../iam-sibling-managed-policies.js';
import { isRoleName, roleIdentityToken } from './shared.js';
import type { ReadCurrentStateContext } from '../../../types/resource.js';
import { type OwnWriteRemovals, takeOwnWriteRemovals } from '../../own-write-removals.js';
import {
  declaredMemberDocument,
  type MemberRead,
  policyDocumentMatchesDeclared,
  warnUnsettledMember,
} from '../../settle-after-own-write.js';
import {
  type OwnWriteMember,
  principalOwnWriteMembers,
  settleOwnWriteMembers,
} from '../../settle-own-write-members.js';

export async function getAttribute(
  this: IAMRoleProvider,
  physicalId: string,
  _resourceType: string,
  attributeName: string
): Promise<unknown> {
  try {
    const resp = await this.iamClient.send(new GetRoleCommand({ RoleName: physicalId }));
    switch (attributeName) {
      case 'Arn':
        return resp.Role?.Arn;
      case 'RoleId':
        return resp.Role?.RoleId;
      default:
        return undefined;
    }
  } catch (err) {
    if (err instanceof NoSuchEntityException) return undefined;
    throw err;
  }
}

export async function isSameResource(
  this: IAMRoleProvider,
  journaledPhysicalId: string,
  record: { physicalId: string },
  resourceType: string,
  context: { expectedRegion: string }
): Promise<ResourceIdentityVerdict> {
  if (resourceType !== 'AWS::IAM::Role') return 'unknown';
  if (!isRoleName(journaledPhysicalId) || !isRoleName(record.physicalId)) return 'unknown';
  if (journaledPhysicalId === record.physicalId) return 'same';
  if (journaledPhysicalId.toLowerCase() === record.physicalId.toLowerCase()) return 'unknown';
  const clientRegion = await this.iamClient.config.region();
  if (clientRegion !== context.expectedRegion) return 'unknown';
  const recordRoleId = await this.readRoleIdIfExists(record.physicalId);
  if (recordRoleId === undefined) return 'unknown';
  const journaledRoleId = await this.readRoleIdIfExists(journaledPhysicalId);
  if (journaledRoleId === undefined) return 'different';
  return journaledRoleId === recordRoleId ? 'same' : 'different';
}

export async function resourceIdentity(
  this: IAMRoleProvider,
  physicalId: string,
  resourceType: string,
  context: { expectedRegion: string }
): Promise<string | ResourceNotFound | undefined> {
  if (resourceType !== 'AWS::IAM::Role' || !isRoleName(physicalId)) return undefined;
  const clientRegion = await this.iamClient.config.region();
  if (clientRegion !== context.expectedRegion) return undefined;
  const roleId = await this.readRoleIdIfExists(physicalId);
  return roleId === undefined ? RESOURCE_NOT_FOUND : roleId;
}

/** "Could not read" must never read as "gone": only NoSuchEntityException returns undefined. */
export async function readRoleIdIfExists(
  this: IAMRoleProvider,
  roleName: string
): Promise<string | undefined> {
  let response;
  try {
    response = await this.iamClient.send(new GetRoleCommand({ RoleName: roleName }));
  } catch (error) {
    if (error instanceof NoSuchEntityException) return undefined;
    throw error;
  }
  if (response.Role?.RoleName !== roleName) {
    throw new Error('GetRole answered for another role than the one asked for');
  }
  const roleId = roleIdentityToken(response.Role.RoleId);
  if (roleId === undefined) throw new Error('GetRole returned no RoleId');
  return roleId;
}

export async function readCurrentState(
  this: IAMRoleProvider,
  physicalId: string,
  logicalId: string,
  _resourceType: string,
  properties?: Record<string, unknown>,
  context?: ReadCurrentStateContext
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  // Take the removals before the first await.
  const removed =
    context?.afterOwnWrite === true
      ? takeOwnWriteRemovals('AWS::IAM::Role', physicalId)
      : undefined;
  let role;
  try {
    const resp = await this.iamClient.send(new GetRoleCommand({ RoleName: physicalId }));
    role = resp.Role;
  } catch (err) {
    if (err instanceof NoSuchEntityException) return RESOURCE_NOT_FOUND;
    throw err;
  }
  if (!role) return undefined;

  const result: Record<string, unknown> = {};

  if (role.RoleName !== undefined) result['RoleName'] = role.RoleName;
  result['Description'] = role.Description ?? '';
  if (role.MaxSessionDuration !== undefined) {
    result['MaxSessionDuration'] = role.MaxSessionDuration;
  }
  // An unset MaxSigninSessionDuration reads back as MaxSessionDuration: read it only where
  // declared, or drift is phantom.
  if (
    properties?.['MaxSigninSessionDuration'] !== undefined &&
    role.MaxSigninSessionDuration !== undefined
  ) {
    result['MaxSigninSessionDuration'] = role.MaxSigninSessionDuration;
  }
  if (role.Path !== undefined) result['Path'] = role.Path;
  Object.assign(result, roleDocumentMembers(role));

  try {
    result['ManagedPolicyArns'] = await readManagedPolicyArns.call(
      this,
      physicalId,
      properties,
      context
    );
  } catch (err) {
    if (!(err instanceof NoSuchEntityException)) throw err;
  }

  try {
    result['Policies'] = await readInlinePolicies.call(this, physicalId, properties, context);
  } catch (err) {
    if (!(err instanceof NoSuchEntityException)) throw err;
  }

  try {
    const collected: Array<{ Key?: string | undefined; Value?: string | undefined }> = [];
    let marker: string | undefined;
    // eslint-disable-next-line no-constant-condition
    while (true) {
      const tagsResp = await this.iamClient.send(
        new ListRoleTagsCommand({
          RoleName: physicalId,
          ...(marker ? { Marker: marker } : {}),
        })
      );
      if (tagsResp.Tags) {
        for (const t of tagsResp.Tags) {
          collected.push({ Key: t.Key, Value: t.Value });
        }
      }
      if (!tagsResp.IsTruncated) break;
      marker = tagsResp.Marker;
    }
    const tags = normalizeAwsTagsToCfn(collected);
    result['Tags'] = tags;
  } catch (err) {
    if (!(err instanceof NoSuchEntityException)) throw err;
  }

  if (context?.afterOwnWrite === true && properties !== undefined) {
    await settleOwnWriteMembers(
      result,
      roleOwnWriteMembers.call(this, physicalId, properties, context, removed),
      this.ownWriteRereadDelaysMs,
      (key) => warnUnsettledMember(this.logger, logicalId, 'AWS::IAM::Role', key)
    );
  }
  return result;
}

/**
 * Emit PermissionsBoundary as '' when unset: the drift comparator walks state keys only and would
 * miss a console-side add.
 */
function roleDocumentMembers(role: {
  PermissionsBoundary?: { PermissionsBoundaryArn?: string | undefined } | undefined;
  AssumeRolePolicyDocument?: string | undefined;
}): Record<string, unknown> {
  const out: Record<string, unknown> = {
    PermissionsBoundary: role.PermissionsBoundary?.PermissionsBoundaryArn ?? '',
  };
  if (role.AssumeRolePolicyDocument) {
    try {
      out['AssumeRolePolicyDocument'] = JSON.parse(
        decodeURIComponent(role.AssumeRolePolicyDocument)
      ) as unknown;
    } catch {
      out['AssumeRolePolicyDocument'] = role.AssumeRolePolicyDocument;
    }
  }
  return out;
}

async function readManagedPolicyArns(
  this: IAMRoleProvider,
  physicalId: string,
  properties: Record<string, unknown> | undefined,
  context: ReadCurrentStateContext | undefined
): Promise<string[]> {
  const attached = await this.iamClient.send(
    new ListAttachedRolePoliciesCommand({ RoleName: physicalId })
  );
  const arns = (attached.AttachedPolicies ?? [])
    .map((p) => p.PolicyArn)
    .filter((arn): arn is string => !!arn);
  return withoutSiblingAttachedArns(
    arns,
    collectManagedPolicyArnsAttachedBySiblings(physicalId, context, 'Roles'),
    properties
  );
}

async function readInlinePolicies(
  this: IAMRoleProvider,
  physicalId: string,
  properties: Record<string, unknown> | undefined,
  context: ReadCurrentStateContext | undefined
): Promise<Array<{ PolicyName: string; PolicyDocument: unknown }>> {
  const policyNames: string[] = [];
  let policyMarker: string | undefined;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const listResp = await this.iamClient.send(
      new ListRolePoliciesCommand({
        RoleName: physicalId,
        ...(policyMarker ? { Marker: policyMarker } : {}),
      })
    );
    for (const name of listResp.PolicyNames ?? []) policyNames.push(name);
    if (!listResp.IsTruncated) break;
    policyMarker = listResp.Marker;
  }

  const managedByOtherResource = collectInlinePolicyNamesManagedBySiblings(
    physicalId,
    context,
    'Roles'
  );
  const filteredNames = policyNames.filter((n) => !managedByOtherResource.has(n));

  const bodies = new Map<string, unknown>();
  await Promise.all(
    filteredNames.map(async (name) => {
      const resp = await this.iamClient.send(
        new GetRolePolicyCommand({ RoleName: physicalId, PolicyName: name })
      );
      if (!resp.PolicyDocument) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(decodeURIComponent(resp.PolicyDocument));
      } catch {
        parsed = resp.PolicyDocument;
      }
      bodies.set(name, parsed);
    })
  );

  const statePolicies =
    (properties?.['Policies'] as Array<{ PolicyName?: string }> | undefined) ?? [];
  const remaining = new Set(bodies.keys());
  const inline: Array<{ PolicyName: string; PolicyDocument: unknown }> = [];
  for (const sp of statePolicies) {
    const name = sp?.PolicyName;
    if (typeof name !== 'string') continue;
    if (bodies.has(name)) {
      inline.push({ PolicyName: name, PolicyDocument: bodies.get(name) });
      remaining.delete(name);
    }
  }
  for (const name of [...remaining].sort()) {
    inline.push({ PolicyName: name, PolicyDocument: bodies.get(name) });
  }
  return inline;
}

function roleOwnWriteMembers(
  this: IAMRoleProvider,
  physicalId: string,
  properties: Record<string, unknown>,
  context: ReadCurrentStateContext,
  removed: OwnWriteRemovals | undefined
): OwnWriteMember<unknown>[] {
  const members: OwnWriteMember<unknown>[] = [];
  const getRoleMember = (key: string) => async (): Promise<MemberRead<unknown>> => {
    const resp = await this.iamClient.send(new GetRoleCommand({ RoleName: physicalId }));
    if (!resp.Role) return 'failed';
    const value = roleDocumentMembers(resp.Role)[key];
    return value === undefined ? 'failed' : { value };
  };
  const signin = properties['MaxSigninSessionDuration'];
  if (typeof signin === 'number') {
    members.push({
      key: 'MaxSigninSessionDuration',
      declared: signin,
      matches: (value) => value === signin,
      read: async (): Promise<MemberRead<unknown>> => {
        const resp = await this.iamClient.send(new GetRoleCommand({ RoleName: physicalId }));
        const value = resp.Role?.MaxSigninSessionDuration;
        return value === undefined ? 'failed' : { value };
      },
    });
  }
  const trust = declaredMemberDocument(properties['AssumeRolePolicyDocument']);
  if (trust !== undefined) {
    members.push({
      key: 'AssumeRolePolicyDocument',
      declared: trust,
      matches: (value) => policyDocumentMatchesDeclared(value, trust),
      read: getRoleMember('AssumeRolePolicyDocument'),
    });
  }
  members.push(
    ...principalOwnWriteMembers(
      properties,
      {
        boundary: getRoleMember('PermissionsBoundary'),
        managedPolicyArns: async () => ({
          value: await readManagedPolicyArns.call(this, physicalId, properties, context),
        }),
        policies: async () => ({
          value: await readInlinePolicies.call(this, physicalId, properties, context),
        }),
      },
      removed
    )
  );
  return members;
}

export async function importImpl(
  this: IAMRoleProvider,
  input: ResourceImportInput
): Promise<ResourceImportResult | null> {
  const explicit = resolveExplicitPhysicalId(input, 'RoleName');
  if (explicit) {
    try {
      const resp = await this.iamClient.send(new GetRoleCommand({ RoleName: explicit }));
      // Record the attributes create() does: the RoleId reference needs it, and a built ARN
      // ignores a non-/ Path.
      return {
        physicalId: explicit,
        attributes: definedAttributes({ Arn: resp.Role?.Arn, RoleId: resp.Role?.RoleId }),
      };
    } catch (err) {
      if (err instanceof NoSuchEntityException) return null;
      throw err;
    }
  }

  // No aws:cdk:path tag walk: AWS rejects aws:-prefixed tag writes, so the tag never exists.
  return null;
}
