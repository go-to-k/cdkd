import type { SchedulerScheduleProvider } from '../scheduler-schedule-provider.js';
import { deployReplaceCommand, pasteableCommand } from '../../../utils/pasteable-command.js';
import {
  UpdateScheduleCommand,
  ResourceNotFoundException,
  type UpdateScheduleCommandInput,
} from '@aws-sdk/client-scheduler';
import {
  ProvisioningError,
  ResourceUpdateNotSupportedError,
} from '../../../utils/error-handler.js';
import type { UpdateContext, ResourceUpdateResult } from '../../../types/resource.js';
import { isSecretDerivedValue, maskerOrIdentity } from '../../masked-retry-logger.js';
import { redactForState, withoutPhysicalNameCopies } from '../../../deployment/secret-redaction.js';
import { markNonRetryable, markRedactedCause } from '../../../deployment/retryable-errors.js';
import { getCurrentResourceSecrets } from '../../../deployment/resource-secrets-scope.js';
import {
  RECORDED_CREATION_DATE_KEY,
  RECORDED_ONLY,
  groupShown,
  recordedCreationDate,
  recordedTarget,
  sameRecordedDate,
  sameRecordedIdentity,
  type ScheduleIdentity,
} from './shared.js';

export function wrapUnconfirmedGroupError(
  this: SchedulerScheduleProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  error: unknown,
  mask: (text: string) => string
): ProvisioningError {
  const failureClass =
    error instanceof Error && error.name !== '' ? error.name : 'an unreadable failure';
  return markRedactedCause(
    new ProvisioningError(
      `Whether the group the GroupName of Schedule ${logicalId} resolves to still holds ` +
        `this schedule could not be confirmed (${mask(failureClass)}) — re-run once the lookup can succeed`,
      resourceType,
      logicalId,
      physicalId,
      error instanceof Error ? error : undefined
    )
  );
}

export function refuseUnconfirmed(
  this: SchedulerScheduleProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  finding: string,
  secretDerived: boolean,
  remedy: string
): never {
  throw markNonRetryable(
    new ProvisioningError(
      `${
        secretDerived
          ? `GroupName of Schedule ${logicalId} is secret-derived, and the group its secret now resolves to`
          : `The group of Schedule ${logicalId}`
      } ${finding}${secretDerived ? ' (the secret may have been rotated)' : ''}, so nothing is ` +
        `written to it, with or without --replace: ${remedy}`,
      resourceType,
      logicalId,
      physicalId
    )
  );
}

export async function confirmRecordedSchedule(
  this: SchedulerScheduleProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  groupName: string | undefined,
  recorded: ScheduleIdentity,
  mask: (text: string) => string
): Promise<'confirmed' | 'absent' | 'undated'> {
  if (recorded.creation === undefined) return 'undated';
  let live: ScheduleIdentity;
  try {
    live = await this.readIdentity(physicalId, groupName);
  } catch (error) {
    if (error instanceof ResourceNotFoundException) return 'absent';
    throw this.wrapUnconfirmedGroupError(logicalId, physicalId, resourceType, error, mask);
  }
  if (sameRecordedDate(live, recorded) && !sameRecordedIdentity(live, recorded)) {
    this.refuseUnconfirmed(
      logicalId,
      physicalId,
      resourceType,
      'holds a schedule of this name that carries the recorded creation date but not the recorded target or role (edited outside cdkd?)',
      false,
      `restore them, or drop the record with ${pasteableCommand('cdkd orphan', [{ hole: 'constructPath' }]).command} and deploy again`
    );
  }
  if (!sameRecordedIdentity(live, recorded)) {
    this.refuseUnconfirmed(
      logicalId,
      physicalId,
      resourceType,
      'holds a different schedule of this name (its creation date is not the one cdkd recorded)',
      true,
      "restore the secret's value to the schedule's group"
    );
  }
  return 'confirmed';
}

export function referenceRepointed(
  this: SchedulerScheduleProvider,
  desiredGroup: string | undefined,
  recordedGroup: unknown
): boolean {
  const bag = getCurrentResourceSecrets();
  if (bag === undefined || typeof desiredGroup !== 'string') return false;
  if (typeof recordedGroup !== 'string' || !recordedGroup.includes('{{resolve:')) return false;
  // Re-redact without physical-name copies, as the record was written, or every `Ref`'d group
  // reads as re-pointed.
  return (
    withoutPhysicalNameCopies(bag, () =>
      redactForState(desiredGroup, { provenance: 'value-scan', secrets: bag })
    ) !== recordedGroup
  );
}

