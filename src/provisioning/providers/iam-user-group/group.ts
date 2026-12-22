import { putRespelledInlinePolicy, type PreparedRespell } from '../iam-policy/respell.js';
import type { IAMUserGroupProvider } from '../iam-user-group-provider.js';
import {
  CreateGroupCommand,
  DeleteGroupCommand,
  GetGroupCommand,
  AttachGroupPolicyCommand,
  DetachGroupPolicyCommand,
  ListAttachedGroupPoliciesCommand,
  PutGroupPolicyCommand,
  DeleteGroupPolicyCommand,
  GetGroupPolicyCommand,
  ListGroupPoliciesCommand,
  RemoveUserFromGroupCommand,
  NoSuchEntityException,
  DeleteConflictException,
  ListGroupsForUserCommand,
  UpdateGroupCommand,
  type Group,
  type User,
  type GetGroupCommandOutput,
} from '@aws-sdk/client-iam';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import {
  assertRegionMatch,
  holderRefusalMask,
  holderRefusalRun,
  type DeleteContext,
} from '../../region-check.js';
import { generateResourceNameWithFallback } from '../../resource-name.js';
import { createMaskedLogSinks, type MaskedLogSinks } from '../../masked-retry-logger.js';
import { pasteableAwsCommand } from '../../replacement-protection-advice.js';
import { markAuxiliaryFailure, markCreatedBeforeFailure } from '../../auxiliary-failure.js';
import { reportCreatedResource, retractCreatedResource } from '../../created-resource-sink.js';
import { iamEntityLeftByThisCreate } from '../iam-replay-adopt.js';
import { markDeleteStarted, type DeleteProgress } from '../../delete-started.js';
import { safeMsg } from '../../../utils/display-safe.js';
import type {
  InlinePolicyClaimed,
  ResourceCreateResult,
  ResourceUpdateResult,
} from '../../../types/resource.js';
import { userOrGroupIdentityToken, GROUP_NAME_MAX_LENGTH } from './shared.js';
import { pathToSend, type PathReplay } from './path-restore.js';
import { definedAttributes } from '../../attribute-map.js';
import { assertRecordedIdentity, RecordedIdentityError } from '../../recorded-identity.js';
import { stateOrphanRecordRemedy } from '../../state-orphan-remedy.js';
import { heldText, isStackOwnHolder, stackOwnHolders } from '../../stack-own-holders.js';
import { clearOwnWriteRemovals, recordOwnWriteRemoval } from '../../own-write-removals.js';
import { verifyOwnIdentityBeforeUpdate } from '../iam-policy/principal-identity.js';
import { planInlinePolicyNames, prepareInlineRespells } from '../iam-role/update.js';
import {
  continueAfterDeadline,
  deadlineSleep,
  throwIfDeadlineExpired,
} from '../../../deployment/resource-deadline.js';

/**
 * Note each removal only after its call succeeds (tolerated "not found" included); the post-write
 * capture waits for it.
 */
const GROUP_TYPE = 'AWS::IAM::Group';

