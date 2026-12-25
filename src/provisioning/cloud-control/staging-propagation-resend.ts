import { safeMsg } from '../../utils/display-safe.js';
import { retryClassificationText } from '../../deployment/retryable-errors.js';
import { innerWaitCapMs } from '../slow-cc-operation-timeouts.js';
import { waitUnlessInterrupted } from './handler-settle.js';

const POLICY_TYPE = 'AWS::CloudFront::ContinuousDeploymentPolicy';
const REFUSAL = /changes made to the staging distribution are not fully deployed/;
const DELAY_MS = 15_000;
const WINDOW_MS = 15 * 60_000;

/**
 * CloudFront refuses a continuous deployment policy's delete until its staging distribution has
 * propagated. The answer serves one delete: true once the wait before a re-send is over, false to
 * report the refusal.
 */
export function stagingPropagationWait(
  resourceType: string,
  logicalId: string,
  sleep: (ms: number) => Promise<void>,
  info: (message: string) => void
): (error: unknown) => Promise<boolean> {
  let since: number | undefined;
  return async (error) => {
    if (resourceType !== POLICY_TYPE || !REFUSAL.test(retryClassificationText(error))) return false;
    if (since === undefined) {
      since = Date.now();
      info(
        safeMsg`${logicalId}: CloudFront is still deploying its staging distribution and refuses this delete until it is done; sending it again until then`
      );
    }
    if (Date.now() - since >= innerWaitCapMs(resourceType, 'DELETE', WINDOW_MS)) return false;
    return waitUnlessInterrupted(sleep, DELAY_MS, `The delete of ${logicalId}`);
  };
}
