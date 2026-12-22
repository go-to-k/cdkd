import {
  DescribeStateMachineCommand,
  ListExecutionsCommand,
  StateMachineDoesNotExist,
  StateMachineTypeNotSupported,
  type SFNClient,
} from '@aws-sdk/client-sfn';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { safeMsg } from '../../../utils/display-safe.js';

/** The max wait must stay under the 30-min per-resource deadline. */
export const SFN_DELETE_POLL_INTERVAL_MS = 5_000;
export const SFN_DELETE_MAX_WAIT_MS = 10 * 60 * 1000;

export type RunningExecutionCheck = 'running' | 'none' | 'unknown';

/**
 * A failed read is `unknown`, never `none`, so the caller waits as for a running execution instead
 * of deleting the role under a live one.
 */
export async function checkRunningExecution(
  client: SFNClient,
  stateMachineArn: string,
  logger: { debug(message: string): void }
): Promise<RunningExecutionCheck> {
  try {
    const response = await client.send(
      new ListExecutionsCommand({ stateMachineArn, statusFilter: 'RUNNING', maxResults: 1 })
    );
    return (response.executions?.length ?? 0) > 0 ? 'running' : 'none';
  } catch (error) {
    // EXPRESS machines refuse ListExecutions, and their delete does not wait for executions.
    if (
      error instanceof StateMachineDoesNotExist ||
      error instanceof StateMachineTypeNotSupported
    ) {
      return 'none';
    }
    logger.debug(
      safeMsg`Could not list running executions of ${stateMachineArn}: ${describeAwsFailure(error).detail}`
    );
    return 'unknown';
  }
}

export async function readStateMachineStatusForDelete(
  client: SFNClient,
  stateMachineArn: string
): Promise<string | undefined> {
  try {
    const response = await client.send(new DescribeStateMachineCommand({ stateMachineArn }));
    return response.status ?? 'UNKNOWN';
  } catch (error) {
    if (error instanceof StateMachineDoesNotExist) return undefined;
    throw error;
  }
}

export const SFN_DELETE_WAIT_CONSEQUENCE =
  'If it has running executions, Step Functions finishes the delete once they end. Until ' +
  'then a create of the same name fails with StateMachineDeleting, and the resources those ' +
  'executions use, such as its role, are deleted while they run. Stop them with ' +
  '`aws stepfunctions stop-execution` to finish sooner.';
