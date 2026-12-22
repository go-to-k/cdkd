import type { IAMUserGroupProvider } from '../iam-user-group-provider.js';
import {
  GetUserCommand,
  GetGroupCommand,
  GetLoginProfileCommand,
  ListAttachedGroupPoliciesCommand,
  ListAttachedUserPoliciesCommand,
  ListUserPoliciesCommand,
  GetUserPolicyCommand,
  ListGroupPoliciesCommand,
  GetGroupPolicyCommand,
  ListGroupsForUserCommand,
  NoSuchEntityException,
} from '@aws-sdk/client-iam';
import { collectInlinePolicyNamesManagedBySiblings } from '../iam-role-provider.js';
import {
  collectGroupsAddedBySiblings,
  collectManagedPolicyArnsAttachedBySiblings,
  withoutSiblingAttachedArns,
  withoutSiblingOwned,
} from '../../iam-sibling-managed-policies.js';
import type { ResourceNotFound, ResourceIdentityVerdict } from '../../../types/resource.js';
import { RESOURCE_NOT_FOUND } from '../../../types/resource.js';
import {
  type UserOrGroupType,
  isUserOrGroupName,
  isUserOrGroupType,
  userOrGroupIdentityToken,
} from './shared.js';
import { warnUnsettledMember } from '../../settle-after-own-write.js';
import {
  principalOwnWriteMembers,
  settleOwnWriteMembers,
  stringListMember,
} from '../../settle-own-write-members.js';
import { readPrincipalLists } from '../../iam-policy-targets.js';
import { takeOwnWriteRemovals } from '../../own-write-removals.js';
import { sentUndeclaredResetFlag } from './login-profile-restore.js';
import { normalizeAwsTagsToCfn } from '../../import-helpers.js';
import { ownWriteTagCapture } from '../../own-write-tags.js';
import { coerceCfnBoolean, coerceCfnInteger } from '../../config-shape.js';

export async function isSameResource(
  this: IAMUserGroupProvider,
  journaledPhysicalId: string,
  record: { physicalId: string },
  resourceType: string,
  context: { expectedRegion: string }
): Promise<ResourceIdentityVerdict> {
  if (!isUserOrGroupType(resourceType)) return 'unknown';
  if (
    !isUserOrGroupName(resourceType, journaledPhysicalId) ||
    !isUserOrGroupName(resourceType, record.physicalId)
  ) {
    return 'unknown';
  }
  if (journaledPhysicalId === record.physicalId) return 'same';
  if (journaledPhysicalId.toLowerCase() === record.physicalId.toLowerCase()) return 'unknown';
  const clientRegion = await this.iamClient.config.region();
  if (clientRegion !== context.expectedRegion) return 'unknown';
  const recordId = await this.readIdIfExists(resourceType, record.physicalId);
  if (recordId === undefined) return 'unknown';
  const journaledId = await this.readIdIfExists(resourceType, journaledPhysicalId);
  if (journaledId === undefined) return 'different';
  return journaledId === recordId ? 'same' : 'different';
}

export async function resourceIdentity(
  this: IAMUserGroupProvider,
  physicalId: string,
  resourceType: string,
  context: { expectedRegion: string }
): Promise<string | ResourceNotFound | undefined> {
  if (!isUserOrGroupType(resourceType) || !isUserOrGroupName(resourceType, physicalId)) {
    return undefined;
  }
  const clientRegion = await this.iamClient.config.region();
  if (clientRegion !== context.expectedRegion) return undefined;
  const id = await this.readIdIfExists(resourceType, physicalId);
  return id === undefined ? RESOURCE_NOT_FOUND : id;
}

export async function readIdIfExists(
  this: IAMUserGroupProvider,
  resourceType: UserOrGroupType,
  name: string
): Promise<string | undefined> {
  let answeredName: string | undefined;
  let id: string | undefined;
  try {
    if (resourceType === 'AWS::IAM::User') {
      const response = await this.iamClient.send(new GetUserCommand({ UserName: name }));
      answeredName = response.User?.UserName;
      id = response.User?.UserId;
    } else {
      const response = await this.iamClient.send(
        new GetGroupCommand({ GroupName: name, MaxItems: 1 })
      );
      answeredName = response.Group?.GroupName;
      id = response.Group?.GroupId;
    }
  } catch (error) {
    if (error instanceof NoSuchEntityException) return undefined;
    throw error;
  }
  const noun = resourceType === 'AWS::IAM::User' ? 'user' : 'group';
  if (answeredName !== name) {
    throw new Error(`IAM answered for another ${noun} than the one asked for`);
  }
  const token = userOrGroupIdentityToken(id);
  if (token === undefined) {
    throw new Error(`IAM returned no ${noun === 'user' ? 'UserId' : 'GroupId'}`);
  }
  return token;
}

