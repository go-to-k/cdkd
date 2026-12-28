import { nameLeftoverChildren } from '../../../deployment/unfinished-nested-creates.js';
import { planResentUpdates, updatesToResend } from '../../../deployment/resent-updates.js';
import type { S3StateBackend } from '../../../state/s3-state-backend.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import type { ResourceChange, StackState } from '../../../types/state.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { asIsMessage, safeMsg } from '../../../utils/display-safe.js';
import { logger } from './logger.js';

/** Starts reading what earlier failed updates sent, and answers how to plan them as a deploy does. */
export function previewResentUpdates(
  stateBackend: Pick<S3StateBackend, 'getState' | 'loadRollbackJournal'>,
  stackName: string,
  region: string,
  state: StackState
): (
  changes: ReadonlyMap<string, ResourceChange>,
  template: CloudFormationTemplate
) => Promise<void> {
  const read = (async () => await stateBackend.loadRollbackJournal(stackName, region))().catch(
    (error: unknown) => {
      logger.debug(
        safeMsg`Could not read the rollback journal, so an update that an earlier deploy left failed is not shown: ${asIsMessage(describeAwsFailure(error).detail)}`
      );
      return null;
    }
  );
  return async (changes, template) => {
    const segments = (await read)?.segments;
    planResentUpdates(changes, template, updatesToResend(state, segments));
    await nameLeftoverChildren({
      state,
      stackName,
      region,
      segments,
      declared: template,
      backend: stateBackend,
      warn: (message) => logger.warn(message),
    });
  };
}
