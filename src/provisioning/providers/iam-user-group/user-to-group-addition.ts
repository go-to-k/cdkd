import type { IAMUserGroupProvider } from '../iam-user-group-provider.js';
import {
  AddUserToGroupCommand,
  RemoveUserFromGroupCommand,
  NoSuchEntityException,
} from '@aws-sdk/client-iam';
import { ProvisioningError } from '../../../utils/error-handler.js';
import type { DeleteContext } from '../../region-check.js';
import {
  orphanRecordRemedy,
  recordNamesAnother,
  stateOrphanRecordRemedy,
} from '../../state-orphan-remedy.js';
import { createMaskedLogSinks, type MaskedLogSinks } from '../../masked-retry-logger.js';
import { markDeleteStarted } from '../../delete-started.js';
import {
  holderShown,
  memberHeldElsewhere,
  membersHeldBySurvivors,
} from '../../surviving-holders.js';
import { inMemberTurn } from '../../member-turn.js';
import { diffPrincipalNames, readPrincipalLists } from '../../iam-policy-targets.js';
import {
  isResolvableSecretPrincipalList,
  holdsUnprovenSecretPrincipalToken,
  resolveSecretDerivedPrincipals,
} from '../../secret-principal-resolution.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { injectiveKey } from '../../../state/record-keys.js';
import type {
  ResourceCreateResult,
  ResourceUpdateResult,
  ResourceDeleteResult,
} from '../../../types/resource.js';
import {
  redactedDeleteAddressFields,
  redactedDeleteAddressSkip,
} from '../../redacted-delete-address.js';
import {
  MEMBERSHIP_NO_PROPERTIES_SKIP_REASON,
  MEMBERSHIP_MISSING_FIELDS_SKIP_REASON,
  MEMBERSHIP_MALFORMED_USERS_SKIP_REASON,
  MEMBERSHIP_SECRET_USER_NOT_MEMBER_SKIP_REASON,
  membershipSecretDerivedRepair,
  readPrincipalSides,
  DEPLOY_SKIP_CAVEAT,
} from './shared.js';
import { RecordedIdentityError } from '../../recorded-identity.js';
import {
  compareMembershipWrites,
  type MembershipPrincipals,
  type PolicyOwner,
} from '../iam-policy/principal-identity.js';
import { throwIfDeadlineExpired } from '../../../deployment/resource-deadline.js';

const MEMBERSHIP_OWNER: PolicyOwner = {
  label: 'IAM UserToGroupAddition',
  resourceType: 'AWS::IAM::UserToGroupAddition',
  membership: true,
};
const membershipKey = (group: string | undefined, user: string): string =>
  JSON.stringify([group?.toLowerCase(), user.toLowerCase()]);

const membership = (group: string, user: string): MembershipPrincipals => [
  ['group', group],
  ['user', user],
];

export function userToGroupAdditionPreflight(
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>
): { groupName: string; users: string[] } {
  const groupName = properties['GroupName'] as string;
  const read = readPrincipalLists({ Users: properties['Users'] });
  if ('malformed' in read) {
    throw new ProvisioningError(
      `Users of IAM UserToGroupAddition ${logicalId} is not a list of IAM user names — no ` +
        `user was added to the group`,
      resourceType,
      logicalId
    );
  }
  const users = read.lists.Users;

  if (!groupName) {
    throw new ProvisioningError(`GroupName is required for ${logicalId}`, resourceType, logicalId);
  }
  if (!users || users.length === 0) {
    throw new ProvisioningError(`Users is required for ${logicalId}`, resourceType, logicalId);
  }
  return { groupName, users };
}

