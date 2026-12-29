import type { CloudControlProvider } from '../cloud-control-provider.js';
import { safeMsg } from '../../utils/display-safe.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import { markNonRetryable } from '../../deployment/retryable-errors.js';
import { markNotGone } from '../not-gone.js';
import { InterruptedWaitError } from '../interrupt-watch.js';
import { waitUnlessInterrupted } from './handler-settle.js';
import { namedParentIsGone } from './identifier-parent.js';
import { readCcResourceModelOutcome } from './read.js';

export const FALSE_NOT_FOUND_RESENDS = 18;
export const FALSE_NOT_FOUND_DELAY_MS = 10_000;

/**
 * A handler can report NotFound for a live resource (EC2 Host with an instance): confirm by read
 * before recording deleted.
 */
export async function confirmDeleteNotFound(
  this: CloudControlProvider,
  resourceType: string,
  logicalId: string,
  physicalId: string,
  resendsSoFar: number,
  /** From `refusedBuiltInObjectType`. */
  builtIn: string | undefined,
  error: unknown
): Promise<'gone' | 'resend'> {
  const outcome = await readCcResourceModelOutcome.call(this, resourceType, physicalId);
  if (!('model' in outcome)) return 'gone';
  if (builtIn !== undefined) {
    this.logger.info(
      safeMsg`  ${logicalId}: ${builtIn} is built in to Amazon Connect Customer Profiles, which does not delete it on its own; ` +
        `it stays in its domain until the domain is deleted, as under CloudFormation`
    );
    return 'gone';
  }
  // Systems Manager keeps answering a read of a task whose maintenance window is gone.
  if (await namedParentIsGone.call(this, resourceType, physicalId, error)) return 'gone';
  if (resendsSoFar < FALSE_NOT_FOUND_RESENDS) {
    this.logger.info(
      safeMsg`The delete of ${logicalId} (${resourceType}) was answered NotFound, but Cloud Control still reads ${physicalId}; ` +
        safeMsg`sending it again in ${FALSE_NOT_FOUND_DELAY_MS / 1000}s (${resendsSoFar + 1}/${FALSE_NOT_FOUND_RESENDS})`
    );
    const sleep = (ms: number): Promise<void> => this.sleep(ms);
    const what = `The re-sent delete of ${logicalId}`;
    if (await waitUnlessInterrupted(sleep, FALSE_NOT_FOUND_DELAY_MS, what)) return 'resend';
    // Keep the record on interrupt.
    throw markNotGone(new InterruptedWaitError(what));
  }
  throw markNonRetryable(
    markNotGone(
      new ProvisioningError(
        safeMsg`Failed to delete ${logicalId} (${resourceType}): Cloud Control's delete answered NotFound, but it still reads ${physicalId}, so the resource was not deleted and stays in the state. ` +
          (resourceType === 'AWS::EC2::Host'
            ? 'A Dedicated Host is not released while an instance is placed on it: stop or move that instance, then run the destroy again.'
            : 'Check what still holds it, then run the delete again.'),
        resourceType,
        logicalId,
        physicalId,
        error instanceof Error ? error : undefined
      )
    )
  );
}
