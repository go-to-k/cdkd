import { endWaitIfInterrupted } from '../../interrupt-watch.js';
import type { FSxFileSystemProvider } from '../fsx-filesystem-provider.js';
import {
  DescribeFileSystemsCommand,
  AssociateFileSystemAliasesCommand,
  DisassociateFileSystemAliasesCommand,
  DescribeFileSystemAliasesCommand,
  type Alias,
  TagResourceCommand,
  UntagResourceCommand,
  type Tag,
} from '@aws-sdk/client-fsx';
import { safeMsg } from '../../../utils/display-safe.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { planTagDiff, tagPlanWarning } from '../../tag-list.js';
import {
  STALE_FAILED_READS,
  runningAliasBlockingActions,
  isAdministrativeActionInProgress,
  isTransientFsxError,
} from './shared.js';
import { sdkWaitCapMs } from '../../resource-timeout-registry.js';
import { deadlineRetrySleep, deadlineSleep } from '../../../deployment/resource-deadline.js';
import { failedReadNote, type FailedReads } from '../../status-read-again.js';

/** Disassociate and wait before associating (50-alias limit); never run the two concurrently. */
export async function applyAliasDelta(
  this: FSxFileSystemProvider,
  physicalId: string,
  logicalId: string,
  resourceType: string,
  delta: { add: string[]; remove: string[] },
  deadline: number
): Promise<void> {
  await this.waitForNoAdministrativeAction(physicalId, logicalId, resourceType, deadline);
  const live = new Map(
    (await this.describeAliases(physicalId)).map((a) => [a.Name?.toLowerCase(), a.Lifecycle])
  );
  // Associate is a no-op for an already listed name, even a failed or DELETING one, so clear those
  // first.
  const retryAdd = delta.add.filter((n) => {
    const lifecycle = live.get(n);
    return (
      lifecycle === 'CREATE_FAILED' || lifecycle === 'DELETING' || lifecycle === 'DELETE_FAILED'
    );
  });
  const awaitGone = [...delta.remove, ...retryAdd];
  const sendRemove = awaitGone.filter((n) => live.has(n) && live.get(n) !== 'DELETING');
  const sendAdd = delta.add.filter(
    (n) => live.get(n) !== 'AVAILABLE' && live.get(n) !== 'CREATING'
  );
  if (sendRemove.length > 0) {
    await this.sendAliasCall(
      physicalId,
      logicalId,
      resourceType,
      () =>
        new DisassociateFileSystemAliasesCommand({
          FileSystemId: physicalId,
          Aliases: sendRemove,
        }),
      deadline
    );
  }
  if (awaitGone.length > 0) {
    await this.waitForAliases(physicalId, logicalId, resourceType, awaitGone, 'gone', deadline);
  }
  if (sendAdd.length > 0) {
    await this.sendAliasCall(
      physicalId,
      logicalId,
      resourceType,
      () => new AssociateFileSystemAliasesCommand({ FileSystemId: physicalId, Aliases: sendAdd }),
      deadline
    );
  }
  if (delta.add.length > 0) {
    await this.waitForAliases(
      physicalId,
      logicalId,
      resourceType,
      delta.add,
      'AVAILABLE',
      deadline
    );
  }
}

export async function describeAliases(
  this: FSxFileSystemProvider,
  physicalId: string
): Promise<Alias[]> {
  const aliases: Alias[] = [];
  let nextToken: string | undefined;
  do {
    const resp = await this.getClient().send(
      new DescribeFileSystemAliasesCommand({ FileSystemId: physicalId, NextToken: nextToken })
    );
    aliases.push(...(resp.Aliases ?? []));
    nextToken = resp.NextToken;
  } while (nextToken);
  return aliases;
}

/** Do not wait for storage/IOPS optimization: it can run for hours. */
export async function waitForNoAdministrativeAction(
  this: FSxFileSystemProvider,
  physicalId: string,
  logicalId: string,
  resourceType: string,
  deadline: number
): Promise<void> {
  const transientState: FailedReads = { count: 0 };
  let running: string[] = [];
  while (Date.now() < deadline) {
    const fs = await this.describeForPoll(physicalId, transientState, 'ends-on-interrupt');
    if (fs) {
      running = runningAliasBlockingActions(fs);
      if (running.length === 0) return;
      this.logger.debug(
        safeMsg`FSx FileSystem ${physicalId}: waiting for ${running.join(', ')} to finish before changing DNS aliases...`
      );
    }
    await deadlineSleep(this.pollIntervalMs);
  }
  throw new ProvisioningError(
    safeMsg`Timed out waiting for FSx FileSystem ${physicalId} administrative actions (${running.join(', ') || 'unknown'}) to finish before changing its DNS aliases (${Math.round(sdkWaitCapMs('AWS::FSx::FileSystem', this.maxWaitMs) / 60000)} min)${failedReadNote(transientState.error)}. Re-deploy once they complete.`,
    resourceType,
    logicalId,
    physicalId
  );
}