export async function createUserToGroupAddition(
  this: IAMUserGroupProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  log: MaskedLogSinks
): Promise<ResourceCreateResult> {
  const { value: v } = log;
  log.debug(`Creating IAM UserToGroupAddition ${logicalId}`);

  const { groupName, users } = userToGroupAdditionPreflight(logicalId, resourceType, properties);

  try {
    await compareAdditionCreate.call(this, logicalId, groupName, users, log);
    for (const userName of users) {
      throwIfDeadlineExpired();
      await addMember(this, resourceType, logicalId, groupName, userName);
      log.debug(`Added user ${v(userName)} to group ${v(groupName)}`);
    }

    log.debug(`Successfully created IAM UserToGroupAddition ${logicalId}`);

    return {
      physicalId: logicalId,
    };
  } catch (error) {
    throw wrapAdditionCreateError(this, logicalId, resourceType, log, error);
  }
}

async function compareAdditionCreate(
  this: IAMUserGroupProvider,
  logicalId: string,
  groupName: string,
  users: readonly string[],
  log: MaskedLogSinks
): Promise<void> {
  await compareMembershipWrites({
    client: this.iamClient,
    owner: MEMBERSHIP_OWNER,
    logicalId,
    physicalId: logicalId,
    adds: users.map((user) => membership(groupName, user)),
    removes: [],
    operation: 'update',
    warn: (message) => log.warn(message),
  });
}

function wrapAdditionCreateError(
  provider: IAMUserGroupProvider,
  logicalId: string,
  resourceType: string,
  log: MaskedLogSinks,
  error: unknown
): Error {
  if (error instanceof RecordedIdentityError) return error;
  const cause = error instanceof Error ? error : undefined;
  return provider.wrapMaskedError(
    log.mask,
    error,
    (text) =>
      new ProvisioningError(
        `Failed to create IAM UserToGroupAddition ${logicalId}: ${text}`,
        resourceType,
        logicalId,
        undefined,
        cause
      )
  );
}

export async function additionCreateReadChecks(
  this: IAMUserGroupProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  log: MaskedLogSinks
): Promise<void> {
  const { groupName, users } = userToGroupAdditionPreflight(logicalId, resourceType, properties);
  try {
    await compareAdditionCreate.call(this, logicalId, groupName, users, log);
  } catch (error) {
    throw wrapAdditionCreateError(this, logicalId, resourceType, log, error);
  }
}

function addMember(
  provider: IAMUserGroupProvider,
  resourceType: string,
  logicalId: string,
  groupName: string,
  userName: string
): Promise<unknown> {
  return inMemberTurn(
    resourceType,
    membershipKey(groupName, userName),
    () =>
      provider.iamClient.send(
        new AddUserToGroupCommand({ GroupName: groupName, UserName: userName })
      ),
    logicalId
  );
}

function declaredMemberships(properties: Record<string, unknown>): string[] {
  const group = properties['GroupName'];
  const listed = readPrincipalLists({ Users: properties['Users'] });
  if (typeof group !== 'string' || 'malformed' in listed) return [];
  return (listed.lists.Users ?? []).map((user) => membershipKey(group, user));
}

