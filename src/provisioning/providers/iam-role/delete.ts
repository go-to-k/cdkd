import type { IAMRoleProvider } from '../iam-role-provider.js';
import { markNameTaken } from '../../name-taken.js';
import {
  DeleteRoleCommand,
  GetRoleCommand,
  DeleteRolePolicyCommand,
  ListRolePoliciesCommand,
  DetachRolePolicyCommand,
  ListAttachedRolePoliciesCommand,
  ListInstanceProfilesForRoleCommand,
  RemoveRoleFromInstanceProfileCommand,
  NoSuchEntityException,
  DeleteConflictException,
  GetInstanceProfileCommand,
} from '@aws-sdk/client-iam';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import {
  assertRegionMatch,
  holderRefusalMask,
  holderRefusalRun,
  type DeleteContext,
} from '../../region-check.js';
import { markNotGone } from '../../not-gone.js';
import { stateOrphanRecordRemedy } from '../../state-orphan-remedy.js';
import { createMaskedLogSinks, type MaskedLogSinks } from '../../masked-retry-logger.js';
import { markDeleteStarted, type DeleteProgress } from '../../delete-started.js';
import type { ResourceDeleteResult } from '../../../types/resource.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { assertRecordedIdentity, RecordedIdentityError } from '../../recorded-identity.js';
import { heldText, isStackOwnHolder, stackOwnHolders } from '../../stack-own-holders.js';
import { hasPendingMappings, waitForRoleMappingEnis } from '../../esm-role-interface-wait.js';
import { isInterruptedWaitError } from '../../interrupt-watch.js';
import { deadlineSleep, throwIfDeadlineExpired } from '../../../deployment/resource-deadline.js';