export async function update(
  this: SchedulerScheduleProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context?: UpdateContext
): Promise<ResourceUpdateResult> {
  const groupName = this.groupNameOf(properties);
  const previousGroupName = this.groupNameOf(previousProperties);
  const mask = maskerOrIdentity(context?.maskSecrets);
  const recorded = {
    creation: recordedCreationDate(context?.recordedAttributes),
    ...recordedTarget(previousProperties),
  };
  const replaying = context?.replayingState === true;
  const desiredSecretDerived = isSecretDerivedValue(properties['GroupName'], mask);

  // Confirm identity only for secret-derived groups: deploy compares reference vs resolved;
  // rollback sees both resolved and equal.
  let confirmedMove = false;
  if (
    groupName !== previousGroupName &&
    isSecretDerivedValue(previousProperties['GroupName'], RECORDED_ONLY) &&
    desiredSecretDerived
  ) {
    const verdict = await this.confirmRecordedSchedule(
      logicalId,
      physicalId,
      resourceType,
      groupName,
      recorded,
      mask
    );
    if (verdict === 'undated') {
      this.refuseUnconfirmed(
        logicalId,
        physicalId,
        resourceType,
        'cannot be confirmed to hold this schedule: its state record predates the creation date cdkd now records',
        true,
        `delete the schedule by hand (\`aws scheduler delete-schedule\`), drop its record with ${pasteableCommand('cdkd orphan', [{ hole: 'constructPath' }]).command}, and deploy again, which records the date`
      );
    }
    if (
      verdict === 'absent' &&
      !this.referenceRepointed(groupName, previousProperties['GroupName'])
    ) {
      // Don't suggest --replace: the secret moved, so it could create the schedule in another
      // environment's group.
      this.refuseUnconfirmed(
        logicalId,
        physicalId,
        resourceType,
        'holds no schedule of this name',
        true,
        `restore the secret's value to the schedule's group; if the schedule was deleted outside cdkd, drop its record with ${pasteableCommand('cdkd orphan', [{ hole: 'constructPath' }]).command} and deploy again`
      );
    }
    confirmedMove = verdict === 'confirmed';
  } else if (
    groupName === previousGroupName &&
    replaying &&
    recorded.creation !== undefined &&
    desiredSecretDerived
  ) {
    const verdict = await this.confirmRecordedSchedule(
      logicalId,
      physicalId,
      resourceType,
      groupName,
      recorded,
      mask
    );
    if (verdict !== 'confirmed') {
      this.refuseUnconfirmed(
        logicalId,
        physicalId,
        resourceType,
        'holds no schedule of this name',
        true,
        "restore the secret's value to the schedule's group, then re-run the rollback"
      );
    }
  }
  if (groupName !== previousGroupName && !confirmedMove) {
    throw new ResourceUpdateNotSupportedError(
      resourceType,
      logicalId,
      // Keep group values masked, and avoid `->` (a shell redirect when pasted).
      `GroupName addresses the schedule (from ${groupShown(mask(previousGroupName ?? 'default'))} ` +
        `to ${groupShown(mask(groupName ?? 'default'))}); ` +
        `re-run with ${deployReplaceCommand()} to recreate it in the new group ` +
        `(--replace is a boolean flag and takes no resource id; it applies to every ` +
        `resource in the run whose in-place update is refused)`
    );
  }

  this.logger.debug(
    mask(
      `Updating Schedule ${logicalId}: ${mask(physicalId)}${groupName ? ` (group: ${mask(groupName)})` : ''}`
    )
  );

  try {
    // UpdateSchedule is full-replace: unspecified fields reset to defaults, so send the complete
    // configuration.
    const input: UpdateScheduleCommandInput = {
      Name: physicalId,
      ...(groupName && { GroupName: groupName }),
      ...this.toSdkFields(properties),
    };
    const response = await this.getClient().send(new UpdateScheduleCommand(input));
    // Returned attributes replace the record's, so always return the creation date.
    const creationDate =
      replaying || desiredSecretDerived
        ? recorded.creation
        : ((await this.creationDateBestEffort(logicalId, physicalId, groupName)) ??
          recorded.creation);

    return {
      physicalId,
      wasReplaced: false,
      attributes: {
        ...(response.ScheduleArn && { Arn: response.ScheduleArn }),
        ...(creationDate !== undefined && { [RECORDED_CREATION_DATE_KEY]: creationDate }),
      },
    };
  } catch (error) {
    if (error instanceof ResourceUpdateNotSupportedError) throw error;
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapCaughtError(
      context?.maskSecrets,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to update Schedule ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}