export async function sendAliasCall(
  this: FSxFileSystemProvider,
  physicalId: string,
  logicalId: string,
  resourceType: string,
  command: () => AssociateFileSystemAliasesCommand | DisassociateFileSystemAliasesCommand,
  deadline: number
): Promise<void> {
  for (;;) {
    try {
      const call = command();
      if (call instanceof AssociateFileSystemAliasesCommand) await this.getClient().send(call);
      else await this.getClient().send(call);
      return;
    } catch (error) {
      if (!isAdministrativeActionInProgress(error)) throw error;
      if (Date.now() >= deadline) {
        let running: string[] = [];
        try {
          const fs = await this.describeForPoll(physicalId, { count: 0 }, 'ends-on-interrupt');
          running = (fs?.AdministrativeActions ?? [])
            .filter((a) => a.Status === 'PENDING' || a.Status === 'IN_PROGRESS')
            .map((a) => a.AdministrativeActionType ?? 'unknown');
        } catch {
          // The refusal is the error to report, so ignore a failure to read the running action
          // names.
        }
        throw new ProvisioningError(
          safeMsg`Timed out changing FSx FileSystem ${physicalId} DNS aliases: FSx kept refusing the call while an administrative action (${running.join(', ') || 'unknown'}) is in progress (${Math.round(sdkWaitCapMs('AWS::FSx::FileSystem', this.maxWaitMs) / 60000)} min). Re-deploy once it completes.`,
          resourceType,
          logicalId,
          physicalId,
          error
        );
      }
      this.logger.debug(
        safeMsg`FSx FileSystem ${physicalId}: DNS alias call refused while an administrative action is in progress, re-sending...`
      );
      await deadlineRetrySleep(this.pollIntervalMs, error);
    }
  }
}

/**
 * A re-sent Disassociate can briefly read the old DELETE_FAILED, so do not fail on the first
 * FAILED read.
 */
export async function waitForAliases(
  this: FSxFileSystemProvider,
  physicalId: string,
  logicalId: string,
  resourceType: string,
  names: string[],
  target: 'AVAILABLE' | 'gone',
  deadline: number
): Promise<void> {
  const failedLifecycle = target === 'AVAILABLE' ? 'CREATE_FAILED' : 'DELETE_FAILED';
  const transitionLifecycle = target === 'AVAILABLE' ? 'CREATING' : 'DELETING';
  const seenTransition = new Set<string>();
  const failedReads = new Map<string, number>();
  let unanswered: unknown;
  while (Date.now() < deadline) {
    let aliases: Alias[];
    try {
      aliases = await this.describeAliases(physicalId);
      unanswered = undefined;
    } catch (error) {
      if (!isTransientFsxError(error)) throw error;
      endWaitIfInterrupted(`FSx file system ${physicalId} aliases`);
      unanswered = error;
      await deadlineRetrySleep(this.pollIntervalMs, error);
      continue;
    }
    const byName = new Map(aliases.map((a) => [a.Name?.toLowerCase(), a.Lifecycle]));
    for (const n of names) {
      const lifecycle = byName.get(n);
      if (lifecycle === transitionLifecycle) seenTransition.add(n);
      failedReads.set(n, lifecycle === failedLifecycle ? (failedReads.get(n) ?? 0) + 1 : 0);
    }
    const failed = names.filter(
      (n) =>
        byName.get(n) === failedLifecycle &&
        (seenTransition.has(n) || (failedReads.get(n) ?? 0) >= STALE_FAILED_READS)
    );
    if (failed.length > 0) {
      throw new ProvisioningError(
        safeMsg`FSx FileSystem ${physicalId}: DNS alias ${failed.join(', ')} entered ${failedLifecycle}. Check the alias name and the file system's Active Directory, then re-deploy.`,
        resourceType,
        logicalId,
        physicalId
      );
    }
    const settled = names.every((n) =>
      target === 'AVAILABLE' ? byName.get(n) === 'AVAILABLE' : !byName.has(n)
    );
    if (settled) return;
    this.logger.debug(
      safeMsg`FSx FileSystem ${physicalId}: waiting for DNS aliases ${names.join(', ')} to be ${target}...`
    );
    await deadlineSleep(this.pollIntervalMs);
  }
  throw new ProvisioningError(
    safeMsg`Timed out waiting for FSx FileSystem ${physicalId} DNS aliases ${names.join(', ')} to be ${target} (${Math.round(sdkWaitCapMs('AWS::FSx::FileSystem', this.maxWaitMs) / 60000)} min)${failedReadNote(unanswered)}`,
    resourceType,
    logicalId,
    physicalId
  );
}

export async function applyTagDiff(
  this: FSxFileSystemProvider,
  physicalId: string,
  resourceType: string,
  logicalId: string,
  nextTags: unknown,
  prevTags: unknown
): Promise<void> {
  const plan = planTagDiff(prevTags, nextTags);
  const resp = await this.getClient().send(
    new DescribeFileSystemsCommand({ FileSystemIds: [physicalId] })
  );
  const arn = resp.FileSystems?.[0]?.ResourceARN;
  if (!arn) {
    throw new Error(`could not resolve ResourceARN for FSx FileSystem ${physicalId}`);
  }

  const tagWarning = tagPlanWarning(plan, resourceType, logicalId);
  if (tagWarning !== undefined) {
    this.logger.warn(tagWarning);
  }
  const toSet: Tag[] = [...plan.set].map(([Key, Value]) => ({ Key, Value }));
  const toRemove = plan.remove;

  if (toSet.length > 0) {
    await this.getClient().send(new TagResourceCommand({ ResourceARN: arn, Tags: toSet }));
  }
  if (toRemove.length > 0) {
    await this.getClient().send(new UntagResourceCommand({ ResourceARN: arn, TagKeys: toRemove }));
  }
}