export async function readCurrentState(
  this: IAMUserGroupProvider,
  physicalId: string,
  logicalId: string,
  resourceType: string,
  properties?: Record<string, unknown>,
  context?: import('../../../types/resource.js').ReadCurrentStateContext
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  switch (resourceType) {
    case 'AWS::IAM::User':
      return this.readUserCurrentState(physicalId, properties, context, logicalId);
    case 'AWS::IAM::Group':
      return this.readGroupCurrentState(physicalId, properties, context, logicalId);
    case 'AWS::IAM::UserToGroupAddition':
      return readUserToGroupAdditionState.call(this, logicalId, properties, context);
    default:
      this.logger.debug(
        `readCurrentState: unsupported resource type ${resourceType} for ${logicalId}`
      );
      return undefined;
  }
}

async function readUserToGroupAdditionState(
  this: IAMUserGroupProvider,
  logicalId: string,
  properties: Record<string, unknown> | undefined,
  context: import('../../../types/resource.js').ReadCurrentStateContext | undefined
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  const groupName = properties?.['GroupName'];
  if (typeof groupName !== 'string' || !isUserOrGroupName('AWS::IAM::Group', groupName)) {
    return undefined;
  }
  const read = readPrincipalLists({ Users: properties?.['Users'] });
  const declared = 'malformed' in read ? undefined : read.lists.Users;
  if (declared === undefined || !declared.every((u) => isUserOrGroupName('AWS::IAM::User', u))) {
    return undefined;
  }
  const fold = (name: string): string => name.toLowerCase();
  const wanted = fold(groupName);
  const isMember = async (userName: string): Promise<boolean> => {
    let marker: string | undefined;
    try {
      do {
        const resp = await this.iamClient.send(
          new ListGroupsForUserCommand({ UserName: userName, ...(marker && { Marker: marker }) })
        );
        if ((resp.Groups ?? []).some((g) => g.GroupName && fold(g.GroupName) === wanted)) {
          return true;
        }
        marker = resp.IsTruncated === true ? resp.Marker : undefined;
      } while (marker);
    } catch (err) {
      if (err instanceof NoSuchEntityException) return false;
      throw err;
    }
    return false;
  };
  const readUsers = async (): Promise<string[]> => {
    const members = await Promise.all(declared.map(isMember));
    return declared.filter((_, i) => members[i]);
  };

  // Not readIdIfExists: it refuses a name differing in case, and IAM matches group names in any
  // case.
  const groupGone = async (): Promise<boolean> => {
    try {
      await this.iamClient.send(new GetGroupCommand({ GroupName: groupName, MaxItems: 1 }));
      return false;
    } catch (err) {
      if (err instanceof NoSuchEntityException) return true;
      throw err;
    }
  };
  const users = await readUsers();
  if (users.length === 0 && declared.length > 0 && (await groupGone())) {
    return RESOURCE_NOT_FOUND;
  }
  const result: Record<string, unknown> = { GroupName: groupName, Users: users };
  if (context?.afterOwnWrite === true) {
    await settleOwnWriteMembers(
      result,
      [
        stringListMember(
          'Users',
          declared,
          async () => ({ value: await readUsers() }),
          undefined,
          fold
        ),
      ],
      this.ownWriteRereadDelaysMs,
      (key) => warnUnsettledMember(this.logger, logicalId, 'AWS::IAM::UserToGroupAddition', key)
    );
  }
  return result;
}

