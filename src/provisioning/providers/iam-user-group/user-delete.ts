import type { IAMUserGroupProvider } from '../iam-user-group-provider.js';
import { createdAccessKeysOf } from '../../iam-user-key-lock.js';
import {
  DeleteUserCommand,
  GetUserCommand,
  DetachUserPolicyCommand,
  ListAttachedUserPoliciesCommand,
  DeleteUserPolicyCommand,
  ListUserPoliciesCommand,
  RemoveUserFromGroupCommand,
  ListGroupsForUserCommand,
  DeleteLoginProfileCommand,
  ListAccessKeysCommand,
  DeleteAccessKeyCommand,
  NoSuchEntityException,
  DeleteUserPermissionsBoundaryCommand,
} from '@aws-sdk/client-iam';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { assertRegionMatch, type DeleteContext } from '../../region-check.js';
import { createMaskedLogSinks, type MaskedLogSinks } from '../../masked-retry-logger.js';
import { markDeleteStarted, type DeleteProgress } from '../../delete-started.js';
import { markNotGone } from '../../not-gone.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { assertRecordedIdentity, RecordedIdentityError } from '../../recorded-identity.js';
import { throwIfDeadlineExpired } from '../../../deployment/resource-deadline.js';
import { userAccessKeysDeleteSkip } from '../../held-key-delete-guard.js';
import { accessKeyPageGap } from '../iam-access-key/held-read.js';
import type { ResourceDeleteResult } from '../../../types/resource.js';
import { withIamUserKeyLock } from '../../iam-user-key-lock.js';

// A full listing the Cloud Control route took under the user's key lock, for its hand-off.
const listedUnderLock = new Map<string, string[]>();

/** Deletes the user under its key lock: no key this run creates can land between list and strip. */
export function deleteUser(
  this: IAMUserGroupProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  context?: DeleteContext
): Promise<void | ResourceDeleteResult> {
  return withIamUserKeyLock(physicalId, () =>
    deleteLockedUser.call(this, logicalId, physicalId, resourceType, context)
  );
}

