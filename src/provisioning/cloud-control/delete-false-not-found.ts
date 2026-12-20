import type { CloudControlProvider } from '../cloud-control-provider.js';
import { safeMsg } from '../../utils/display-safe.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import { markNonRetryable } from '../../deployment/retryable-errors.js';
import { markNotGone } from '../not-gone.js';
import { InterruptedWaitError } from '../interrupt-watch.js';
import { waitUnlessInterrupted } from './handler-settle.js';
import { readCcResourceModelOutcome } from './read.js';

/** Re-sends of a delete whose handler said NotFound while the resource still reads. */
export const FALSE_NOT_FOUND_RESENDS = 18;
export const FALSE_NOT_FOUND_DELAY_MS = 10_000;

/**
 * go-to-k/cdkd#8713: whether a Cloud Control DELETE's typed `NotFound` is
 * true. MEASURED (us-east-1, 2026-12-20): the `AWS::EC2::Host` handler answers
 * `FAILED` / `NotFound` ("... with identifier 'h-...' was not found.") while
 * an instance is still placed on the host, and cdkd recorded the host deleted
 * with a green destroy; the host stayed allocated and billed. The stack's own
 * instance, deleted in the same level, was terminating meanwhile.
 *
 * So a typed `NotFound` is confirmed with one `GetResource`: a resource Cloud
 * Control still reads is not gone. The delete is sent again every
 * {@link FALSE_NOT_FOUND_DELAY_MS} up to {@link FALSE_NOT_FOUND_RESENDS}
 * times (a blocker of the stack's own clears meanwhile), then refused, never
 * recorded deleted. A read that fails or finds nothing keeps the old verdict
 * (gone), so a resource deleted outside cdkd still drops as before.
 *
 * Returns `'gone'` or `'resend'`; throws once the re-sends are spent or the
 * wait is interrupted.
 */
export async function confirmDeleteNotFound(
  this: CloudControlProvider,
  resourceType: string,
  logicalId: string,
  physicalId: string,
  resendsSoFar: number
): Promise<'gone' | 'resend'> {
  const outcome = await readCcResourceModelOutcome.call(this, resourceType, physicalId);
  if (!('model' in outcome)) return 'gone';
  if (resendsSoFar < FALSE_NOT_FOUND_RESENDS) {
    this.logger.info(
      safeMsg`The delete of ${logicalId} (${resourceType}) was answered NotFound, but Cloud Control still reads ${physicalId}; ` +
        safeMsg`sending it again in ${FALSE_NOT_FOUND_DELAY_MS / 1000}s (${resendsSoFar + 1}/${FALSE_NOT_FOUND_RESENDS})`
    );
    const sleep = (ms: number): Promise<void> => this.sleep(ms);
    const what = `The re-sent delete of ${logicalId}`;
    if (await waitUnlessInterrupted(sleep, FALSE_NOT_FOUND_DELAY_MS, what)) return 'resend';
    // Interrupted: the record stays, and the error says why (never "spent").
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
        physicalId
      )
    )
  );
}