export async function readUserCurrentState(
  this: IAMUserGroupProvider,
  physicalId: string,
  properties?: Record<string, unknown>,
  context?: import('../../../types/resource.js').ReadCurrentStateContext,
  logicalId = physicalId
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  // Take the removals before the first await.
  const removed =
    context?.afterOwnWrite === true
      ? takeOwnWriteRemovals('AWS::IAM::User', physicalId)
      : undefined;
  let user;
  try {
    const resp = await this.iamClient.send(new GetUserCommand({ UserName: physicalId }));
    user = resp.User;
  } catch (err) {
    if (err instanceof NoSuchEntityException) return RESOURCE_NOT_FOUND;
    throw err;
  }
  if (!user) return undefined;

  const result: Record<string, unknown> = {};
  if (user.UserName !== undefined) result['UserName'] = user.UserName;
  if (user.Path !== undefined) result['Path'] = user.Path;
  // Always emit: the drift comparator walks state keys only and would miss a console-side add.
  result['PermissionsBoundary'] = user.PermissionsBoundary?.PermissionsBoundaryArn ?? '';
  const ownWrite = context?.afterOwnWrite === true;
  const tags = ownWriteTagCapture(
    normalizeAwsTagsToCfn(user.Tags),
    properties?.['Tags'],
    ownWrite ? { removedKeys: removed?.get('Tags') ?? new Set() } : undefined
  );
  if (tags !== undefined) result['Tags'] = tags;
  if (properties?.['LoginProfile'] != null) {
    const profile = await readLoginProfile.call(
      this,
      physicalId,
      properties,
      ownWrite,
      sentUndeclaredResetFlag(removed)
    );
    if (profile !== undefined) result['LoginProfile'] = profile;
  } else {
    result['LoginProfile'] = await readUndeclaredLoginProfile.call(
      this,
      physicalId,
      ownWrite && removed?.has('LoginProfile') === true
    );
  }

  const reads = userMemberReads.call(this, physicalId, properties, context);
  try {
    result['ManagedPolicyArns'] = await reads.managedPolicyArns();
  } catch (err) {
    if (!(err instanceof NoSuchEntityException)) throw err;
  }

  try {
    result['Groups'] = await reads.groups();
  } catch (err) {
    if (!(err instanceof NoSuchEntityException)) throw err;
  }

  try {
    result['Policies'] = await reads.policies();
  } catch (err) {
    if (!(err instanceof NoSuchEntityException)) throw err;
  }

  if (context?.afterOwnWrite === true && properties !== undefined) {
    await settleOwnWriteMembers(
      result,
      principalOwnWriteMembers(
        properties,
        {
          boundary: async () => {
            const resp = await this.iamClient.send(new GetUserCommand({ UserName: physicalId }));
            return resp.User
              ? { value: resp.User.PermissionsBoundary?.PermissionsBoundaryArn ?? '' }
              : 'failed';
          },
          managedPolicyArns: async () => ({ value: await reads.managedPolicyArns() }),
          groups: async () => ({ value: await reads.groups() }),
          policies: async () => ({ value: await reads.policies() }),
        },
        removed
      ),
      this.ownWriteRereadDelaysMs,
      (key) => warnUnsettledMember(this.logger, logicalId, 'AWS::IAM::User', key)
    );
  }
  return result;
}

async function readLoginProfile(
  this: IAMUserGroupProvider,
  userName: string,
  properties: Record<string, unknown>,
  afterOwnWrite: boolean,
  sentUndeclared?: boolean
): Promise<Record<string, unknown> | undefined> {
  const declared = properties['LoginProfile'] as Record<string, unknown>;
  const flagDeclared = declared['PasswordResetRequired'] != null;
  if (flagDeclared) sentUndeclared = undefined;
  // Read MaxSigninSessionDuration only where declared: IAM reports the default (43200) for every
  // other profile.
  const durationDeclared = declared['MaxSigninSessionDuration'] != null;
  const declaredDuration = durationDeclared
    ? (coerceCfnInteger(declared['MaxSigninSessionDuration']) ??
      declared['MaxSigninSessionDuration'])
    : undefined;
  const declaredShape: Record<string, unknown> = {
    PasswordResetRequired:
      sentUndeclared ?? coerceCfnBoolean(declared['PasswordResetRequired']) === true,
    ...(durationDeclared && { MaxSigninSessionDuration: declaredDuration }),
  };
  let read: Record<string, unknown> | undefined;
  try {
    const resp = await this.iamClient.send(new GetLoginProfileCommand({ UserName: userName }));
    // IAM clears a required reset at first sign-in, so a declared true read back false is not
    // drift; reverting would force another reset.
    const live = resp.LoginProfile?.PasswordResetRequired === true;
    const liveDuration = resp.LoginProfile?.MaxSigninSessionDuration;
    read = {
      PasswordResetRequired: live || declaredShape['PasswordResetRequired'] === true,
      ...(durationDeclared &&
        typeof liveDuration === 'number' && { MaxSigninSessionDuration: liveDuration }),
    };
  } catch (err) {
    if (!(err instanceof NoSuchEntityException)) throw err;
  }
  if (!afterOwnWrite) return read;
  const durationSettled = (bag: Record<string, unknown>): boolean =>
    !durationDeclared || bag['MaxSigninSessionDuration'] === declaredDuration;
  if (
    declared['PasswordResetRequired'] == null &&
    sentUndeclared === undefined &&
    read !== undefined
  ) {
    return durationSettled(read) ? read : { ...read, MaxSigninSessionDuration: declaredDuration };
  }
  return read !== undefined &&
    read['PasswordResetRequired'] === declaredShape['PasswordResetRequired'] &&
    durationSettled(read)
    ? read
    : declaredShape;
}

