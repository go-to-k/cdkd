import type { IAMUserGroupProvider } from '../iam-user-group-provider.js';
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

export async function deleteUser(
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

  try {
    try {
      const readUser = async () => {
        const user = (await this.iamClient.send(new GetUserCommand({ UserName: physicalId }))).User;
        hadBoundary = user?.PermissionsBoundary !== undefined;
        // IAM user names are case-insensitive and `GetUser` returns the stored spelling.
        return user?.UserName?.toLowerCase() === physicalId.toLowerCase() ? user.UserId : undefined;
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
    const keyIds = await listAllAccessKeyIds.call(this, physicalId);
    if (keyIds === undefined) {
      log.debug(`User ${v(physicalId)} is gone before its keys were listed, skipping deletion`);
      return;
    }
    const skip = await userAccessKeysDeleteSkip(physicalId, keyIds, log);
    if (skip !== undefined) return skip;
    // Only keys of the checked listing: one created since makes DeleteUser fail instead.
    for (const keyId of keyIds) {
      throwIfDeadlineExpired();
      try {
        await this.iamClient.send(
          new DeleteAccessKeyCommand({ UserName: physicalId, AccessKeyId: keyId })
        );
        progress.stripped = true;
        log.debug(
          `Deleted access key ${keyId} of user ${v(physicalId)}, which no cdkd state records`
        );
      } catch (error) {
        if (!(error instanceof NoSuchEntityException)) throw error;
      }
    }

    await this.removeUserFromAllGroups(physicalId, log, progress);

    await this.detachAllUserPolicies(physicalId, log, progress);

    await this.deleteAllUserInlinePolicies(physicalId, log, progress);

    try {
      await this.iamClient.send(new DeleteLoginProfileCommand({ UserName: physicalId }));
      progress.stripped = true;
      log.debug(`Deleted login profile for user ${v(physicalId)}`);
    } catch (error) {
      if (!(error instanceof NoSuchEntityException)) {
        throw error;
      }
    }

    try {
      await this.iamClient.send(new DeleteUserPermissionsBoundaryCommand({ UserName: physicalId }));
      if (hadBoundary) progress.stripped = true;
    } catch (error) {
      if (!(error instanceof NoSuchEntityException)) {
        throw error;
      }
    }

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
