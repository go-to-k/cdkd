import type { CloudControlProvider } from '../cloud-control-provider.js';
import {
  UpdateResourceCommand,
  GetResourceCommand,
  type UpdateResourceCommandOutput,
} from '@aws-sdk/client-cloudcontrol';
import { describeRefusals, sendWithEmptyKeyRetry } from '../cc-model-validation-empty-key-retry.js';
import type { JsonPatchOp } from '../json-patch-generator.js';
import { isDeepStrictEqual } from 'node:util';
import { canonicalizeRegion } from '../../utils/aws-partition.js';
import {
  isTerminalDeleteFailure,
  observeThenDisableProtection,
  type ProtectionFlipRecord,
  type ProtectionGuardSite,
} from '../providers/deletion-protection-compensation.js';
import { isAmbiguousCcHandlerErrorCode } from '../../deployment/retryable-errors.js';
import { displaySafe, safeMsg } from '../../utils/display-safe.js';
import type { MaskerFn } from '../masked-retry-logger.js';
import type { CcProtectionEntry } from '../cc-protection-properties.js';
import { isInterruptedWaitError } from '../interrupt-watch.js';
import { isWaitAbandonedError } from '../wait-abandoned.js';
import { runningOperationToken } from '../running-operation-token.js';
import { type RunningOperationWaits, sendPastRunningOperation } from './running-operation.js';
import { CloudControlOperationFailedError } from './shared.js';
import { describePollFailure } from './poll-failure.js';
import { isResourceDeadlineStop } from '../../deployment/resource-deadline.js';

function sendProtectionPatch(
  provider: CloudControlProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  patch: JsonPatchOp[],
  waits: RunningOperationWaits = { count: 0 }
): Promise<UpdateResourceCommandOutput> {
  return sendWithEmptyKeyRetry({
    patch,
    desired: {},
    resourceType,
    send: async (ops) => {
      const response = await sendPastRunningOperation(
        provider,
        () =>
          provider.cloudControlClient.send(
            new UpdateResourceCommand({
              TypeName: resourceType,
              Identifier: physicalId,
              PatchDocument: JSON.stringify(ops),
            })
          ),
        { logicalId, resourceType, operation: 'UPDATE' },
        waits
      );
      const token = response.ProgressEvent?.RequestToken;
      if (token) {
        await provider.waitForOperation(
          token,
          logicalId,
          'UPDATE',
          resourceType,
          provider.PROTECTION_FLIP_TRANSIENT_GRACE_MS
        );
      }
      return response;
    },
    readLiveModel: () => provider.readCcResourceModel(resourceType, physicalId),
    onRetry: (refusals) =>
      provider.logger.debug(
        safeMsg`${logicalId}: the protection patch was refused over read-back empty ${describeRefusals(refusals)}; re-sending it with those members removed (go-to-k/cdkd#7799, #8033)`
      ),
  });
}

/** The delete would meet the same operation, or hit what another caller made under the id. */
function endsTheDelete(error: unknown, waits: RunningOperationWaits | undefined): boolean {
  return (
    waits?.stop !== undefined ||
    isInterruptedWaitError(error) ||
    runningOperationToken(error) !== undefined
  );
}

export async function disableCcProtection(
  this: CloudControlProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  entry: CcProtectionEntry,
  waits?: RunningOperationWaits
): Promise<boolean> {
  const protectionProperty = entry.property;
  this.logger.debug(
    `Disabling ${protectionProperty} on ${logicalId} (${resourceType}) before delete (--remove-protection)`
  );
  try {
    const patch = [{ op: 'add' as const, path: `/${protectionProperty}`, value: entry.offValue }];
    const response = await sendProtectionPatch(
      this,
      logicalId,
      physicalId,
      resourceType,
      patch,
      waits
    );
    if (!response.ProgressEvent?.RequestToken) {
      this.logger.warn(
        `Could not disable ${protectionProperty} on ${logicalId}: no request token received; proceeding with delete`
      );
      return false;
    }
    this.logger.debug(`Disabled ${protectionProperty} on ${logicalId}`);
    return true;
  } catch (error) {
    if (endsTheDelete(error, waits)) throw error;
    // describePollFailure, not String(error): this catch must not throw, and String() throws on a
    // null-prototype object.
    const described = describePollFailure(error);
    const safeMessage = displaySafe(described.display);
    // `proceeding with delete` goes before the message, which can end with a pasteable command.
    this.logger.warn(
      `Could not disable ${protectionProperty} on ${logicalId} (${resourceType}), proceeding with delete${safeMessage === '' ? '' : `: ${safeMessage}`}`
    );
    const detail = described.detail;
    if (detail !== '') {
      this.logger.debug(
        `Could not disable ${protectionProperty} on ${logicalId}, underlying failure: ${displaySafe(detail)}`
      );
    }
    if (isResourceDeadlineStop(error)) return true;
    // Ambiguous outcomes count as landed: re-enabling an unlanded flip is a no-op, but skipping a
    // landed one strips the guard.
    return (
      isWaitAbandonedError(error) ||
      (error instanceof CloudControlOperationFailedError &&
        error.ccOperation === 'UPDATE' &&
        isAmbiguousCcHandlerErrorCode(error.ccErrorCode))
    );
  }
}