export async function deleteImpl(
  this: IAMRoleProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  _properties?: Record<string, unknown>,
  context?: DeleteContext
): Promise<void | ResourceDeleteResult> {
  const log = createMaskedLogSinks(this.logger, context?.maskSecrets);
  const { value: v } = log;
  log.debug(`Deleting IAM role ${logicalId}: ${v(physicalId)}`);
  const progress: DeleteProgress = { stripped: false };

  let stepZeroRoleId: string | undefined;
  try {
    try {
      const readRoleId = async () => {
        const id = (await this.iamClient.send(new GetRoleCommand({ RoleName: physicalId }))).Role
          ?.RoleId;
        stepZeroRoleId = id;
        return id;
      };
      await assertRecordedIdentity({
        label: 'IAM role',
        resourceType,
        logicalId,
        physicalId,
        liveId: await readRoleId(),
        reread: readRoleId,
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
          // The name is interpolated verbatim for the caller's printing bag to mask.
          this.logger.info(
            safeMsg`  IAM role ${physicalId} (${logicalId}), which a failed deploy created, is already gone; nothing to delete`
          );
        } else {
          log.debug(`Role ${v(physicalId)} does not exist, skipping deletion`);
        }
        return;
      }
      throw error;
    }

    const refuseHeld = (held: { names: string[]; truncated: boolean }, cause?: Error): never => {
      const run = holderRefusalRun(context);
      const refusal = markNonRetryable(
        new ProvisioningError(
          holderRefusalMask(
            context,
            log.mask
          )(
            `Failed to delete IAM role ${logicalId}: role ${physicalId} is still in ` +
              `instance profile(s) ${heldText(held)}, ` +
              `which this ${run.noun} did not delete (a profile created outside the stack, or ` +
              `retained by a DeletionPolicy). Matching CloudFormation (DeleteConflict), cdkd ` +
              `does not remove the role from them. If nothing still needs the role there, ` +
              `remove it (aws iam remove-role-from-instance-profile --instance-profile-name ` +
              `<profile> --role-name <role>) or delete the profile, then ${run.again}.`
          ),
          resourceType,
          logicalId,
          physicalId,
          cause
        )
      );
      PROFILE_REFUSALS.add(refusal);
      throw refusal;
    };

    // Refuse foreign profile holders before changing anything, so a refused delete-first leaves
    // the role intact.
    let ownProfiles: string[] = [];
    if (context?.stackHoldersStillAttached === true) {
      const own = stackOwnHolders(resourceType, physicalId);
      const isOwn = (entry: ProfileEntry) => isStackOwnHolder(own, entry.name, entry.id);
      let listed: { entries: ProfileEntry[]; truncated: boolean } = {
        entries: [],
        truncated: false,
      };
      const foreign = await settledInstanceProfiles
        .call(
          this,
          physicalId,
          (entry) => !isOwn(entry),
          (page) => (listed = page)
        )
        .catch((listError: unknown) => {
          if (listError instanceof NoSuchEntityException) return 'empty' as const;
          throw listError;
        });
      if (foreign !== 'empty') refuseHeld(foreign);
      if (listed.truncated) refuseHeld({ names: [], truncated: true });
      ownProfiles = listed.entries.filter(isOwn).map((entry) => entry.name);
    }

    // Wait for mapping ENIs before stripping: Lambda removes them only while the role and its
    // ec2:DeleteNetworkInterface exist.
    if (stepZeroRoleId !== undefined && hasPendingMappings()) {
      await waitForRoleMappingEnis({
        roleId: stepZeroRoleId,
        logicalId,
        resourceType,
        logger: log,
      });
    }

    await this.detachAllManagedPolicies(physicalId, log, progress);

    await this.deleteAllInlinePolicies(physicalId, log, progress);

    // Only a delete-first re-create removes the role from the stack's own profiles; otherwise
    // DeleteRole fails while one holds it.
    if (ownProfiles.length > 0) {
      await this.removeFromStackOwnInstanceProfiles(physicalId, log, progress, ownProfiles);
    }

    for (let attempt = 1; ; attempt++) {
      throwIfDeadlineExpired();
      try {
        await this.iamClient.send(new DeleteRoleCommand({ RoleName: physicalId }));
        break;
      } catch (error) {
        if (attempt > 1 || !(error instanceof DeleteConflictException)) {
          throw error;
        }
        const held = await settledInstanceProfiles.call(this, physicalId).catch((listError) => {
          log.debug(
            `Could not list the instance profiles of role ${v(physicalId)} after DeleteRole was refused: ${listError instanceof Error ? listError.name : typeof listError}`
          );
          return undefined;
        });
        if (held === 'empty') {
          let liveId: string | undefined;
          try {
            liveId = (await this.iamClient.send(new GetRoleCommand({ RoleName: physicalId }))).Role
              ?.RoleId;
          } catch (readError) {
            if (readError instanceof NoSuchEntityException) break;
            throw readError;
          }
          if (stepZeroRoleId !== undefined && liveId !== stepZeroRoleId) {
            const refusal = markNonRetryable(
              markNameTaken(
                new RecordedIdentityError(
                  log.mask(
                    `Failed to delete IAM role ${logicalId}: DeleteRole on ${physicalId} was refused ` +
                      `(DeleteConflict), and the role now holding that name is not the one this ` +
                      `delete read before it (its RoleId differs). cdkd sends it no delete and keeps ` +
                      `the record. Leave that role alone; if the role cdkd created is gone, drop ` +
                      `the record with ${stateOrphanRecordRemedy(context, logicalId)}.`
                  ),
                  resourceType,
                  logicalId,
                  physicalId
                )
              )
            );
            throw progress.stripped ? markDeleteStarted(refusal) : refusal;
          }
          continue;
        }
        if (held === undefined) throw error;
        refuseHeld(held, error);
      }
    }

    log.debug(`Successfully deleted IAM role ${logicalId}`);
  } catch (error) {
    if (isInterruptedWaitError(error)) throw error;
    if (error instanceof RecordedIdentityError) throw error;
    if (error instanceof Error && PROFILE_REFUSALS.has(error)) {
      throw progress.stripped ? markDeleteStarted(error) : error;
    }
    const cause = error instanceof Error ? error : undefined;
    const failure = this.wrapMaskedError(
      log.mask,
      error,
      (text) =>
        new ProvisioningError(
          log.mask(`Failed to delete IAM role ${logicalId}: ${text}`),
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
    // The wrap names AWS errors by class and a "NotFound" name reads as already deleted; only
    // NoSuchEntity means gone.
    const marked =
      error instanceof Error && error.name.includes('NotFound') ? markNotGone(failure) : failure;
    throw progress.stripped ? markDeleteStarted(marked) : marked;
  }
}

/**
 * A WeakSet, not a subclass: ProvisioningError resets its prototype, so instanceof on a subclass
 * never holds.
 */
const PROFILE_REFUSALS = new WeakSet<Error>();

const HELD_NAME_LIMIT = 5;

/**
 * IAM keeps listing a deleted instance profile for a while, so wait for the list to stop changing
 * before refusing.
 */
const HELD_POLL_MS = 2000;
const HELD_STABLE_POLLS = 5;
const HELD_MAX_POLLS = 30;

interface ProfileEntry {
  name: string;
  id: string | undefined;
}

async function listInstanceProfiles(
  this: IAMRoleProvider,
  roleName: string
): Promise<{ entries: ProfileEntry[]; truncated: boolean }> {
  const page = await this.iamClient.send(
    new ListInstanceProfilesForRoleCommand({ RoleName: roleName })
  );
  const entries = (page.InstanceProfiles ?? []).flatMap((profile) =>
    profile.InstanceProfileName
      ? [{ name: profile.InstanceProfileName, id: profile.InstanceProfileId }]
      : []
  );
  return { entries, truncated: page.IsTruncated === true };
}

async function settledInstanceProfiles(
  this: IAMRoleProvider,
  roleName: string,
  counts: (entry: ProfileEntry) => boolean = () => true,
  onListing?: (page: { entries: ProfileEntry[]; truncated: boolean }) => void
): Promise<{ names: string[]; truncated: boolean } | 'empty'> {
  const key = (held: { names: string[]; truncated: boolean }) =>
    JSON.stringify([held.names, held.truncated]);
  const listed = async () => {
    const { entries, truncated } = await listInstanceProfiles.call(this, roleName);
    onListing?.({ entries, truncated });
    return { names: entries.filter(counts).map((entry) => entry.name), truncated };
  };
  let held = await listed();
  if (held.names.length === 0) return 'empty';
  let unchanged = 0;
  for (let poll = 0; poll < HELD_MAX_POLLS && unchanged < HELD_STABLE_POLLS; poll++) {
    await deadlineSleep(HELD_POLL_MS);
    const next = await listed();
    if (next.names.length === 0) return 'empty';
    unchanged = key(next) === key(held) ? unchanged + 1 : 0;
    held = next;
  }
  const names: string[] = [];
  for (const name of held.names) {
    try {
      const profile = await this.iamClient.send(
        new GetInstanceProfileCommand({ InstanceProfileName: name })
      );
      if ((profile.InstanceProfile?.Roles ?? []).some((role) => role.RoleName === roleName)) {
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

export async function detachAllManagedPolicies(
  this: IAMRoleProvider,
  roleName: string,
  log: MaskedLogSinks,
  progress?: DeleteProgress
): Promise<void> {
  const { value: v } = log;
  log.debug(`Detaching all managed policies from role ${v(roleName)}`);

  try {
    const attachedPolicies = await this.iamClient.send(
      new ListAttachedRolePoliciesCommand({ RoleName: roleName })
    );

    const policies = attachedPolicies.AttachedPolicies || [];
    if (policies.length === 0) {
      log.debug(`No managed policies attached to role ${v(roleName)}`);
      return;
    }

    for (const policy of policies) {
      throwIfDeadlineExpired();
      if (policy.PolicyArn) {
        try {
          await this.iamClient.send(
            new DetachRolePolicyCommand({
              RoleName: roleName,
              PolicyArn: policy.PolicyArn,
            })
          );
          if (progress) progress.stripped = true;
          log.debug(`Detached managed policy ${v(policy.PolicyArn)} from role ${v(roleName)}`);
        } catch (error) {
          if (error instanceof NoSuchEntityException) {
            log.debug(
              `Managed policy ${v(policy.PolicyArn)} already detached from role ${v(roleName)}`
            );
          } else {
            throw error;
          }
        }
      }
    }

    log.debug(`Detached ${policies.length} managed policies from role ${v(roleName)}`);
  } catch (error) {
    if (error instanceof NoSuchEntityException) {
      log.debug(`Role ${v(roleName)} not found when detaching managed policies`);
      return;
    }
    throw error;
  }
}

export async function deleteAllInlinePolicies(
  this: IAMRoleProvider,
  roleName: string,
  log: MaskedLogSinks,
  progress?: DeleteProgress
): Promise<void> {
  const { value: v } = log;
  log.debug(`Deleting all inline policies from role ${v(roleName)}`);

  try {
    const inlinePolicies = await this.iamClient.send(
      new ListRolePoliciesCommand({ RoleName: roleName })
    );

    const policyNames = inlinePolicies.PolicyNames || [];
    if (policyNames.length === 0) {
      log.debug(`No inline policies on role ${v(roleName)}`);
      return;
    }

    for (const policyName of policyNames) {
      throwIfDeadlineExpired();
      try {
        await this.iamClient.send(
          new DeleteRolePolicyCommand({
            RoleName: roleName,
            PolicyName: policyName,
          })
        );
        if (progress) progress.stripped = true;
        log.debug(`Deleted inline policy ${v(policyName)} from role ${v(roleName)}`);
      } catch (error) {
        if (error instanceof NoSuchEntityException) {
          log.debug(`Inline policy ${v(policyName)} already deleted from role ${v(roleName)}`);
        } else {
          throw error;
        }
      }
    }

    log.debug(`Deleted ${policyNames.length} inline policies from role ${v(roleName)}`);
  } catch (error) {
    if (error instanceof NoSuchEntityException) {
      log.debug(`Role ${v(roleName)} not found when deleting inline policies`);
      return;
    }
    throw error;
  }
}

export async function removeFromStackOwnInstanceProfiles(
  this: IAMRoleProvider,
  roleName: string,
  log: MaskedLogSinks,
  progress: DeleteProgress | undefined,
  holders: readonly string[]
): Promise<void> {
  const { value: v } = log;
  for (const holder of holders) {
    throwIfDeadlineExpired();
    try {
      await this.iamClient.send(
        new RemoveRoleFromInstanceProfileCommand({
          RoleName: roleName,
          InstanceProfileName: holder,
        })
      );
      if (progress) progress.stripped = true;
      log.debug(`Removed role ${v(roleName)} from instance profile ${v(holder)}`);
    } catch (error) {
      if (!(error instanceof NoSuchEntityException)) throw error;
      log.debug(`Role ${v(roleName)} already removed from instance profile ${v(holder)}`);
    }
  }
}