async function deleteLockedUser(
  this: IAMUserGroupProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  context?: DeleteContext
): Promise<void | ResourceDeleteResult> {
  const log = createMaskedLogSinks(this.logger, context?.maskSecrets);
  const { value: v } = log;
  log.debug(`Deleting IAM user ${logicalId}: ${v(physicalId)}`);
  const progress: DeleteProgress = { stripped: false };
  let hadBoundary = false;
  let userId: string | undefined;

  try {
    try {
      const readUser = async () => {
        const user = (await this.iamClient.send(new GetUserCommand({ UserName: physicalId }))).User;
        hadBoundary = user?.PermissionsBoundary !== undefined;
        // IAM user names are case-insensitive and `GetUser` returns the stored spelling.
        // Every read replaces `userId`: later checks compare against the read the identity check
        // accepted.
        userId =
          user?.UserName?.toLowerCase() === physicalId.toLowerCase() ? user.UserId : undefined;
        return userId;
      };
      await assertRecordedIdentity({
        label: 'IAM user',
        resourceType,
        logicalId,
        physicalId,
        liveId: await readUser(),
        reread: readUser,
        context,
      });
    } catch (error) {
      if (error instanceof NoSuchEntityException) {
        const clientRegion = await this.iamClient.config.region();
        assertRegionMatch(
          clientRegion,
          context?.expectedRegion,
          resourceType,
          logicalId,
          physicalId
        );
        // A key this run created on the user contradicts the read: the user may still exist.
        const created = createdAccessKeysOf(physicalId);
        if (created.length > 0) return userAccessKeysDeleteSkip(physicalId, created, log);
        if (context?.failedCreateOrphan === true) {
          this.logger.info(
            safeMsg`  IAM user ${physicalId} (${logicalId}), which a failed deploy created, is already gone; nothing to delete`
          );
        } else {
          log.debug(`User ${v(physicalId)} does not exist, skipping deletion`);
        }
        return;
      }
      throw error;
    }

    // Before any strip: a key a cdkd state records, or an unreadable state, refuses the delete.
    const prior = listedUnderLock.get(physicalId);
    listedUnderLock.delete(physicalId);
    const listed = prior ?? (await listAllAccessKeyIds.call(this, physicalId));
    // IAM's listing can lag a key this run just created: it counts, listed or not, and a
    // NoSuchEntity listing contradicting it proves no user gone.
    const created = createdAccessKeysOf(physicalId);
    if (listed === undefined && created.length === 0) {
      log.debug(`User ${v(physicalId)} is gone before its keys were listed, skipping deletion`);
      return;
    }
    const keyIds = [...new Set([...(listed ?? []), ...created])];
    const skip = await userAccessKeysDeleteSkip(physicalId, keyIds, log);
    if (skip !== undefined) return skip;
    // The bucket scan is long: the name may now hold another user, which nothing here may touch.
    const scanned = keyIds.length > 0;
    if (scanned && !(await sameUser.call(this, physicalId, userId))) return;

    await this.removeUserFromAllGroups(physicalId, log, progress);

    await this.detachAllUserPolicies(physicalId, log, progress);

    await this.deleteAllUserInlinePolicies(physicalId, log, progress);

    throwIfDeadlineExpired();
    try {
      await this.iamClient.send(new DeleteLoginProfileCommand({ UserName: physicalId }));
      progress.stripped = true;
      log.debug(`Deleted login profile for user ${v(physicalId)}`);
    } catch (error) {
      if (!(error instanceof NoSuchEntityException)) {
        throw error;
      }
    }

    if (scanned) {
      const late = await stripUnrecordedKeys.call(this, physicalId, userId, keyIds, log, progress);
      if (late === 'gone') return;
      if (late !== undefined) return late;
      if (!(await sameUser.call(this, physicalId, userId))) return;
    }

    throwIfDeadlineExpired();
    try {
      await this.iamClient.send(new DeleteUserPermissionsBoundaryCommand({ UserName: physicalId }));
      if (hadBoundary) progress.stripped = true;
    } catch (error) {
      if (!(error instanceof NoSuchEntityException)) {
        throw error;
      }
    }

    throwIfDeadlineExpired();
    await this.iamClient.send(new DeleteUserCommand({ UserName: physicalId }));

    log.debug(`Successfully deleted IAM user ${logicalId}`);
  } catch (error) {
    if (error instanceof RecordedIdentityError) throw error;
    const cause = error instanceof Error ? error : undefined;
    const failure = this.wrapMaskedError(
      log.mask,
      error,
      (text) =>
        new ProvisioningError(
          log.mask(`Failed to delete IAM user ${logicalId}: ${text}`),
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
    throw progress.stripped ? markDeleteStarted(failure) : failure;
  }
}

/**
 * Whether `userName` still names the user first read as `userId`: false when it is gone; a
 * different or unreadable UserId refuses, since the next call would act on that other user.
 */
async function sameUser(
  this: IAMUserGroupProvider,
  userName: string,
  userId: string | undefined
): Promise<boolean> {
  throwIfDeadlineExpired();
  let now: string | undefined;
  try {
    now = (await this.iamClient.send(new GetUserCommand({ UserName: userName }))).User?.UserId;
  } catch (error) {
    if (error instanceof NoSuchEntityException) return false;
    throw error;
  }
  if (!userId || !now) {
    throw markNotGone(
      new Error(
        safeMsg`cdkd cannot confirm which IAM user the name ${userName} names (IAM returned no UserId)`
      )
    );
  }
  if (now !== userId) {
    throw markNotGone(
      new Error(
        safeMsg`the IAM user name ${userName} now names another user (its UserId changed during the delete)`
      )
    );
  }
  return true;
}

/**
 * Deletes the keys of the checked listing that no state records, as late as possible: the user
 * and its keys are read again and the bucket re-read first, so a key recorded or a user renamed
 * since the first check is never taken. A key created since makes DeleteUser fail instead.
 */
async function stripUnrecordedKeys(
  this: IAMUserGroupProvider,
  userName: string,
  userId: string | undefined,
  checked: readonly string[],
  log: MaskedLogSinks,
  progress: DeleteProgress
): Promise<'gone' | ResourceDeleteResult | undefined> {
  if (!(await sameUser.call(this, userName, userId))) return 'gone';
  const listed = await listAllAccessKeyIds.call(this, userName);
  if (listed === undefined) return 'gone';
  const keyIds = listed.filter((id) => checked.includes(id));
  if (keyIds.length === 0) return undefined;
  const skip = await userAccessKeysDeleteSkip(userName, keyIds, log, true);
  if (skip !== undefined) return skip;
  for (const keyId of keyIds) {
    throwIfDeadlineExpired();
    try {
      await this.iamClient.send(
        new DeleteAccessKeyCommand({ UserName: userName, AccessKeyId: keyId })
      );
      progress.stripped = true;
      log.debug(
        `Deleted access key ${keyId} of user ${log.value(userName)}, which no cdkd state records`
      );
    } catch (error) {
      if (!(error instanceof NoSuchEntityException)) throw error;
      // The key or the user went: never go on under a name another user now holds.
      if (!(await sameUser.call(this, userName, userId))) return 'gone';
    }
  }
  return undefined;
}

export async function readLiveGroups(
  this: IAMUserGroupProvider,
  userName: string
): Promise<string[]> {
  const groups: string[] = [];
  let marker: string | undefined;
  do {
    const resp = await this.iamClient.send(
      new ListGroupsForUserCommand({ UserName: userName, ...(marker && { Marker: marker }) })
    );
    for (const g of resp.Groups ?? []) if (g.GroupName) groups.push(g.GroupName);
    marker = resp.IsTruncated ? resp.Marker : undefined;
  } while (marker);
  return groups;
}

export async function removeUserFromAllGroups(
  this: IAMUserGroupProvider,
  userName: string,
  log: MaskedLogSinks,
  progress?: DeleteProgress
): Promise<void> {
  const { value: v } = log;
  try {
    const response = await this.iamClient.send(
      new ListGroupsForUserCommand({ UserName: userName })
    );

    const groups = response.Groups || [];
    for (const group of groups) {
      throwIfDeadlineExpired();
      if (group.GroupName) {
        try {
          await this.iamClient.send(
            new RemoveUserFromGroupCommand({
              UserName: userName,
              GroupName: group.GroupName,
            })
          );
          if (progress) progress.stripped = true;
          log.debug(`Removed user ${v(userName)} from group ${v(group.GroupName)}`);
        } catch (error) {
          if (!(error instanceof NoSuchEntityException)) {
            throw error;
          }
        }
      }
    }
  } catch (error) {
    if (error instanceof NoSuchEntityException) {
      return;
    }
    throw error;
  }
}

/** Every key id of `userName`, all pages; `undefined` when the user is gone. Never partial. */
export async function listAllAccessKeyIds(
  this: IAMUserGroupProvider,
  userName: string
): Promise<string[] | undefined> {
  const ids: string[] = [];
  let marker: string | undefined;
  try {
    do {
      const resp = await this.iamClient.send(
        new ListAccessKeysCommand({ UserName: userName, ...(marker && { Marker: marker }) })
      );
      const gap = accessKeyPageGap(resp);
      if (gap !== undefined) {
        throw new Error(`IAM's access key listing of user ${userName} is incomplete: ${gap}`);
      }
      for (const key of resp.AccessKeyMetadata ?? []) ids.push(key.AccessKeyId!);
      marker = resp.IsTruncated === true ? resp.Marker : undefined;
    } while (marker !== undefined);
  } catch (error) {
    // Only the first page's NoSuchEntity means the user is gone; a later one aborts the delete.
    const firstPage = ids.length === 0 && marker === undefined;
    if (error instanceof NoSuchEntityException && firstPage) return undefined;
    // A later page's failure proves nothing gone: never read as an already-deleted user.
    throw firstPage ? error : markNotGone(error);
  }
  return ids;
}

/**
 * Whether a full listing fails to show `userName` has no access keys (a gone user has none); a
 * listing with keys is kept for the hand-off's delete.
 */
export async function mayHoldAccessKeys(
  this: IAMUserGroupProvider,
  userName: string
): Promise<boolean> {
  try {
    const listed = await listAllAccessKeyIds.call(this, userName);
    const created = createdAccessKeysOf(userName);
    // A key this run created goes to the SDK delete whatever IAM's listing answers.
    if (listed === undefined) return created.length > 0;
    const ids = [...new Set([...listed, ...created])];
    if (ids.length === 0) return false;
    listedUnderLock.set(userName, ids);
    return true;
  } catch {
    return true;
  }
}

/** Drops the listing `mayHoldAccessKeys` kept, once its hand-off is over. */
export function forgetKeyListing(this: IAMUserGroupProvider, userName: string): void {
  listedUnderLock.delete(userName);
}

export async function detachAllUserPolicies(
  this: IAMUserGroupProvider,
  userName: string,
  log: MaskedLogSinks,
  progress?: DeleteProgress
): Promise<void> {
  const { value: v } = log;
  try {
    const response = await this.iamClient.send(
      new ListAttachedUserPoliciesCommand({ UserName: userName })
    );

    const policies = response.AttachedPolicies || [];
    for (const policy of policies) {
      throwIfDeadlineExpired();
      if (policy.PolicyArn) {
        try {
          await this.iamClient.send(
            new DetachUserPolicyCommand({
              UserName: userName,
              PolicyArn: policy.PolicyArn,
            })
          );
          if (progress) progress.stripped = true;
          log.debug(`Detached managed policy ${v(policy.PolicyArn)} from user ${v(userName)}`);
        } catch (error) {
          if (!(error instanceof NoSuchEntityException)) {
            throw error;
          }
        }
      }
    }
  } catch (error) {
    if (error instanceof NoSuchEntityException) {
      return;
    }
    throw error;
  }
}

export async function deleteAllUserInlinePolicies(
  this: IAMUserGroupProvider,
  userName: string,
  log: MaskedLogSinks,
  progress?: DeleteProgress
): Promise<void> {
  const { value: v } = log;
  try {
    const response = await this.iamClient.send(new ListUserPoliciesCommand({ UserName: userName }));

    const policyNames = response.PolicyNames || [];
    for (const policyName of policyNames) {
      throwIfDeadlineExpired();
      try {
        await this.iamClient.send(
          new DeleteUserPolicyCommand({
            UserName: userName,
            PolicyName: policyName,
          })
        );
        if (progress) progress.stripped = true;
        log.debug(`Deleted inline policy ${v(policyName)} from user ${v(userName)}`);
      } catch (error) {
        if (!(error instanceof NoSuchEntityException)) {
          throw error;
        }
      }
    }
  } catch (error) {
    if (error instanceof NoSuchEntityException) {
      return;
    }
    throw error;
  }
}