/**
 * `waited`: another operation ran first, so an earlier identity read is stale. `deleted`: that
 * operation deleted the resource. `confirmIdentity` throws when the id now names another resource.
 */
export async function observeThenDisableCcProtection(
  this: CloudControlProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  entry: CcProtectionEntry,
  flip: ProtectionFlipRecord,
  mask: MaskerFn | undefined,
  confirmIdentity?: () => Promise<void>
): Promise<'waited' | 'deleted' | undefined> {
  const observe = async (): Promise<boolean> => {
    const model = await this.getResourceState(resourceType, physicalId);
    return model !== null && isDeepStrictEqual(model[entry.property], entry.onValue);
  };
  // The operation waited out may have turned the protection on since the first read.
  let onAfterWait = false;
  const offFromEarlierAttempt = flip.flippedOffByThisRun;
  const waits: RunningOperationWaits = {
    count: 0,
    onEnded: async () => {
      await confirmIdentity?.();
      const model = await this.getResourceState(resourceType, physicalId).catch(() => null);
      // Unread, it may be on, and a guard nobody turns back on is lost.
      onAfterWait = model === null || isDeepStrictEqual(model[entry.property], entry.onValue);
    },
  };
  try {
    await observeThenDisableProtection({
      flip,
      logger: this.logger,
      physicalId,
      mask,
      guardName: entry.property,
      observe,
      disable: async () => {
        if (!(await this.disableCcProtection(logicalId, physicalId, resourceType, entry, waits))) {
          throw new Error(`the ${entry.property} flip-off did not land`);
        }
      },
    });
    if (waits.count > 0) flip.flippedOffByThisRun = offFromEarlierAttempt || onAfterWait;
  } catch (error) {
    if (waits.deleted === true) return 'deleted';
    if (endsTheDelete(error, waits)) throw error;
    // The flip did not land; the delete proceeds.
  }
  return waits.count > 0 ? 'waited' : undefined;
}

export async function reEnableCcProtection(
  this: CloudControlProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  entry: CcProtectionEntry
): Promise<void> {
  const patch = [{ op: 'add' as const, path: `/${entry.property}`, value: entry.onValue }];
  const response = await sendProtectionPatch(this, logicalId, physicalId, resourceType, patch);
  if (!response.ProgressEvent?.RequestToken) {
    throw new Error(`Cloud Control returned no request token for the ${entry.property} patch`);
  }
}

/** Never throws: it runs while re-throwing the delete failure. */
export function warnGuardLeftOff(
  this: CloudControlProvider,
  flip: ProtectionFlipRecord,
  error: unknown,
  site: ProtectionGuardSite,
  logicalId: string,
  physicalId: string
): void {
  try {
    if (!flip.flippedOffByThisRun || !flip.deleteAccepted || !isTerminalDeleteFailure(error)) {
      return;
    }
    const commands = site.commands();
    this.logger.warn(
      safeMsg`${site.subject} ${logicalId}: the delete failed after --remove-protection had ` +
        safeMsg`turned ${site.guardName} off, and cdkd cannot tell whether AWS had started ` +
        safeMsg`deleting ${physicalId}, so it did not turn the guard back on. If it still ` +
        safeMsg`exists, its ${site.guardName} may be off. Check with: ${commands.check} and if ` +
        safeMsg`it is there, restore it with: ${commands.restoreLive}. The delete failure below ` +
        safeMsg`is the outcome.`
    );
  } catch {
    // The delete failure stays the outcome.
  }
}

export async function ccClientRegion(this: CloudControlProvider): Promise<string | undefined> {
  try {
    return canonicalizeRegion((await this.cloudControlClient.config.region())?.trim()) || undefined;
  } catch {
    return undefined;
  }
}

export async function getResourceState(
  this: CloudControlProvider,
  resourceType: string,
  physicalId: string
): Promise<Record<string, unknown> | null> {
  try {
    const response = await this.cloudControlClient.send(
      new GetResourceCommand({
        TypeName: resourceType,
        Identifier: physicalId,
      })
    );

    if (!response.ResourceDescription?.Properties) {
      return null;
    }

    return this.parseResourceModel(response.ResourceDescription.Properties);
  } catch (error) {
    const err = error as { name?: string };
    if (err.name === 'ResourceNotFoundException') {
      return null;
    }
    throw error;
  }
}