export async function createGroup(
  this: IAMUserGroupProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  log: MaskedLogSinks
): Promise<ResourceCreateResult> {
  const { value: v } = log;
  log.debug(`Creating IAM group ${logicalId}`);

  const groupName = generateResourceNameWithFallback(
    properties['GroupName'] as string | undefined,
    logicalId,
    { maxLength: GROUP_NAME_MAX_LENGTH }
  );

  // Mark only a group left behind: set once CreateGroup returns (or a replay adopts it), cleared
  // if cleanup deletes it.
  let leftBehind = false;
  let createdGroupIdentity: string | undefined;
  try {
    const createParams: {
      GroupName: string;
      Path?: string;
    } = {
      GroupName: groupName,
    };

    if (properties['Path']) {
      createParams.Path = properties['Path'] as string;
    }

    const createClient = await this.createClient.get();
    let group: Group | undefined;
    let adopted = false;
    try {
      group = (await createClient.send(new CreateGroupCommand(createParams))).Group;
    } catch (createError) {
      group = await iamEntityLeftByThisCreate({
        logicalId,
        resourceType,
        noun: 'group',
        displayName: groupName,
        createError,
        namesThisEntity: (reported) => reported === groupName,
        read: async () =>
          (await this.iamClient.send(new GetGroupCommand({ GroupName: groupName, MaxItems: 1 })))
            .Group,
        identityOf: (live) => userOrGroupIdentityToken(live?.GroupId),
        log,
      });
      if (group === undefined) throw createError;
      adopted = true;
    }
    leftBehind = true;
    createdGroupIdentity = userOrGroupIdentityToken(group?.GroupId);
    if (!adopted) {
      reportCreatedResource(logicalId, resourceType, groupName, createdGroupIdentity);
    }

    try {
      const managedPolicyArns = properties['ManagedPolicyArns'] as string[] | undefined;
      if (managedPolicyArns && Array.isArray(managedPolicyArns)) {
        for (const policyArn of managedPolicyArns) {
          throwIfDeadlineExpired();
          await this.iamClient.send(
            new AttachGroupPolicyCommand({
              GroupName: groupName,
              PolicyArn: policyArn,
            })
          );
          log.debug(`Attached managed policy ${v(policyArn)} to group ${v(groupName)}`);
        }
      }

      const policies = properties['Policies'] as
        | Array<{ PolicyName: string; PolicyDocument: unknown }>
        | undefined;
      if (policies && Array.isArray(policies)) {
        for (const policy of policies) {
          const policyDoc =
            typeof policy.PolicyDocument === 'string'
              ? policy.PolicyDocument
              : JSON.stringify(policy.PolicyDocument);
          throwIfDeadlineExpired();
          await this.iamClient.send(
            new PutGroupPolicyCommand({
              GroupName: groupName,
              PolicyName: policy.PolicyName,
              PolicyDocument: policyDoc,
            })
          );
          log.debug(`Added inline policy ${v(policy.PolicyName)} to group ${v(groupName)}`);
        }
      }
    } catch (innerError) {
      if (!adopted) {
        try {
          // go-to-k/cdkd#8837: a failed create's cleanup runs on past the --resource-timeout.
          await continueAfterDeadline(async () => {
            await this.detachAllGroupPolicies(groupName, log);
            await this.deleteAllGroupInlinePolicies(groupName, log);
            await this.iamClient.send(new DeleteGroupCommand({ GroupName: groupName }));
            retractCreatedResource(logicalId, resourceType, groupName);
            leftBehind = false;
            log.debug(
              `Cleaned up partially-created IAM group ${logicalId} (${v(groupName)}) after wiring failure`
            );
          });
        } catch (cleanupError) {
          // The name can be a secret: build commands with pasteableAwsCommand and the masker.
          const aws = pasteableAwsCommand(log.mask);
          const cleanupHead = `Failed to clean up partially-created IAM group ${logicalId} (${v(groupName)}): `;
          log.warn(
            `${cleanupHead}${this.cleanupFailureText(cleanupHead, cleanupError, log)} Manual deletion may be required before the next deploy: detach managed policies + delete inline policies, then ${aws`aws iam delete-group --group-name ${groupName}`.render()}`
          );
        }
      }
      throw markAuxiliaryFailure(innerError, logicalId);
    }

    log.debug(`Successfully created IAM group ${logicalId}: ${v(groupName)}`);

    return {
      physicalId: groupName,
      attributes: {
        Arn: group?.Arn,
        ...definedAttributes({ GroupId: createdGroupIdentity }),
      },
    };
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    const thrown = this.wrapMaskedError(
      log.mask,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to create IAM group ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          groupName,
          cause
        )
    );
    if (leftBehind) {
      markCreatedBeforeFailure(thrown, logicalId, resourceType, groupName, createdGroupIdentity);
    }
    throw thrown;
  }
}

