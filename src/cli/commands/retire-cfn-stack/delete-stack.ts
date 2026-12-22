import {
  CloudFormationClient,
  DeleteStackCommand,
  waitUntilStackDeleteComplete,
} from '@aws-sdk/client-cloudformation';
import { getLogger } from '../../../utils/logger.js';
import { displaySafe, safeMsg } from '../../../utils/display-safe.js';
import { cfnFailureText } from './failure-text.js';

export async function deleteRetiredCloudFormationStack(
  cfnStackName: string,
  cfnClient: CloudFormationClient,
  leftUnmanaged = 0
): Promise<void> {
  const logger = getLogger();
  logger.info(`[4/4] Deleting CloudFormation stack '${cfnStackName}' (resources retained)...`);
  try {
    await cfnClient.send(new DeleteStackCommand({ StackName: cfnStackName }));
    await waitUntilStackDeleteComplete(
      { client: cfnClient, maxWaitTime: 1800, minDelay: 5, maxDelay: 10 },
      { StackName: cfnStackName }
    );
  } catch (err) {
    const error = new Error(
      safeMsg`CloudFormation stack ${displaySafe(cfnStackName)} was NOT confirmed deleted: ` +
        safeMsg`${cfnFailureText(err)}. cdkd state is written and correct, and every resource ` +
        `carries DeletionPolicy=Retain, so deleting the stack deletes no resource. Delete the ` +
        `stack by hand once its cause is resolved (for example an export another stack ` +
        `still imports).`
    );
    (error as Error & { cause?: unknown }).cause = err;
    throw error;
  }
  if (leftUnmanaged > 0) {
    logger.warn(
      safeMsg`✓ CloudFormation stack '${cfnStackName}' retired. ${leftUnmanaged} resource(s) it held ` +
        `have no cdkd record (warned above) and are managed by neither CloudFormation nor ` +
        `cdkd; every other AWS resource is now solely managed by cdkd.`
    );
    return;
  }
  logger.info(
    `✓ CloudFormation stack '${cfnStackName}' retired. AWS resources are now ` +
      `solely managed by cdkd.`
  );
}