/**
 * Presence only ({} or null): IAM clears PasswordResetRequired at first sign-in, so reading it
 * would cause phantom drift.
 */
async function readUndeclaredLoginProfile(
  this: IAMUserGroupProvider,
  userName: string,
  removedByOwnWrite: boolean
): Promise<Record<string, unknown> | null> {
  if (removedByOwnWrite) return null;
  try {
    await this.iamClient.send(new GetLoginProfileCommand({ UserName: userName }));
    return {};
  } catch (err) {
    if (err instanceof NoSuchEntityException) return null;
    throw err;
  }
}

const USER_READBACK_KEYS = [
  'Groups',
  'LoginProfile',
  'ManagedPolicyArns',
  'Path',
  'PermissionsBoundary',
  'Policies',
  'Tags',
  'UserName',
] as const;
const GROUP_READBACK_KEYS = ['GroupName', 'ManagedPolicyArns', 'Path', 'Policies'] as const;

export function getDriftReadbackKeys(this: IAMUserGroupProvider, resourceType: string): string[] {
  if (resourceType === 'AWS::IAM::User') return [...USER_READBACK_KEYS];
  if (resourceType === 'AWS::IAM::Group') return [...GROUP_READBACK_KEYS];
  return [];
}

/**
 * An undeclared PasswordResetRequired is drift-unknown but must still be read, for a rollback
 * revert's snapshot.
 */
export function getDriftUnknownPaths(
  this: IAMUserGroupProvider,
  resourceType: string,
  properties?: Record<string, unknown>
): string[] {
  if (resourceType !== 'AWS::IAM::User') return [];
  const profile = properties?.['LoginProfile'];
  const flagUndeclared =
    typeof profile === 'object' &&
    profile !== null &&
    !Array.isArray(profile) &&
    (profile as Record<string, unknown>)['PasswordResetRequired'] == null;
  return flagUndeclared
    ? ['LoginProfile.Password', 'LoginProfile.PasswordResetRequired']
    : ['LoginProfile.Password'];
}

function userMemberReads(
  this: IAMUserGroupProvider,
  physicalId: string,
  properties: Record<string, unknown> | undefined,
  context: import('../../../types/resource.js').ReadCurrentStateContext | undefined
): {
  managedPolicyArns: () => Promise<string[]>;
  groups: () => Promise<string[]>;
  policies: () => Promise<Array<{ PolicyName: string; PolicyDocument: unknown }>>;
} {
  return {
    managedPolicyArns: async () => {
      const attached = await this.iamClient.send(
        new ListAttachedUserPoliciesCommand({ UserName: physicalId })
      );
      const arns = (attached.AttachedPolicies ?? [])
        .map((p) => p.PolicyArn)
        .filter((arn): arn is string => !!arn);
      return withoutSiblingAttachedArns(
        arns,
        collectManagedPolicyArnsAttachedBySiblings(physicalId, context, 'Users'),
        properties
      );
    },
    groups: async () => {
      const groups = await this.iamClient.send(
        new ListGroupsForUserCommand({ UserName: physicalId })
      );
      const names = (groups.Groups ?? []).map((g) => g.GroupName).filter((n): n is string => !!n);
      return withoutSiblingOwned(
        names,
        collectGroupsAddedBySiblings(physicalId, context),
        properties,
        'Groups',
        true
      );
    },
    policies: () =>
      this.collectInlinePolicies(
        'user',
        physicalId,
        (properties?.['Policies'] as Array<{ PolicyName?: string }> | undefined) ?? [],
        context
      ),
  };
}

