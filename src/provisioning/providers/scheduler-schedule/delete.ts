import { confirmRecordedIdentity } from '../../recorded-identity-read.js';
import { RecordedIdentityError } from '../../recorded-identity.js';
import type { SchedulerScheduleProvider } from '../scheduler-schedule-provider.js';
import {
  DeleteScheduleCommand,
  ListSchedulesCommand,
  ResourceNotFoundException,
} from '@aws-sdk/client-scheduler';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { assertRegionMatch, type DeleteContext } from '../../region-check.js';
import { recordNamesAnother, stateOrphanRecordRemedy } from '../../state-orphan-remedy.js';
import { markNotGone } from '../../not-gone.js';
import type { ResourceDeleteResult } from '../../../types/resource.js';
import { markNonRetryable, markRedactedCause } from '../../../deployment/retryable-errors.js';
import { displaySafe, isPasteableIdent, safeMsg } from '../../../utils/display-safe.js';
import { withPasteableAwsProfile } from '../../../utils/pasteable-aws-profile.js';
import { shellQuote } from '../../../state/lock-contention-message.js';
import {
  cdkdRemedy,
  hasClauseBreak,
  isInertUnquoted,
  proseQuoted,
} from '../../../utils/pasteable-command.js';
import { isAwsCliLiteral } from '../../replacement-protection-advice.js';
import {
  redactedDeleteAddressFields,
  redactedDeleteAddressSkip,
} from '../../redacted-delete-address.js';
import {
  AMBIGUOUS_SCHEDULE_SKIP_REASON,
  NO_REGION_FOR_SCHEDULE_SEARCH_SKIP_REASON,
  recordedCreationDate,
  recordedTarget,
  sameRecordedDate,
  sameRecordedIdentity,
  type ScheduleIdentity,
} from './shared.js';

/**
 * "Gone" needs two complete, region-checked listings with no dated match; identity is read via
 * GetSchedule, never the listing copy. Never log groups.
 */
export async function deleteByRecordedIdentity(
  this: SchedulerScheduleProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  recorded: ScheduleIdentity,
  context: DeleteContext | undefined
): Promise<void | ResourceDeleteResult> {
  if (!context?.expectedRegion) {
    this.logger.warn(
      safeMsg`Schedule ${logicalId} is recorded with a secret-derived GroupName and no stack region, so cdkd cannot scope the search for it; skipping deletion${recordNamesAnother(context) ? '' : ' and keeping its state record'}. Delete the schedule by hand, then drop the record with ${recordNamesAnother(context) ? stateOrphanRecordRemedy(context, logicalId) : proseQuoted(cdkdRemedy('cdkd orphan'))}.`
    );
    return { outcome: 'skipped', reason: NO_REGION_FOR_SCHEDULE_SEARCH_SKIP_REASON };
  }
  assertRegionMatch(
    await this.getClient().config.region(),
    context.expectedRegion,
    resourceType,
    logicalId,
    physicalId
  );
  const wrapDeleteError = (step: string, error: unknown): ProvisioningError => {
    const failureClass =
      error instanceof Error && error.name !== '' ? error.name : 'an unreadable failure';
    const wrapped = markRedactedCause(
      new ProvisioningError(
        `Failed to delete Schedule ${logicalId}: its recorded GroupName is secret-derived, ` +
          `and ${step} failed (${failureClass})`,
        resourceType,
        logicalId,
        physicalId,
        error instanceof Error ? error : undefined
      )
    );
    // A failed listing's `NotFound` class would read as "already deleted" and drop the record, so
    // mark it not gone.
    return error instanceof Error && error.name.includes('NotFound')
      ? markNotGone(wrapped)
      : wrapped;
  };
  const findMatches = async (): Promise<{ matches: string[]; datedOnly: number }> => {
    const groups: string[] = [];
    try {
      let nextToken: string | undefined;
      do {
        const page = await this.getClient().send(
          new ListSchedulesCommand({
            NamePrefix: physicalId,
            ...(nextToken !== undefined && { NextToken: nextToken }),
          })
        );
        for (const schedule of page.Schedules ?? []) {
          if (schedule.Name === physicalId && typeof schedule.GroupName === 'string') {
            groups.push(schedule.GroupName);
          }
        }
        nextToken = page.NextToken;
      } while (nextToken !== undefined && nextToken !== '');
    } catch (error) {
      throw wrapDeleteError('listing the schedules of its name', error);
    }
    const matches: string[] = [];
    let datedOnly = 0;
    for (const group of groups) {
      let live: ScheduleIdentity;
      try {
        live = await this.readIdentity(physicalId, group);
      } catch (error) {
        if (error instanceof ResourceNotFoundException) continue;
        throw wrapDeleteError('reading a schedule of its name', error);
      }
      if (sameRecordedIdentity(live, recorded)) matches.push(group);
      else if (sameRecordedDate(live, recorded)) datedOnly++;
    }
    return { matches, datedOnly };
  };
  let found = await findMatches();
  if (found.matches.length === 0 && found.datedOnly === 0) {
    await this.sleep(this.readBackDelaysMs[0] ?? 0);
    found = await findMatches();
  }
  const { matches } = found;
  if (matches.length === 0 && found.datedOnly > 0) {
    this.logger.warn(
      safeMsg`Schedule ${logicalId}: a schedule of its name carries the recorded creation date but not the recorded target or role (edited outside cdkd?), so cdkd cannot tell whether it is this one; skipping deletion${recordNamesAnother(context) ? '' : ' and keeping its state record'}. Delete it by hand if it is, then drop the record with ${recordNamesAnother(context) ? stateOrphanRecordRemedy(context, logicalId) : proseQuoted(cdkdRemedy('cdkd orphan'))}.`
    );
    return { outcome: 'skipped', reason: AMBIGUOUS_SCHEDULE_SKIP_REASON };
  }
  if (matches.length === 0) {
    this.logger.warn(
      safeMsg`Schedule ${logicalId}: no schedule of its name carries the creation date cdkd recorded, so it is treated as already deleted and its state record is removed`
    );
    return;
  }
  if (matches.length > 1) {
    throw markNonRetryable(
      new ProvisioningError(
        `Failed to delete Schedule ${logicalId}: its recorded GroupName is secret-derived, and ` +
          `${matches.length} schedules of its name match the one cdkd recorded, so none is deleted`,
        resourceType,
        logicalId,
        physicalId
      )
    );
  }
  try {
    await this.getClient().send(
      new DeleteScheduleCommand({ Name: physicalId, GroupName: matches[0] })
    );
    this.logger.debug(safeMsg`Deleted Schedule ${logicalId} (found by its recorded creation date)`);
  } catch (error) {
    if (error instanceof ResourceNotFoundException) return;
    throw wrapDeleteError('the delete', error);
  }
}

