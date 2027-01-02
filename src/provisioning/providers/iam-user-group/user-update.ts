import { putRespelledInlinePolicy, type PreparedRespell } from '../iam-policy/respell.js';
import type { IAMUserGroupProvider } from '../iam-user-group-provider.js';
import {
  GetUserCommand,
  GetLoginProfileCommand,
  AttachUserPolicyCommand,
  DetachUserPolicyCommand,
  PutUserPolicyCommand,
  DeleteUserPolicyCommand,
  GetUserPolicyCommand,
  CreateLoginProfileCommand,
  UpdateLoginProfileCommand,
  AddUserToGroupCommand,
  RemoveUserFromGroupCommand,
  DeleteLoginProfileCommand,
  NoSuchEntityException,
  TagUserCommand,
  UntagUserCommand,
  PutUserPermissionsBoundaryCommand,
  DeleteUserPermissionsBoundaryCommand,
  UpdateUserCommand,
} from '@aws-sdk/client-iam';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { acceptingOwnReplay, isInsideWindow, windowSince } from '../ambiguous-create.js';
import { isEntityAlreadyExists } from '../iam-replay-adopt.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import { planTagDiff, tagPlanWarning, refuseMalformedDesiredTags } from '../../tag-list.js';
import { noteTagsNotSent } from '../../own-write-tags.js';
import type { MaskedLogSinks } from '../../masked-retry-logger.js';
import { diffPrincipalNames, SECRET_DERIVED_READ_LIVE } from '../../iam-policy-targets.js';
import type { InlinePolicyClaimed, ResourceUpdateResult } from '../../../types/resource.js';
import { readPrincipalSides, userOrGroupIdentityToken } from './shared.js';
import { pathToSend, type PathReplay } from './path-restore.js';
import {
  maxSigninSessionDurationToSend,
  noteUndeclaredResetFlagSent,
  passwordResetRequiredToSend,
} from './login-profile-restore.js';
import { definedAttributes } from '../../attribute-map.js';
import { clearOwnWriteRemovals, recordOwnWriteRemoval } from '../../own-write-removals.js';
import { RecordedIdentityError } from '../../recorded-identity.js';
import {
  compareMembershipWrites,
  verifyOwnIdentityBeforeUpdate,
} from '../iam-policy/principal-identity.js';
import { planInlinePolicyNames, prepareInlineRespells } from '../iam-role/update.js';
import { throwIfDeadlineExpired } from '../../../deployment/resource-deadline.js';

const USER_TYPE = 'AWS::IAM::User';