export async function readGroupCurrentState(
  this: IAMUserGroupProvider,
  physicalId: string,
  properties?: Record<string, unknown>,
  context?: import('../../../types/resource.js').ReadCurrentStateContext,
  logicalId = physicalId
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  // Take the removals before the first await.
  const removed =
    context?.afterOwnWrite === true
      ? takeOwnWriteRemovals('AWS::IAM::Group', physicalId)
      : undefined;
  let group;
  try {
    const resp = await this.iamClient.send(new GetGroupCommand({ GroupName: physicalId }));
    group = resp.Group;
  } catch (err) {
    if (err instanceof NoSuchEntityException) return RESOURCE_NOT_FOUND;
    throw err;
  }
  if (!group) return undefined;

  const result: Record<string, unknown> = {};
  if (group.GroupName !== undefined) result['GroupName'] = group.GroupName;
  if (group.Path !== undefined) result['Path'] = group.Path;

  const managedPolicyArns = async (): Promise<string[]> => {
    const attached = await this.iamClient.send(
      new ListAttachedGroupPoliciesCommand({ GroupName: physicalId })
    );
    const arns = (attached.AttachedPolicies ?? [])
      .map((p) => p.PolicyArn)
      .filter((arn): arn is string => !!arn);
    return withoutSiblingAttachedArns(
      arns,
      collectManagedPolicyArnsAttachedBySiblings(physicalId, context, 'Groups'),
      properties
    );
  };
  const policies = (): Promise<Array<{ PolicyName: string; PolicyDocument: unknown }>> =>
    this.collectInlinePolicies(
      'group',
      physicalId,
      (properties?.['Policies'] as Array<{ PolicyName?: string }> | undefined) ?? [],
      context
    );
  try {
    result['ManagedPolicyArns'] = await managedPolicyArns();
  } catch (err) {
    if (!(err instanceof NoSuchEntityException)) throw err;
  }

  try {
    result['Policies'] = await policies();
  } catch (err) {
    if (!(err instanceof NoSuchEntityException)) throw err;
  }

  if (context?.afterOwnWrite === true && properties !== undefined) {
    await settleOwnWriteMembers(
      result,
      principalOwnWriteMembers(
        properties,
        {
          managedPolicyArns: async () => ({ value: await managedPolicyArns() }),
          policies: async () => ({ value: await policies() }),
        },
        removed
      ),
      this.ownWriteRereadDelaysMs,
      (key) => warnUnsettledMember(this.logger, logicalId, 'AWS::IAM::Group', key)
    );
  }
  return result;
}

export async function collectInlinePolicies(
  this: IAMUserGroupProvider,
  kind: 'user' | 'group',
  physicalId: string,
  statePolicies: Array<{ PolicyName?: string }>,
  context: import('../../../types/resource.js').ReadCurrentStateContext | undefined
): Promise<Array<{ PolicyName: string; PolicyDocument: unknown }>> {
  const policyNames: string[] = [];
  let marker: string | undefined;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const listResp =
      kind === 'user'
        ? await this.iamClient.send(
            new ListUserPoliciesCommand({
              UserName: physicalId,
              ...(marker ? { Marker: marker } : {}),
            })
          )
        : await this.iamClient.send(
            new ListGroupPoliciesCommand({
              GroupName: physicalId,
              ...(marker ? { Marker: marker } : {}),
            })
          );
    for (const name of listResp.PolicyNames ?? []) policyNames.push(name);
    if (!listResp.IsTruncated) break;
    marker = listResp.Marker;
  }

  const managedByOtherResource = collectInlinePolicyNamesManagedBySiblings(
    physicalId,
    context,
    kind === 'user' ? 'Users' : 'Groups'
  );
  const filteredNames = policyNames.filter((n) => !managedByOtherResource.has(n));

  const bodies = new Map<string, unknown>();
  await Promise.all(
    filteredNames.map(async (name) => {
      const resp =
        kind === 'user'
          ? await this.iamClient.send(
              new GetUserPolicyCommand({ UserName: physicalId, PolicyName: name })
            )
          : await this.iamClient.send(
              new GetGroupPolicyCommand({ GroupName: physicalId, PolicyName: name })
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