export async function updateUserToGroupAddition(
  this: IAMUserGroupProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  log: MaskedLogSinks
): Promise<ResourceUpdateResult> {
  const { value: v } = log;
  log.debug(`Updating IAM UserToGroupAddition ${logicalId}`);

  const users = await readPrincipalSides({
    desired: { Users: properties['Users'] },
    recorded: { Users: previousProperties['Users'] },
    subject: 'IAM UserToGroupAddition',
    nothingDone: 'no user was added to or removed from a group',
    names: 'user names',
    secretDerivedRepair: membershipSecretDerivedRepair(),
    resourceType,
    logicalId,
    physicalId,
  });
  const groupName = properties['GroupName'] as string;
  const newUsers = new Set(users.next.Users ?? []);
  const oldGroupName = previousProperties['GroupName'] as string;
  const oldUsers = new Set(users.prev.Users ?? []);
  const groupMoved =
    Boolean(oldGroupName) && oldGroupName.toLowerCase() !== groupName?.toLowerCase();
  const { added, removed } = diffPrincipalNames(users.next.Users, users.prev.Users);

  try {
    const skipRemoval = await compareMembershipWrites({
      client: this.iamClient,
      owner: MEMBERSHIP_OWNER,
      logicalId,
      physicalId,
      adds: (groupMoved ? [...newUsers] : added).map((user) => membership(groupName, user)),
      removes: (groupMoved ? [...oldUsers] : removed).map((user) =>
        membership(groupMoved ? oldGroupName : groupName, user)
      ),
      operation: 'update',
      warn: (message) => log.warn(message),
    });
    const removeUnlessHeld = (group: string, user: string): Promise<boolean> =>
      inMemberTurn(resourceType, membershipKey(group, user), async () => {
        const holder = memberHeldElsewhere(
          resourceType,
          logicalId,
          membershipKey(group, user),
          declaredMemberships
        );
        if (holder !== undefined) {
          this.logger.info(
            log.mask(
              safeMsg`UserToGroupAddition ${logicalId}: ${holder} of this stack also adds ${v(user)} to ${v(group)}, so the membership was left in place`
            )
          );
          return false;
        }
        try {
          await this.iamClient.send(
            new RemoveUserFromGroupCommand({ GroupName: group, UserName: user })
          );
          return true;
        } catch (error) {
          if (error instanceof NoSuchEntityException) return false;
          throw error;
        }
      });
    if (groupMoved) {
      for (const userName of oldUsers) {
        throwIfDeadlineExpired();
        if (skipRemoval(membership(oldGroupName, userName))) continue;
        await removeUnlessHeld(oldGroupName, userName);
      }
      for (const userName of newUsers) {
        throwIfDeadlineExpired();
        await addMember(this, resourceType, logicalId, groupName, userName);
      }
    } else {
      for (const userName of added) {
        throwIfDeadlineExpired();
        await addMember(this, resourceType, logicalId, groupName, userName);
        log.debug(`Added user ${v(userName)} to group ${v(groupName)}`);
      }
      for (const userName of removed) {
        throwIfDeadlineExpired();
        if (skipRemoval(membership(groupName, userName))) continue;
        if (await removeUnlessHeld(groupName, userName)) {
          log.debug(`Removed user ${v(userName)} from group ${v(groupName)}`);
        }
      }
    }

    return {
      physicalId,
      wasReplaced: false,
    };
  } catch (error) {
    if (error instanceof RecordedIdentityError) throw error;
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapMaskedError(
      log.mask,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to update IAM UserToGroupAddition ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}

export async function deleteUserToGroupAddition(
  this: IAMUserGroupProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties?: Record<string, unknown>,
  context?: DeleteContext
): Promise<void | ResourceDeleteResult> {
  // Missing GroupName/Users is corrupt state, so 'skipped'; an empty `Users: []` is valid and
  // stays 'deleted'.
  this.logger.debug(`Deleting IAM UserToGroupAddition ${logicalId}`);

  if (!properties) {
    this.logger.warn(
      `No properties for UserToGroupAddition ${logicalId}, skipping deletion — GroupName and ` +
        `Users are both required to call RemoveUserFromGroup, so no AWS call is issued and ` +
        `the group memberships are LEFT IN PLACE, UNLESS the group or the users are ` +
        `themselves part of this stack (their own deletes remove exactly these memberships, ` +
        `and then only the cdkd record is stale — clear it with ` +
        `${stateOrphanRecordRemedy(context, logicalId)}). ` +
        `Otherwise restore the record's properties in state.json and re-run, or remove the ` +
        `users from the group by hand. ${DEPLOY_SKIP_CAVEAT}`
    );
    return { outcome: 'skipped', reason: MEMBERSHIP_NO_PROPERTIES_SKIP_REASON };
  }

  const groupName = properties['GroupName'] as string;
  const recordedUsers = properties['Users'] as string[];

  if (!groupName || !recordedUsers) {
    this.logger.warn(
      `Missing GroupName or Users for ${logicalId}, skipping deletion — both are required to ` +
        `call RemoveUserFromGroup, so no AWS call is issued and the group memberships are ` +
        `LEFT IN PLACE, UNLESS the group or the users are themselves part of this stack ` +
        `(their own deletes remove exactly these memberships, and then only the cdkd record ` +
        `is stale — clear it with ${stateOrphanRecordRemedy(context, logicalId)}). ` +
        `Otherwise restore them in ` +
        `state.json and re-run, or remove the users from the group by hand. ` +
        `${DEPLOY_SKIP_CAVEAT}`
    );
    return { outcome: 'skipped', reason: MEMBERSHIP_MISSING_FIELDS_SKIP_REASON };
  }

  const redactedGroup = redactedDeleteAddressSkip(
    this.logger,
    logicalId,
    'UserToGroupAddition',
    redactedDeleteAddressFields({ GroupName: properties['GroupName'] }),
    context
  );
  if (redactedGroup) return redactedGroup;

  const read = readPrincipalLists({ Users: properties['Users'] });
  let users: string[] | undefined = 'malformed' in read ? undefined : read.lists.Users;
  let mask: (text: string) => string = (text) => text;
  let maskError: <T>(error: T) => T = (error) => error;
  let resolvedNames: ReadonlySet<string> = new Set();
  const memo = context?.resolveSecretDerivedPrincipals?.retryMemo;
  const optIn = context?.resolveSecretDerivedPrincipals;
  const resolutionAttempted =
    'malformed' in read &&
    optIn !== undefined &&
    isResolvableSecretPrincipalList(properties['Users']);
  if (resolutionAttempted) {
    const reused = memo?.resolved;
    const resolved =
      reused ??
      (await resolveSecretDerivedPrincipals(
        { Users: properties['Users'] },
        context?.expectedRegion,
        {
          regions: optIn.importedProducerRegions,
          complete: optIn.producerRegionsIncomplete !== true,
        },
        optIn.recordedRegions,
        undefined,
        optIn.recordedTrims
      ));
    if (resolved && memo) memo.resolved = resolved;
    if (resolved?.lists['Users'] !== undefined) {
      users = resolved.lists['Users'];
      mask = resolved.mask;
      maskError = resolved.maskError;
      resolvedNames = resolved.resolvedNames['Users'] ?? new Set();
      if (reused === undefined) {
        this.logger.warn(
          safeMsg`UserToGroupAddition ${logicalId}: the recorded Users holds a secret reference, resolved to the users the secret names NOW. If its value changed since they were added, a user only the OLD value named stays in the group (remove it by hand), and a user only the CURRENT value names is removed even if it joined from elsewhere.`
        );
      }
    }
  }
  if ('malformed' in read && users === undefined) {
    const repair =
      read.secretDerived.length > 0
        ? 'The recorded Users is secret-derived (cdkd keeps the dynamic reference or its mask ' +
          'in state), so do not write the name into state.json' +
          (resolutionAttempted
            ? optIn?.producerRegionsIncomplete === true &&
              holdsUnprovenSecretPrincipalToken(properties['Users'], optIn.recordedRegions)
              ? '; this nested stack was destroyed without its parent, so a reference with ' +
                "no recorded region is not resolved (it may name the parent's region): " +
                'destroy it through its top-level stack, or'
              : '; cdkd could not resolve the reference (its region, access to it, or its value), ' +
                'so fix that and re-run, or'
            : ':') +
          ' cdkd will keep skipping this record. Remove the users from the group by hand, then ' +
          `drop this record with ${stateOrphanRecordRemedy(context, logicalId)}.`
        : 'Repair the recorded Users in state.json to a list of user names and re-run, or ' +
          'remove the users from the group by hand.';
    this.logger.warn(
      safeMsg`The state record for UserToGroupAddition ${logicalId} holds a Users that is not a list of IAM user names — skipping deletion rather than guessing which users it names. No AWS call is issued, so the group memberships are LEFT IN PLACE, UNLESS the group or the users are themselves part of this stack (their own deletes remove exactly these memberships, and then only the cdkd record is stale — clear it with ${stateOrphanRecordRemedy(context, logicalId)}). ${repair} ${DEPLOY_SKIP_CAVEAT}`
    );
    return { outcome: 'skipped', reason: MEMBERSHIP_MALFORMED_USERS_SKIP_REASON };
  }

  // `RemoveUserFromGroup` succeeds for a non-member, so read membership first: a rotated secret
  // may leave the old user in the group.
  let secretUserNotMember = false;
  let removedAny = false;
  // `AddUserToGroup` succeeds for an existing member, so two records can name one membership; keep
  // it if a survivor names it.
  const held = membersHeldBySurvivors(resourceType, logicalId, (record) =>
    declaredMemberships(record.properties ?? {})
  );
  const keptFor = (user: string): string | undefined => held.get(membershipKey(groupName, user));
  for (const user of users ?? []) {
    const holder = keptFor(user);
    if (holder !== undefined) {
      this.logger.info(
        mask(
          safeMsg`UserToGroupAddition ${logicalId}: ${holderShown(holder)} also adds ${user} to ${groupName}, so the membership was left in place`
        )
      );
    }
  }
  users = users?.filter((user) => keptFor(user) === undefined);
  try {
    await compareMembershipWrites({
      client: this.iamClient,
      owner: MEMBERSHIP_OWNER,
      logicalId,
      physicalId,
      adds: [],
      removes: (users ?? []).map((user) => membership(groupName, user)),
      operation: 'delete',
      context,
      warn: (message) => this.logger.warn(mask(message)),
    });
    for (const userName of users ?? []) {
      throwIfDeadlineExpired();
      if (
        resolvedNames.has(userName) &&
        memo?.detached.has(injectiveKey('Users', userName)) !== true
      ) {
        let isMember: boolean;
        try {
          const wanted = groupName.toLowerCase();
          isMember = (await this.readLiveGroups(userName)).some((g) => g.toLowerCase() === wanted);
        } catch (error) {
          if (!(error instanceof NoSuchEntityException)) throw error;
          isMember = false;
        }
        if (!isMember) {
          secretUserNotMember = true;
          continue;
        }
      }
      try {
        throwIfDeadlineExpired();
        await this.iamClient.send(
          new RemoveUserFromGroupCommand({
            GroupName: groupName,
            UserName: userName,
          })
        );
        removedAny = true;
        if (resolvedNames.has(userName)) memo?.detached.add(injectiveKey('Users', userName));
        this.logger.debug(`Removed user ${mask(userName)} from group ${groupName}`);
      } catch (error) {
        if (!(error instanceof NoSuchEntityException)) {
          throw error;
        }
        if (
          resolvedNames.has(userName) &&
          memo?.detached.has(injectiveKey('Users', userName)) !== true
        ) {
          secretUserNotMember = true;
        }
      }
    }

    if (secretUserNotMember) {
      this.logger.warn(
        safeMsg`UserToGroupAddition ${logicalId}: a user the secret's CURRENT value names is not in the group. The value may have rotated since the membership was added, so a user only the OLD value named may still be a member; or an earlier cdkd run already removed it, or that user was deleted first. ${recordNamesAnother(context) ? 'Remove' : 'The record is KEPT rather than read as deleted: remove'} any old user from the group by hand (the users the current value names are done), then drop this record with ${orphanRecordRemedy(context, logicalId)}.`
      );
      return { outcome: 'skipped', reason: MEMBERSHIP_SECRET_USER_NOT_MEMBER_SKIP_REASON };
    }
    this.logger.debug(`Successfully deleted IAM UserToGroupAddition ${logicalId}`);
  } catch (error) {
    // An SDK error can quote a secret-resolved principal name: mask the whole chain, cause
    // included.
    if (error instanceof RecordedIdentityError) throw error;
    const cause = error instanceof Error ? error : undefined;
    const opMask = createMaskedLogSinks(this.logger, context?.maskSecrets).mask;
    const failure = this.wrapMaskedError(
      (text) => mask(opMask(text)),
      error,
      (text) =>
        new ProvisioningError(
          `Failed to delete IAM UserToGroupAddition ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
    throw maskError(removedAny ? markDeleteStarted(failure) : failure);
  }
}