export async function updateUser(
  this: IAMUserGroupProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  log: MaskedLogSinks,
  claimed: InlinePolicyClaimed | undefined,
  recordedAttributes?: Record<string, unknown>,
  replay?: PathReplay,
  changedProperties?: ReadonlySet<string>
): Promise<ResourceUpdateResult> {
  const { value: v } = log;
  log.debug(`Updating IAM user ${logicalId}: ${v(physicalId)}`);
  refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId, physicalId);
  refuseLoginProfileWithoutPassword(
    properties,
    previousProperties,
    resourceType,
    logicalId,
    physicalId
  );
  clearOwnWriteRemovals(USER_TYPE, physicalId);
  const groups = await readPrincipalSides({
    desired: { Groups: properties['Groups'] },
    recorded: { Groups: previousProperties['Groups'] },
    subject: 'IAM user',
    nothingDone: 'no group membership, tag, policy or login profile was changed',
    names: 'group names',
    secretDerivedRepair: SECRET_DERIVED_READ_LIVE,
    readLive: async () => {
      try {
        return { Groups: await this.readLiveGroups(physicalId) };
      } catch (error) {
        throw new ProvisioningError(
          `ListGroupsForUser failed for IAM user ${logicalId}`,
          resourceType,
          logicalId,
          physicalId,
          error instanceof Error ? error : undefined
        );
      }
    },
    resourceType,
    logicalId,
    physicalId,
  });
  if (groups.unmatchedKinds.length > 0) {
    log.warn(
      `The recorded Groups of IAM user ${logicalId} is secret-derived, and IAM lists ` +
        `memberships the template does not name: cdkd removes the user from none of them, ` +
        `since IAM's list includes memberships made elsewhere. Remove the user by hand from ` +
        `any that this list used to name.`
    );
  }

  try {
    const ownRead = await verifyOwnIdentityBeforeUpdate({
      label: 'IAM user',
      resourceType,
      permission: 'iam:GetUser',
      logicalId,
      physicalId,
      recordedAttributes,
      read: () => this.iamClient.send(new GetUserCommand({ UserName: physicalId })),
      idOf: (response) => response.User?.UserId,
    });
    // Read the documents to put back before the first user write, so a refused read stops the
    // update.
    const newInline = properties['Policies'] as
      | Array<{ PolicyName: string; PolicyDocument: unknown }>
      | undefined;
    const oldInline = previousProperties['Policies'] as
      | Array<{ PolicyName: string; PolicyDocument: unknown }>
      | undefined;
    const preparedRespells = await prepareInlineRespells(
      newInline,
      oldInline,
      readUserPolicy.call(this, physicalId),
      v
    );
    const groupDiff = diffPrincipalNames(groups.next.Groups, groups.prev.Groups);
    const skipRemoval = await compareMembershipWrites({
      client: this.iamClient,
      owner: { label: 'IAM user', resourceType, membership: true },
      logicalId,
      physicalId,
      adds: groupDiff.added.map((g) => [['group', g] as const]),
      removes: groupDiff.removed.map((g) => [['group', g] as const]),
      operation: 'update',
      warn: (message) => log.warn(message),
    });

    const newPath = pathToSend(
      properties,
      previousProperties,
      replay,
      (message) => log.warn(message),
      `IAM user ${v(physicalId)}`
    );
    const pathMoved = newPath !== undefined;
    if (pathMoved) {
      await this.iamClient.send(new UpdateUserCommand({ UserName: physicalId, NewPath: newPath }));
      log.debug(`Moved user ${v(physicalId)} to path ${v(newPath)}`);
    }

    await this.applyUserTagDiff(
      physicalId,
      resourceType,
      logicalId,
      previousProperties['Tags'],
      properties['Tags'],
      log
    );

    const newPermBoundary = properties['PermissionsBoundary'] as string | undefined;
    const oldPermBoundary = previousProperties['PermissionsBoundary'] as string | undefined;
    if (newPermBoundary !== oldPermBoundary) {
      if (newPermBoundary) {
        await this.iamClient.send(
          new PutUserPermissionsBoundaryCommand({
            UserName: physicalId,
            PermissionsBoundary: newPermBoundary,
          })
        );
        log.debug(`Updated permissions boundary on user ${v(physicalId)}`);
      } else if (oldPermBoundary) {
        await this.iamClient.send(
          new DeleteUserPermissionsBoundaryCommand({ UserName: physicalId })
        );
        recordOwnWriteRemoval(USER_TYPE, physicalId, 'PermissionsBoundary', oldPermBoundary);
        log.debug(`Removed permissions boundary from user ${v(physicalId)}`);
      }
    }

    const newLoginProfile = properties['LoginProfile'] as LoginProfileBag | undefined;
    // A live baseline spells a missing profile `null`.
    const oldLoginProfile = (previousProperties['LoginProfile'] ?? undefined) as
      | LoginProfileBag
      | undefined;
    const resetFlag =
      newLoginProfile &&
      passwordResetRequiredToSend(
        newLoginProfile,
        oldLoginProfile,
        replay,
        (message) => log.warn(message),
        `IAM user ${v(physicalId)}`
      );
    const duration =
      newLoginProfile && maxSigninSessionDurationToSend(newLoginProfile, oldLoginProfile);
    const passwordChanged =
      newLoginProfile != null &&
      oldLoginProfile != null &&
      loginPasswordChanged(newLoginProfile, oldLoginProfile, changedProperties);
    if (newLoginProfile && !oldLoginProfile) {
      const startMs = Date.now();
      await acceptingOwnReplay(
        new CreateLoginProfileCommand({
          UserName: physicalId,
          Password: newLoginProfile.Password,
          PasswordResetRequired: resetFlag?.value,
          ...duration?.members,
        }),
        (command) => this.iamClient.send(command),
        // Not a profile a person made before this call.
        async (error) => {
          if (!isEntityAlreadyExists(error)) return false;
          const live = await this.iamClient
            .send(new GetLoginProfileCommand({ UserName: physicalId }))
            .catch(() => undefined);
          return isInsideWindow(live?.LoginProfile?.CreateDate, windowSince(startMs));
        }
      );
      log.debug(`Created login profile for user ${v(physicalId)}`);
      noteUndeclaredResetFlagSent(physicalId, newLoginProfile, resetFlag?.value);
    } else if (
      newLoginProfile &&
      oldLoginProfile &&
      resetFlag &&
      duration &&
      (passwordChanged || resetFlag.changed || duration.changed)
    ) {
      await this.iamClient.send(
        new UpdateLoginProfileCommand({
          UserName: physicalId,
          ...(passwordChanged && { Password: newLoginProfile.Password }),
          ...(resetFlag.value !== undefined && {
            PasswordResetRequired: resetFlag.value,
          }),
          ...duration.members,
        })
      );
      log.debug(`Updated login profile for user ${v(physicalId)}`);
      noteUndeclaredResetFlagSent(physicalId, newLoginProfile, resetFlag.value);
    } else if (!newLoginProfile && oldLoginProfile) {
      try {
        await this.iamClient.send(new DeleteLoginProfileCommand({ UserName: physicalId }));
        log.debug(`Deleted login profile for user ${v(physicalId)}`);
      } catch (error) {
        if (!(error instanceof NoSuchEntityException)) {
          throw error;
        }
      }
      recordOwnWriteRemoval(USER_TYPE, physicalId, 'LoginProfile', 'LoginProfile');
    }

    await this.updateUserManagedPolicies(
      physicalId,
      properties['ManagedPolicyArns'] as string[] | undefined,
      previousProperties['ManagedPolicyArns'] as string[] | undefined,
      log
    );

    const skippedGroups = new Set(
      groupDiff.removed.filter((g) => skipRemoval([['group', g]])).map((g) => g.toLowerCase())
    );
    await this.updateUserGroups(
      physicalId,
      groups.next.Groups,
      groups.prev.Groups?.filter((g) => !skippedGroups.has(g.toLowerCase())),
      log
    );

    await this.updateUserInlinePolicies(
      physicalId,
      newInline,
      oldInline,
      log,
      claimed,
      preparedRespells
    );

    const getUserResponse =
      (pathMoved ? undefined : ownRead) ??
      (await this.iamClient.send(new GetUserCommand({ UserName: physicalId })));

    return {
      physicalId,
      wasReplaced: false,
      attributes: {
        Arn: getUserResponse.User?.Arn,
        ...definedAttributes({
          UserId: userOrGroupIdentityToken(getUserResponse.User?.UserId),
        }),
      },
    };
  } catch (error) {
    if (error instanceof RecordedIdentityError) throw error;
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapMaskedError(
      log.mask,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to update IAM user ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}

export async function applyUserTagDiff(
  this: IAMUserGroupProvider,
  userName: string,
  resourceType: string,
  logicalId: string,
  oldTagsRaw: unknown,
  newTagsRaw: unknown,
  log: MaskedLogSinks
): Promise<void> {
  const { value: v } = log;
  const plan = planTagDiff(oldTagsRaw, newTagsRaw);
  const tagWarning = tagPlanWarning(plan, resourceType, logicalId);
  if (tagWarning !== undefined) {
    log.warn(tagWarning);
  }
  const tagsToAdd = [...plan.set].map(([Key, Value]) => ({ Key, Value }));
  const tagsToRemove = plan.remove;

  if (tagsToRemove.length > 0) {
    await this.iamClient.send(new UntagUserCommand({ UserName: userName, TagKeys: tagsToRemove }));
    for (const key of tagsToRemove) recordOwnWriteRemoval(USER_TYPE, userName, 'Tags', key);
    log.debug(`Removed ${tagsToRemove.length} tag(s) from IAM user ${v(userName)}`);
  }
  noteTagsNotSent(USER_TYPE, userName, newTagsRaw, plan.set);
  if (tagsToAdd.length > 0) {
    await this.iamClient.send(new TagUserCommand({ UserName: userName, Tags: tagsToAdd }));
    log.debug(`Added/updated ${tagsToAdd.length} tag(s) on IAM user ${v(userName)}`);
  }
}

export async function updateUserManagedPolicies(
  this: IAMUserGroupProvider,
  userName: string,
  newPolicies: string[] | undefined,
  oldPolicies: string[] | undefined,
  log: MaskedLogSinks
): Promise<void> {
  const { value: v } = log;
  const { added, removed } = diffPrincipalNames(newPolicies, oldPolicies);

  for (const policyArn of added) {
    throwIfDeadlineExpired();
    await this.iamClient.send(
      new AttachUserPolicyCommand({
        UserName: userName,
        PolicyArn: policyArn,
      })
    );
    log.debug(`Attached managed policy ${v(policyArn)} to user ${v(userName)}`);
  }

  for (const policyArn of removed) {
    throwIfDeadlineExpired();
    try {
      await this.iamClient.send(
        new DetachUserPolicyCommand({
          UserName: userName,
          PolicyArn: policyArn,
        })
      );
      log.debug(`Detached managed policy ${v(policyArn)} from user ${v(userName)}`);
    } catch (error) {
      if (!(error instanceof NoSuchEntityException)) {
        throw error;
      }
    }
    recordOwnWriteRemoval(USER_TYPE, userName, 'ManagedPolicyArns', policyArn);
  }
}

export async function updateUserGroups(
  this: IAMUserGroupProvider,
  userName: string,
  newGroups: string[] | undefined,
  oldGroups: string[] | undefined,
  log: MaskedLogSinks
): Promise<void> {
  const { value: v } = log;
  const { added, removed } = diffPrincipalNames(newGroups, oldGroups);

  for (const groupName of added) {
    throwIfDeadlineExpired();
    await this.iamClient.send(
      new AddUserToGroupCommand({
        UserName: userName,
        GroupName: groupName,
      })
    );
    log.debug(`Added user ${v(userName)} to group ${v(groupName)}`);
  }

  for (const groupName of removed) {
    throwIfDeadlineExpired();
    try {
      await this.iamClient.send(
        new RemoveUserFromGroupCommand({
          UserName: userName,
          GroupName: groupName,
        })
      );
      log.debug(`Removed user ${v(userName)} from group ${v(groupName)}`);
    } catch (error) {
      if (!(error instanceof NoSuchEntityException)) {
        throw error;
      }
    }
    recordOwnWriteRemoval(USER_TYPE, userName, 'Groups', groupName);
  }
}

export async function updateUserInlinePolicies(
  this: IAMUserGroupProvider,
  userName: string,
  newPolicies: Array<{ PolicyName: string; PolicyDocument: unknown }> | undefined,
  oldPolicies: Array<{ PolicyName: string; PolicyDocument: unknown }> | undefined,
  log: MaskedLogSinks,
  claimed: InlinePolicyClaimed | undefined,
  preparedRespells?: Map<string, PreparedRespell>
): Promise<void> {
  const { value: v } = log;
  const newMap = new Map((newPolicies || []).map((p) => [p.PolicyName, p.PolicyDocument]));
  const oldMap = new Map((oldPolicies || []).map((p) => [p.PolicyName, p.PolicyDocument]));
  const plan = planInlinePolicyNames(newMap.keys(), oldMap.keys());

  const prepared =
    preparedRespells ??
    (await prepareInlineRespells(newPolicies, oldPolicies, readUserPolicy.call(this, userName), v));
  for (const [policyName, policyDoc] of newMap) {
    throwIfDeadlineExpired();
    const policyDocument = typeof policyDoc === 'string' ? policyDoc : JSON.stringify(policyDoc);
    await putRespelledInlinePolicy({
      what: `IAM user ${userName} inline policy ${policyName} respell`,
      newName: policyName,
      newDocument: policyDocument,
      prepared: prepared.get(policyName)!,
      remove: (name) =>
        this.iamClient.send(new DeleteUserPolicyCommand({ UserName: userName, PolicyName: name })),
      put: (name, document) =>
        this.iamClient.send(
          new PutUserPolicyCommand({
            UserName: userName,
            PolicyName: name,
            PolicyDocument: document,
          })
        ),
      debug: (message) => log.debug(message),
      warn: (message) => log.warn(message),
      v,
    });
    log.debug(`Updated inline policy ${v(policyName)} on user ${v(userName)}`);
  }

  for (const policyName of plan.removed) {
    throwIfDeadlineExpired();
    if (claimed?.('user', userName, policyName) === true) {
      log.debug(
        `Kept inline policy ${v(policyName)} on user ${v(userName)}: another resource of this deploy or rollback wrote it`
      );
      continue;
    }
    try {
      throwIfDeadlineExpired();
      await this.iamClient.send(
        new DeleteUserPolicyCommand({
          UserName: userName,
          PolicyName: policyName,
        })
      );
      log.debug(`Deleted inline policy ${v(policyName)} from user ${v(userName)}`);
    } catch (error) {
      if (!(error instanceof NoSuchEntityException)) {
        throw error;
      }
    }
    recordOwnWriteRemoval(USER_TYPE, userName, 'Policies', policyName);
  }
}

type LoginProfileBag = {
  Password?: string;
  PasswordResetRequired?: boolean;
  MaxSigninSessionDuration?: unknown;
};

/**
 * A secret password is recorded as its reference and never equals the desired value, so also
 * require a `changedProperties` entry.
 */
function loginPasswordChanged(
  next: LoginProfileBag,
  previous: LoginProfileBag,
  changedProperties: ReadonlySet<string> | undefined
): boolean {
  if (changedProperties !== undefined && !changedProperties.has('LoginProfile')) return false;
  return (
    next.Password !== undefined &&
    previous.Password !== undefined &&
    next.Password !== previous.Password
  );
}

function refuseLoginProfileWithoutPassword(
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  resourceType: string,
  logicalId: string,
  physicalId: string
): void {
  const next = properties['LoginProfile'] as LoginProfileBag | undefined;
  if (!next || previousProperties['LoginProfile'] || next.Password != null) return;
  throw markNonRetryable(
    new ProvisioningError(
      `Cannot create the login profile of IAM user ${logicalId}: there is no password to send ` +
        '(it is write-only, so a drift readback carries none). An unchanged deploy does not ' +
        'create it either, since the state record still holds the login profile: create it ' +
        'outside cdkd with IAM CreateLoginProfile, or remove LoginProfile from the template, ' +
        'deploy, then add it back and deploy again. If the template declares no LoginProfile ' +
        '(the profile was recorded by drift --accept), record its removal with ' +
        'drift --accept instead.',
      resourceType,
      logicalId,
      physicalId
    )
  );
}

export function readUserPolicy(
  this: IAMUserGroupProvider,
  userName: string
): (policyName: string) => Promise<string | undefined> {
  return async (name) =>
    (await this.iamClient.send(new GetUserPolicyCommand({ UserName: userName, PolicyName: name })))
      .PolicyDocument;
}