export async function updateGroup(
  this: IAMUserGroupProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  log: MaskedLogSinks,
  claimed: InlinePolicyClaimed | undefined,
  recordedAttributes?: Record<string, unknown>,
  replay?: PathReplay
): Promise<ResourceUpdateResult> {
  const { value: v } = log;
  log.debug(`Updating IAM group ${logicalId}: ${v(physicalId)}`);
  clearOwnWriteRemovals(GROUP_TYPE, physicalId);

  try {
    const ownRead = await verifyOwnIdentityBeforeUpdate({
      label: 'IAM group',
      resourceType,
      permission: 'iam:GetGroup',
      logicalId,
      physicalId,
      recordedAttributes,
      read: () => this.iamClient.send(new GetGroupCommand({ GroupName: physicalId, MaxItems: 1 })),
      idOf: (response) => response.Group?.GroupId,
    });
    // go-to-k/cdkd#8837: a refused read of a document to put back stops the
    // update before the first write to this group.
    type Inline = Array<{ PolicyName: string; PolicyDocument: unknown }> | undefined;
    const newInline = properties['Policies'] as Inline;
    const oldInline = previousProperties['Policies'] as Inline;
    const read = readGroupPolicy.call(this, physicalId);
    const preparedRespells = await prepareInlineRespells(newInline, oldInline, read, v);
    const newPath = pathToSend(
      properties,
      previousProperties,
      replay,
      (message) => log.warn(message),
      `IAM group ${v(physicalId)}`
    );
    const pathMoved = newPath !== undefined;
    if (pathMoved) {
      await this.iamClient.send(
        new UpdateGroupCommand({ GroupName: physicalId, NewPath: newPath })
      );
      log.debug(`Moved group ${v(physicalId)} to path ${v(newPath)}`);
    }

    await this.updateGroupManagedPolicies(
      physicalId,
      properties['ManagedPolicyArns'] as string[] | undefined,
      previousProperties['ManagedPolicyArns'] as string[] | undefined,
      log
    );

    await this.updateGroupInlinePolicies(
      physicalId,
      newInline,
      oldInline,
      log,
      claimed,
      preparedRespells
    );

    const getGroupResponse =
      (pathMoved ? undefined : ownRead) ??
      (await this.iamClient.send(new GetGroupCommand({ GroupName: physicalId })));

    log.debug(`Successfully updated IAM group ${logicalId}`);

    return {
      physicalId,
      wasReplaced: false,
      attributes: {
        Arn: getGroupResponse.Group?.Arn,
        ...definedAttributes({
          GroupId: userOrGroupIdentityToken(getGroupResponse.Group?.GroupId),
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
          `Failed to update IAM group ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}

export async function deleteGroup(
  this: IAMUserGroupProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  context?: DeleteContext
): Promise<void> {
  const log = createMaskedLogSinks(this.logger, context?.maskSecrets);
  const { value: v } = log;
  log.debug(`Deleting IAM group ${logicalId}: ${v(physicalId)}`);
  const progress: DeleteProgress = { stripped: false };

  try {
    let members: User[] = [];
    let membersTruncated = false;
    let stepZeroGroupId: string | undefined;
    const readGroup = async () => {
      const response = await this.iamClient.send(new GetGroupCommand({ GroupName: physicalId }));
      members = response.Users ?? [];
      stepZeroGroupId = response.Group?.GroupId;
      membersTruncated = response.IsTruncated === true;
      // IAM group names are case-insensitive and GetGroup answers the stored spelling, so compare
      // ignoring case.
      return response.Group?.GroupName?.toLowerCase() === physicalId.toLowerCase()
        ? response.Group.GroupId
        : undefined;
    };
    await assertRecordedIdentity({
      label: 'IAM group',
      resourceType,
      logicalId,
      physicalId,
      liveId: await readGroup(),
      reread: readGroup,
      context,
    });

    const sameGroup = (read: GetGroupCommandOutput): void => {
      if (stepZeroGroupId !== undefined && read.Group?.GroupId !== stepZeroGroupId) {
        const refusal = markNonRetryable(
          new RecordedIdentityError(
            log.mask(
              `Failed to delete IAM group ${logicalId}: DeleteGroup on ${physicalId} was refused ` +
                `(DeleteConflict), and the group now holding that name is not the one this ` +
                `delete read before it (its GroupId differs). cdkd sends it no delete and keeps ` +
                `the record. Leave that group alone; if the group cdkd created is gone, drop ` +
                `the record with ${stateOrphanRecordRemedy(context, logicalId)}.`
            ),
            resourceType,
            logicalId,
            physicalId
          )
        );
        throw progress.stripped ? markDeleteStarted(refusal) : refusal;
      }
    };

    const refuseHeld = (held: { names: string[]; truncated: boolean }, cause?: Error): never => {
      const run = holderRefusalRun(context);
      const refusal = markNonRetryable(
        new ProvisioningError(
          holderRefusalMask(
            context,
            log.mask
          )(
            `Failed to delete IAM group ${logicalId}: group ${physicalId} still has ` +
              `user(s) ${heldText(held)}, whose ` +
              `membership this ${run.noun} did not remove (a user added outside the stack, one ` +
              `retained by a DeletionPolicy, or a stack user whose own delete has not finished ` +
              `yet). Matching CloudFormation (DeleteConflict), cdkd ` +
              `does not remove them from the group. If a named user is one of this stack's ` +
              `users, ${run.rerun} once its delete finishes. Otherwise, if they no ` +
              `longer need the group, remove them (aws iam remove-user-from-group ` +
              `--group-name <group> --user-name <user>), then ${run.again}.`
          ),
          resourceType,
          logicalId,
          physicalId,
          cause
        )
      );
      MEMBER_REFUSALS.add(refusal);
      throw refusal;
    };

    // Refuse foreign members BEFORE changing anything, so a refused delete-first leaves the group
    // intact.
    let ownMembers: User[] = [];
    if (context?.stackHoldersStillAttached === true) {
      const own = stackOwnHolders(resourceType, physicalId);
      const isOwn = (user: User) =>
        user.UserName !== undefined && isStackOwnHolder(own, user.UserName, user.UserId);
      let read = { users: members, truncated: membersTruncated };
      const foreign = await settledMembers.call(
        this,
        physicalId,
        members,
        membersTruncated,
        sameGroup,
        (user) => !isOwn(user),
        (page) => (read = page)
      );
      if (foreign !== 'empty') refuseHeld(foreign);
      if (read.truncated) refuseHeld({ names: [], truncated: true });
      ownMembers = read.users.filter(isOwn);
    }

    await this.detachAllGroupPolicies(physicalId, log, progress);

    await this.deleteAllGroupInlinePolicies(physicalId, log, progress);

    // Only a delete-first re-create removes members, and only the stack's own. Any other delete
    // leaves them, so DeleteGroup fails as in CloudFormation.
    if (ownMembers.length > 0) {
      await this.removeAllUsersFromGroup(physicalId, log, progress, ownMembers);
    }

    for (let attempt = 1; ; attempt++) {
      throwIfDeadlineExpired();
      try {
        await this.iamClient.send(new DeleteGroupCommand({ GroupName: physicalId }));
        break;
      } catch (error) {
        if (!(error instanceof DeleteConflictException)) throw error;
        const held = await (
          attempt === 1
            ? settledMembers.call(this, physicalId, members, membersTruncated, sameGroup)
            : currentMembers.call(this, physicalId, sameGroup)
        ).catch((readError) => {
          if (
            readError instanceof NoSuchEntityException ||
            readError instanceof RecordedIdentityError
          ) {
            throw readError;
          }
          log.debug(
            `Could not read the members of group ${v(physicalId)} after DeleteGroup was refused: ${readError instanceof Error ? readError.name : typeof readError}`
          );
          return undefined;
        });
        if (held === 'empty' && attempt === 1) continue;
        if (held === undefined || held === 'empty') throw error;
        refuseHeld(held, error);
      }
    }

    log.debug(`Successfully deleted IAM group ${logicalId}`);
  } catch (error) {
    if (error instanceof Error && MEMBER_REFUSALS.has(error)) {
      throw progress.stripped ? markDeleteStarted(error) : error;
    }
    if (error instanceof NoSuchEntityException) {
      const clientRegion = await this.iamClient.config.region();
      assertRegionMatch(clientRegion, context?.expectedRegion, resourceType, logicalId, physicalId);
      if (context?.failedCreateOrphan === true) {
        this.logger.info(
          safeMsg`  IAM group ${physicalId} (${logicalId}), which a failed deploy created, is already gone; nothing to delete`
        );
      } else {
        log.debug(`Group ${v(physicalId)} does not exist, skipping deletion`);
      }
      return;
    }
    if (error instanceof RecordedIdentityError) throw error;
    const cause = error instanceof Error ? error : undefined;
    const failure = this.wrapMaskedError(
      log.mask,
      error,
      (text) =>
        new ProvisioningError(
          log.mask(`Failed to delete IAM group ${logicalId}: ${text}`),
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
 * A WeakSet, not a subclass: ProvisioningError resets its prototype, so instanceof on a subclass
 * never holds.
 */
const MEMBER_REFUSALS = new WeakSet<Error>();

const HELD_NAME_LIMIT = 5;

/**
 * IAM can keep showing a removed member for a while, so wait for the list to stop changing before
 * refusing.
 */
const HELD_POLL_MS = 2000;
const HELD_STABLE_POLLS = 5;
const HELD_MAX_POLLS = 30;

async function settledMembers(
  this: IAMUserGroupProvider,
  groupName: string,
  firstRead: User[],
  firstTruncated: boolean,
  sameGroup: (read: GetGroupCommandOutput) => void,
  counts: (user: User) => boolean = () => true,
  onRead?: (page: { users: User[]; truncated: boolean }) => void
): Promise<{ names: string[]; truncated: boolean } | 'empty'> {
  let held = {
    names: memberNames(firstRead.filter(counts)),
    truncated: firstTruncated,
  };
  if (held.names.length === 0) return 'empty';
  const key = (h: { names: string[]; truncated: boolean }) =>
    JSON.stringify([h.names, h.truncated]);
  let unchanged = 0;
  for (let poll = 0; poll < HELD_MAX_POLLS && unchanged < HELD_STABLE_POLLS; poll++) {
    await deadlineSleep(HELD_POLL_MS);
    const read = await this.iamClient.send(new GetGroupCommand({ GroupName: groupName }));
    sameGroup(read);
    onRead?.({ users: read.Users ?? [], truncated: read.IsTruncated === true });
    const next = {
      names: memberNames((read.Users ?? []).filter(counts)),
      truncated: read.IsTruncated === true,
    };
    if (next.names.length === 0) return 'empty';
    unchanged = key(next) === key(held) ? unchanged + 1 : 0;
    held = next;
  }
  return confirmedMembers.call(this, groupName, held);
}

async function currentMembers(
  this: IAMUserGroupProvider,
  groupName: string,
  sameGroup: (read: GetGroupCommandOutput) => void
): Promise<{ names: string[]; truncated: boolean } | 'empty'> {
  const read = await this.iamClient.send(new GetGroupCommand({ GroupName: groupName }));
  sameGroup(read);
  const held = {
    names: memberNames(read.Users),
    truncated: read.IsTruncated === true,
  };
  if (held.names.length === 0) return 'empty';
  return confirmedMembers.call(this, groupName, held);
}

function memberNames(users: User[] | undefined): string[] {
  return (users ?? []).map((user) => user.UserName).filter((n): n is string => !!n);
}

async function confirmedMembers(
  this: IAMUserGroupProvider,
  groupName: string,
  held: { names: string[]; truncated: boolean }
): Promise<{ names: string[]; truncated: boolean } | 'empty'> {
  const names: string[] = [];
  for (const name of held.names) {
    try {
      const groups = await this.iamClient.send(new ListGroupsForUserCommand({ UserName: name }));
      if (
        (groups.Groups ?? []).some(
          (group) => group.GroupName?.toLowerCase() === groupName.toLowerCase()
        ) ||
        groups.IsTruncated === true
      ) {
        names.push(name);
      }
    } catch (error) {
      if (!(error instanceof NoSuchEntityException)) names.push(name);
    }
  }
  if (names.length === 0) return 'empty';
  return {
    names: names.slice(0, HELD_NAME_LIMIT),
    truncated: names.length > HELD_NAME_LIMIT || held.truncated,
  };
}

export async function detachAllGroupPolicies(
  this: IAMUserGroupProvider,
  groupName: string,
  log: MaskedLogSinks,
  progress?: DeleteProgress
): Promise<void> {
  const { value: v } = log;
  try {
    const response = await this.iamClient.send(
      new ListAttachedGroupPoliciesCommand({ GroupName: groupName })
    );

    const policies = response.AttachedPolicies || [];
    for (const policy of policies) {
      throwIfDeadlineExpired();
      if (policy.PolicyArn) {
        try {
          await this.iamClient.send(
            new DetachGroupPolicyCommand({
              GroupName: groupName,
              PolicyArn: policy.PolicyArn,
            })
          );
          if (progress) progress.stripped = true;
          log.debug(`Detached managed policy ${v(policy.PolicyArn)} from group ${v(groupName)}`);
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

export async function removeAllUsersFromGroup(
  this: IAMUserGroupProvider,
  groupName: string,
  log: MaskedLogSinks,
  progress: DeleteProgress | undefined,
  users: User[]
): Promise<void> {
  const { value: v } = log;
  try {
    for (const user of users) {
      throwIfDeadlineExpired();
      if (user.UserName) {
        try {
          await this.iamClient.send(
            new RemoveUserFromGroupCommand({
              GroupName: groupName,
              UserName: user.UserName,
            })
          );
          if (progress) progress.stripped = true;
          log.debug(`Removed user ${v(user.UserName)} from group ${v(groupName)}`);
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

export async function updateGroupManagedPolicies(
  this: IAMUserGroupProvider,
  groupName: string,
  newPolicies: string[] | undefined,
  oldPolicies: string[] | undefined,
  log: MaskedLogSinks
): Promise<void> {
  const { value: v } = log;
  const newSet = new Set(newPolicies || []);
  const oldSet = new Set(oldPolicies || []);

  for (const policyArn of newSet) {
    if (!oldSet.has(policyArn)) {
      throwIfDeadlineExpired();
      await this.iamClient.send(
        new AttachGroupPolicyCommand({
          GroupName: groupName,
          PolicyArn: policyArn,
        })
      );
      log.debug(`Attached managed policy ${v(policyArn)} to group ${v(groupName)}`);
    }
  }

  for (const policyArn of oldSet) {
    if (!newSet.has(policyArn)) {
      throwIfDeadlineExpired();
      await this.iamClient.send(
        new DetachGroupPolicyCommand({
          GroupName: groupName,
          PolicyArn: policyArn,
        })
      );
      recordOwnWriteRemoval(GROUP_TYPE, groupName, 'ManagedPolicyArns', policyArn);
      log.debug(`Detached managed policy ${v(policyArn)} from group ${v(groupName)}`);
    }
  }
}

export async function deleteAllGroupInlinePolicies(
  this: IAMUserGroupProvider,
  groupName: string,
  log: MaskedLogSinks,
  progress?: DeleteProgress
): Promise<void> {
  const { value: v } = log;
  try {
    const response = await this.iamClient.send(
      new ListGroupPoliciesCommand({ GroupName: groupName })
    );

    const policyNames = response.PolicyNames || [];
    for (const policyName of policyNames) {
      throwIfDeadlineExpired();
      try {
        await this.iamClient.send(
          new DeleteGroupPolicyCommand({
            GroupName: groupName,
            PolicyName: policyName,
          })
        );
        if (progress) progress.stripped = true;
        log.debug(`Deleted inline policy ${v(policyName)} from group ${v(groupName)}`);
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

export async function updateGroupInlinePolicies(
  this: IAMUserGroupProvider,
  groupName: string,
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

  // listed (`putRespelledInlinePolicy`).
  // go-to-k/cdkd#8837: `updateGroup()` prepares them before its first write.
  const prepared =
    preparedRespells ??
    (await prepareInlineRespells(
      newPolicies,
      oldPolicies,
      readGroupPolicy.call(this, groupName),
      v
    ));
  for (const [policyName, policyDoc] of newMap) {
    throwIfDeadlineExpired();
    const policyDocument = typeof policyDoc === 'string' ? policyDoc : JSON.stringify(policyDoc);
    await putRespelledInlinePolicy({
      what: `IAM group ${groupName} inline policy ${policyName} respell`,
      newName: policyName,
      newDocument: policyDocument,
      prepared: prepared.get(policyName)!,
      remove: (name) =>
        this.iamClient.send(
          new DeleteGroupPolicyCommand({
            GroupName: groupName,
            PolicyName: name,
          })
        ),
      put: (name, document) =>
        this.iamClient.send(
          new PutGroupPolicyCommand({
            GroupName: groupName,
            PolicyName: name,
            PolicyDocument: document,
          })
        ),
      debug: (message) => log.debug(message),
      warn: (message) => log.warn(message),
      v,
    });
    log.debug(`Updated inline policy ${v(policyName)} on group ${v(groupName)}`);
  }

  for (const policyName of plan.removed) {
    throwIfDeadlineExpired();
    if (claimed?.('group', groupName, policyName) === true) {
      log.debug(
        `Kept inline policy ${v(policyName)} on group ${v(groupName)}: another resource of this deploy or rollback wrote it`
      );
      continue;
    }
    try {
      throwIfDeadlineExpired();
      await this.iamClient.send(
        new DeleteGroupPolicyCommand({
          GroupName: groupName,
          PolicyName: policyName,
        })
      );
      log.debug(`Deleted inline policy ${v(policyName)} from group ${v(groupName)}`);
    } catch (error) {
      if (!(error instanceof NoSuchEntityException)) {
        throw error;
      }
    }
    recordOwnWriteRemoval(GROUP_TYPE, groupName, 'Policies', policyName);
  }
}

/** The live inline policy document of a group (`prepareInlineRespells`). */
function readGroupPolicy(
  this: IAMUserGroupProvider,
  groupName: string
): (policyName: string) => Promise<string | undefined> {
  return async (name) =>
    (
      await this.iamClient.send(
        new GetGroupPolicyCommand({ GroupName: groupName, PolicyName: name })
      )
    ).PolicyDocument;
}