export async function deleteImpl(
  this: SchedulerScheduleProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties?: Record<string, unknown>,
  context?: DeleteContext
): Promise<void | ResourceDeleteResult> {
  const redactedFields = redactedDeleteAddressFields({ GroupName: properties?.['GroupName'] });
  const recordedCreation = recordedCreationDate(context?.recordedAttributes);
  if (redactedFields.length > 0 && recordedCreation !== undefined) {
    return this.deleteByRecordedIdentity(
      logicalId,
      physicalId,
      resourceType,
      { creation: recordedCreation, ...recordedTarget(properties) },
      context
    );
  }
  const skip = redactedDeleteAddressSkip(
    this.logger,
    logicalId,
    'Schedule',
    redactedFields,
    context
  );
  if (skip) return skip;
  const groupName = this.groupNameOf(properties);
  if (properties === undefined) {
    const safeId = displaySafe(physicalId, { asciiOnly: true });
    // Never print a name, in the command or the prose, unless it has no clause break, is inert
    // when pasted without its quotes, and is a literal to the aws CLI.
    const nameShowable =
      !!safeId &&
      safeId === physicalId &&
      !hasClauseBreak(safeId) &&
      isInertUnquoted(safeId) &&
      isAwsCliLiteral(safeId);
    const manualHint = nameShowable
      ? `If the schedule lives in a custom group, delete it manually: ` +
        `${withPasteableAwsProfile('aws scheduler delete-schedule')} --name ${shellQuote(safeId)} --group-name '<group>'`
      : `If the schedule lives in a custom group, delete it manually via the console: the ` +
        `name recorded for it cannot be reproduced safely on a command line.`;
    const shownName = isPasteableIdent(physicalId)
      ? `'${physicalId}'`
      : nameShowable
        ? shellQuote(safeId)
        : 'a schedule whose recorded name is not a plain identifier';
    const subject = isPasteableIdent(logicalId)
      ? `State record for Schedule ${logicalId}`
      : 'The state record of a Schedule whose logical id is not a plain identifier';
    this.logger.warn(
      `${subject} carries no properties — deleting ${shownName} from the default group. ` +
        manualHint
    );
  }

  this.logger.debug(
    `Deleting Schedule ${logicalId}: ${physicalId}${groupName ? ` (group: ${groupName})` : ''}`
  );

  try {
    await confirmRecordedIdentity({
      label: 'Schedule',
      permission: 'scheduler:GetSchedule',
      resourceType,
      logicalId,
      physicalId,
      context,
      read: () => this.readIdentity(physicalId, groupName),
      identityOf: (live) => live.creation,
    });
    await this.getClient().send(
      new DeleteScheduleCommand({
        Name: physicalId,
        ...(groupName && { GroupName: groupName }),
      })
    );
    this.logger.debug(`Deleted Schedule ${logicalId}`);
  } catch (error) {
    if (error instanceof RecordedIdentityError) throw error;
    if (error instanceof ResourceNotFoundException) {
      const clientRegion = await this.getClient().config.region();
      assertRegionMatch(clientRegion, context?.expectedRegion, resourceType, logicalId, physicalId);
      this.logger.debug(`Schedule ${logicalId} already deleted (not found), treating as success`);
      return;
    }
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapCaughtError(
      context?.maskSecrets,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to delete Schedule ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}
